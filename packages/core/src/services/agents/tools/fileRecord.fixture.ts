/**
 * A fictional workspace type for the `file_<type>` tests: a `feature` asked
 * for on one of the workspace's `offering` records. It is shaped like the
 * typed intake a plugin ships, so the tests hold the filing tool to every
 * mechanism a real type can declare: the `x-agent-file` opt-in (fields, omit,
 * dedup, `longTitleTo`), a reference field (`x-display.to`), the reference
 * read (`x-reference-read`), and a proposal-ready gate with a conditional
 * value check and a `readThisTurn` requirement on the offering's
 * capabilities page. No shipped plugin declares this type.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkspace } from '@/libs/workspace/loader';

const FEATURE_TYPE_YAML = `slug: feature
label: Feature
description: A change somebody asked for on one of the workspace's offerings.
icon: inbox
code: FT
schema:
  type: object
  x-moderation: none
  x-reference-read: {field: offering, type: offering, key: slug, describe: [name, aliases, tagline], bar: 0.8}
  x-agent-file:
    dedupOn: [offering, title]
    longTitleTo: body
    fields: [offering, kind, outcome, story, body, acceptance, mainRisk, visuals, whyNote, gapCheck, why, sizeClass, askedBy]
    omit: [acceptance.met]
  properties:
    kind:
      type: string
      description: What sort of thing was asked.
      enum: [bug, gap, idea, incident, question]
    offering:
      x-display: {label: Offering, format: link, to: offering}
      type: string
      description: Slug of the offering record this is about.
    title:
      type: string
      maxLength: 60
      description: A ticket-sized name for the work, at most 60 characters. Not the ask itself.
    outcome:
      type: string
      description: WHAT A PERSON CAN DO AFTERWARDS THAT THEY CANNOT DO NOW, in one sentence.
    body:
      type: string
      description: The ask as it arrived, in the asker's own words.
    story:
      type: string
      description: The change as the person who will use it would tell it.
    askedBy:
      type: object
      description: Who asked.
      properties:
        name: {type: string}
        email: {type: string}
    acceptance:
      type: array
      description: What has to be true before this is done.
      items:
        type: object
        required: [statement]
        properties:
          statement: {type: string}
          met: {type: boolean}
    mainRisk:
      type: string
      description: The one thing most likely to go wrong.
    visuals:
      type: object
      properties:
        surfaceUrl: {type: string, description: The live page this changes.}
    whyNote:
      type: string
      description: Why this does not exist yet.
    gapCheck:
      type: object
      description: Whether the thing asked for is still missing.
      properties:
        finding: {type: string, enum: [add, modify, none]}
        how: {type: string}
        checkedAt: {type: string, format: date-time}
        sources: {type: array, items: {type: string}}
    why:
      type: array
      items:
        type: string
        enum: [user_request, production_bug, strategy]
    sizeClass:
      type: string
      enum: [major, minor, patch]
    state:
      type: string
      enum: [new, triaged, in_scope, shipped]
    priority:
      type: number
    recommendationState:
      type: string
gates:
  - name: proposal-ready
    when: {field: status, becomes: [candidate]}
    producedBy: product-manager
    require:
      - {field: offering, present: true, message: name the offering this is for}
      - {field: story, present: true, message: 'write the story as one person in their words'}
      - {field: outcome, present: true, message: say what the person can do afterwards}
      - {field: acceptance, minItems: 3, message: write three to six acceptance lines a person can check on the screen}
      - {field: mainRisk, present: true, message: name the one thing most likely to go wrong, in a sentence}
      - {field: visuals.surfaceUrl, present: true, message: name the live page this changes}
      - {field: whyNote, present: true, message: 'say why this does not exist yet'}
      - field: gapCheck.finding
        if: {field: kind, oneOf: [gap, idea]}
        oneOf: [add, modify]
        missingMessage: check what the offering already does before filing, then record gapCheck.finding as add, modify or none
        valueMessages:
          none: 'already ships: {gapCheck.how}. Nothing was filed. Tell the person where it is instead'
        message: 'gapCheck.finding is "{value}", which is not one of add, modify or none'
      - field: gapCheck.sources
        if: {field: kind, oneOf: [gap, idea]}
        readThisTurn: {includes: offering.capabilitiesPage}
        missingMessage: list what the check read in gapCheck.sources, the offering's capabilities page first, as wiki:<slug>
        message: 'gapCheck.sources must name {page}, opened with read_wiki_page in this turn'
`;

/** The stored shape the filing tool reads: the type's schema, gates inside as `x-gates`. */
export type StoredType = { slug: string; label: string; description?: string; schema: Record<string, unknown> };

/**
 * The `feature` type exactly as the applier stores it, loaded from a
 * throwaway workspace that declares it.
 * @param dirs - Collects the temporary directory, for the caller to remove.
 */
export function storedFeatureType(dirs: string[]): StoredType {
  const dir = mkdtempSync(join(tmpdir(), 'file-record-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'workspace.yaml'), 'version: 1\norgId: test_org\nname: test\n');
  mkdirSync(join(dir, 'objects', 'feature'), { recursive: true });
  writeFileSync(join(dir, 'objects', 'feature', 'type.yaml'), FEATURE_TYPE_YAML);
  const ot = loadWorkspace(dir).objectTypes.find(t => t.slug === 'feature')!;
  return { slug: ot.slug, label: ot.label, description: ot.description, schema: { ...(ot.schema ?? {}), 'x-gates': ot.gates ?? [] } };
}
