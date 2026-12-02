/**
 * Canonicalising a printed value against what the workspace already approved,
 * and proposing the thing it could not find.
 *
 * Two knobs, and the order between them matters:
 *
 *   - `resolveAgainst`, the record printed "Bellwater Hall Ballroom, S.
 *     Riverton" and the workspace already has an approved venue called
 *     "Bellwater Hall" in "Riverton". Match them, and copy the approved
 *     values over the printed ones, so every card for that venue carries the
 *     same spelling.
 *   - `relatedProposals`, no match. Propose the venue ONCE for this sync,
 *     before the records that reference it, and thread its run id onto each of
 *     them so a reviewer approving the venue can see what is waiting on it.
 *
 * Each has one optional filter, off unless a source sets it:
 * `resolveAgainst[].alsoMatch` lets a record match through a list of other
 * spellings the approved object carries, and `relatedProposals[].requireFields`
 * refuses a proposal the record cannot fill in.
 *
 * The normalisation is **per field**, keyed exactly like `matchFields`,
 * because the tenant system it mirrors is per field: drop words and `&` apply
 * to a NAME, `s.` and `n.` apply to a TOWN. One shared normaliser would
 * silently widen both, and a venue in "North Street" would become one in
 * "north" territory. Core's own `normaliseForKey` does none of this, it turns
 * `Riverton` into `riverton`, which is exactly why this knob exists
 * rather than reusing the key.
 */

import type { ProcessorSyncContext } from '../types';
import type { CandidateExtractorConfig } from './config';
import type { NormaliseRule } from './normalise';
import type { ValidatedRecord } from './validate';
import type { SuggestedDecision } from '@/libs/actions/suggestedDecision';
import { CANDIDATE_STATUS, normaliseForKey } from '@/libs/actions/objects-propose-candidate';
import { normaliseForMatch } from './normalise';
import { oncePerSync } from './oncePerSync';
import { isBlank } from './validate';

/** One approved object, as the resolver compares it. */
type ApprovedObject = {
  title: string;
  fields: Record<string, unknown>;
};

/**
 * Every approved object of a type, loaded once per sync.
 * @param opts - Where to read from.
 * @param opts.orgId - Org whose objects are read.
 * @param opts.objectType - Object type slug.
 * @param opts.syncContext - Shared across every document of this sync.
 */
async function approvedObjects(opts: {
  orgId: string;
  objectType: string;
  syncContext: ProcessorSyncContext;
}): Promise<ApprovedObject[]> {
  const cacheKey = `approved:${opts.objectType}`;
  const cached = opts.syncContext.cache.get(cacheKey);
  if (cached) {
    return cached as ApprovedObject[];
  }

  const { and, eq } = await import('drizzle-orm');
  const { db } = await import('@/libs/DB');
  const { businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');

  const rows = await db
    .select({ title: businessObjectSchema.title, metadata: businessObjectSchema.metadata })
    .from(businessObjectSchema)
    .innerJoin(businessObjectTypeSchema, eq(businessObjectSchema.typeId, businessObjectTypeSchema.id))
    .where(and(
      eq(businessObjectSchema.orgId, opts.orgId),
      eq(businessObjectTypeSchema.slug, opts.objectType),
      eq(businessObjectSchema.status, CANDIDATE_STATUS.approved),
    ));

  const objects: ApprovedObject[] = rows.map(row => ({
    title: row.title ?? '',
    fields: (row.metadata ?? {}) as Record<string, unknown>,
  }));
  opts.syncContext.cache.set(cacheKey, objects);
  return objects;
}

/**
 * Whether a list field on an approved object holds the wanted value, each
 * item normalised the way the object's own value is. Anything that is not a
 * list of strings holds nothing.
 * @param list - The object's list field, as stored.
 * @param wanted - The record's value, already normalised.
 * @param normalise - The per-field normalise block, if the config declared one.
 */
function listHolds(list: unknown, wanted: string, normalise: NormaliseRule | undefined): boolean {
  return Array.isArray(list)
    && list.some(item => typeof item === 'string' && normaliseForMatch(item, normalise) === wanted);
}

export type ResolveOutput = {
  counts: Record<string, number>;
  /** Record indexes that matched an approved object, for `skipIfResolved`. */
  resolved: Set<number>;
};

/**
 * Canonicalise each record against the approved objects the config names.
 * @param opts - What to resolve and against what.
 * @param opts.orgId - Org whose objects are read.
 * @param opts.config - The source's processor config.
 * @param opts.records - Validated records, mutated in place on a match.
 * @param opts.syncContext - Shared across every document of this sync.
 */
export async function resolveRecords(opts: {
  orgId: string;
  config: CandidateExtractorConfig;
  records: ValidatedRecord[];
  syncContext: ProcessorSyncContext;
}): Promise<ResolveOutput> {
  const counts: Record<string, number> = {};
  const resolved = new Set<number>();
  const rules = opts.config.resolveAgainst ?? [];
  if (rules.length === 0 || opts.records.length === 0) {
    return { counts, resolved };
  }

  for (const rule of rules) {
    const objects = await approvedObjects({
      orgId: opts.orgId,
      objectType: rule.objectType,
      syncContext: opts.syncContext,
    });
    if (objects.length === 0) {
      continue;
    }
    const pairs = Object.entries(rule.matchFields);
    const alsoMatch = rule.alsoMatch && Object.keys(rule.alsoMatch).length > 0 ? rule.alsoMatch : undefined;

    for (const [index, record] of opts.records.entries()) {
      const wanted = pairs.map(([recordField]) => normaliseForMatch(record.fields[recordField], rule.normalise?.[recordField]));
      if (wanted.some(value => value === '' || value === 'none')) {
        continue;
      }
      const sameValue = (object: ApprovedObject, slot: number): boolean => {
        const [recordField, objectField] = pairs[slot] as [string, string];
        return normaliseForMatch(object.fields[objectField], rule.normalise?.[recordField]) === wanted[slot];
      };
      const inList = (object: ApprovedObject, slot: number): boolean => {
        const [recordField] = pairs[slot] as [string, string];
        const listField = alsoMatch?.[recordField];
        return listField !== undefined && listHolds(object.fields[listField], wanted[slot] as string, rule.normalise?.[recordField]);
      };
      // An object's own value first, so a list can only add matches.
      const hit = objects.find(object => pairs.every((_, slot) => sameValue(object, slot)))
        ?? (alsoMatch && objects.find(object => pairs.every((_, slot) => sameValue(object, slot) || inList(object, slot))));
      if (!hit) {
        continue;
      }
      resolved.add(index);
      counts['venues.matched'] = (counts['venues.matched'] ?? 0) + 1;
      if (rule.copyOnMatch) {
        // Verbatim, so every card for this venue reads identically.
        for (const [recordField, objectField] of pairs) {
          const canonical = hit.fields[objectField];
          if (canonical !== undefined && canonical !== null && canonical !== '') {
            record.fields[recordField] = canonical;
          }
        }
      }
    }
  }

  return { counts, resolved };
}

/**
 * The recommendation and reason for one referenced object, as the model
 * returned them, or a null pair when it judged the record but not the object.
 *
 * Both keys are always present, because the proposal envelope requires the
 * question to be answered and takes null for "nothing judged this" — see
 * `ActionService.proposeAction`.
 * @param record - The record naming the object.
 * @param objectType - The `relatedProposals` rule's object type.
 */
function verdictFor(
  record: ValidatedRecord,
  objectType: string,
): { suggestedDecision: SuggestedDecision | null; suggestedDecisionReason: string | null } {
  const verdict = record.referencedObjects?.find(entry => entry.objectType === objectType);
  if (!verdict || !verdict.suggestedDecisionReason.trim()) {
    return { suggestedDecision: null, suggestedDecisionReason: null };
  }
  return {
    suggestedDecision: verdict.suggestedDecision,
    suggestedDecisionReason: verdict.suggestedDecisionReason,
  };
}

/**
 * Propose the related objects the records reference and the workspace does not
 * have, once per sync each, and thread each proposal's run id onto the records
 * that named it.
 *
 * Deliberately before the records themselves: a reviewer who opens the venue
 * first sees what is waiting on it, and the run id is on every card either way.
 * @param opts - What to propose and for whom.
 * @param opts.orgId - Org the proposals belong to.
 * @param opts.config - The source's processor config.
 * @param opts.records - Validated records, mutated with the run id.
 * @param opts.resolved - Indexes that already matched an approved object.
 * @param opts.syncContext - Shared across every document of this sync.
 * @param opts.evidence - Document uri, for the proposal envelope.
 * @param opts.dryRun - Compute everything, write nothing.
 */
export async function proposeRelatedObjects(opts: {
  orgId: string;
  config: CandidateExtractorConfig;
  records: ValidatedRecord[];
  resolved: Set<number>;
  syncContext: ProcessorSyncContext;
  evidence?: string;
  dryRun: boolean;
}): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const rules = opts.config.relatedProposals ?? [];
  if (rules.length === 0 || opts.records.length === 0) {
    return counts;
  }
  const { proposeAction } = await import('@/services/ActionService');

  for (const rule of rules) {
    for (const [index, record] of opts.records.entries()) {
      if (rule.skipIfResolved && opts.resolved.has(index)) {
        continue;
      }
      const fields: Record<string, unknown> = {};
      for (const [objectField, recordField] of Object.entries(rule.fromFields)) {
        const value = record.fields[recordField];
        if (value !== undefined && value !== null && value !== '') {
          fields[objectField] = value;
        }
      }
      if (rule.dedupOn.some(field => fields[field] === undefined)) {
        // Nothing to identify it by; the record keeps its printed values.
        continue;
      }
      if (rule.requireFields?.some(field => isBlank(fields[field]))) {
        // The operator will not review one of these without that value.
        continue;
      }

      const identity = rule.dedupOn.map(field => normaliseForKey(fields[field])).join('|');
      const cacheKey = `related:${rule.objectType}:${identity}`;
      if (opts.dryRun && !(rule.oncePerRun && opts.syncContext.cache.has(cacheKey))) {
        continue;
      }
      const propose = async (): Promise<number> => {
        const proposed = await proposeAction({
          orgId: opts.orgId,
          actionId: 'objects.propose_candidate',
          input: {
            objectType: rule.objectType,
            title: String(fields[rule.dedupOn[0] as string] ?? 'Unnamed'),
            fields,
            dedupOn: rule.dedupOn,
            ...(opts.evidence ? { sourceListingUrl: opts.evidence } : {}),
          },
          principal: {
            kind: 'agent',
            id: `agent:${opts.config.agentSlug}`,
            scope: { orgId: opts.orgId },
            grants: ['*'],
            autonomy: 2,
          },
          invokedBy: `agent:${opts.config.agentSlug}`,
          proposal: {
            confidence: record.confidence,
            rationale: 'Referenced by a record extracted from this source, and not yet an approved object.',
            evidence: opts.evidence ? [opts.evidence] : undefined,
            agentSlug: opts.config.agentSlug,
            // The model's own verdict on this object, made in the same call
            // that read the document (see `prompt.ts`'s referenced-objects
            // policy). Null when it judged the record but not the object: a
            // card that says nothing is honest, and core inventing an
            // "approve" here scored in the agreement rate as though a model
            // had made it.
            ...verdictFor(record, rule.objectType),
          },
        });
        if (proposed.outcome === 'created') {
          counts['venues.proposed'] = (counts['venues.proposed'] ?? 0) + 1;
        }
        return proposed.runId;
      };
      // The PROMISE is what the sync shares (`oncePerSync`), not the run id
      // once it is back: documents are read side by side, and two listings at
      // one new venue would otherwise both propose it before either had
      // answered, which filed the object twice and failed the second document.
      const runId = rule.oncePerRun
        ? await oncePerSync(opts.syncContext.cache, cacheKey, propose)
        : await propose();

      record.fields[rule.writeRunIdTo] = runId;
    }
  }

  return counts;
}
