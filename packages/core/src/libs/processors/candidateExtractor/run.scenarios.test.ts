/**
 * One ingestion, walked through every shape a venue can arrive in.
 *
 * The rule this file exists for: EVERY card a sync files says what a reviewer
 * should do with it and why, in the words of whatever actually judged it — and
 * when nothing judged it, the card says nothing rather than carrying wording
 * core invented. The event cards get that from the model's per-record verdict;
 * the venue cards get it from the model's `referencedObjects` verdict, made in
 * the same call.
 *
 * The model is stubbed, as everywhere else in this directory: choosing the
 * verdict is the model's job, carrying it intact to a reviewer is the
 * framework's, and only the second half can be asserted here.
 */
import type { ValidatedRecord } from './validate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncBudget } from '../budget';

const invoke = vi.fn();

vi.mock('@/libs/DB');

vi.mock('@/libs/llm/langchain', () => ({
  buildChatModelForOrg: vi.fn(async () => ({ invoke, bindTools: vi.fn() })),
  resolvedModelId: () => 'us.anthropic.claude-sonnet-4-6',
}));

vi.mock('@/services/BudgetService', () => ({
  preflightCheck: async () => ({ ok: true }),
  chargeUsage: async () => {},
}));

const { db } = await import('@/libs/DB');
const { actionRunSchema, businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');
const { forgetCachedObjectTypes, CANDIDATE_STATUS } = await import('@/libs/actions/objects-propose-candidate');
const { candidateExtractorConfigSchema } = await import('./config');
const { run } = await import('./run');
const { eq } = await import('drizzle-orm');

const ORG = 'org_scenarios';

/**
 * A calendar day relative to today, so the fixture does not rot.
 * @param offset - Days from today.
 */
function day(offset: number): string {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + offset);
  return at.toISOString().slice(0, 10);
}

const config = candidateExtractorConfigSchema.parse({
  objectType: 'event-candidate',
  agentSlug: 'event-ingestion-lead',
  dedupOn: ['title', 'startDate', 'venueName'],
  titleFrom: 'title',
  promptFragment: 'Only events open to the public.',
  timezone: 'America/New_York',
  resolveAgainst: [{
    objectType: 'venue-candidate',
    matchFields: { venueName: 'name', venueCity: 'city' },
  }],
  relatedProposals: [{
    objectType: 'venue-candidate',
    fromFields: { name: 'venueName', city: 'venueCity' },
    dedupOn: ['name', 'city'],
    writeRunIdTo: 'venueCandidateRun',
    oncePerRun: true,
    skipIfResolved: true,
  }],
});

const document = {
  externalId: 'https://listings.example.org/riverton',
  uri: 'https://listings.example.org/riverton',
  title: 'This week in Riverton',
  content: [
    'Open Mic Night at The Ember Room, Riverton. Thursday, 8pm. Free.',
    'Trivia at The Ember Room, Riverton. Next Tuesday, 7pm. Free.',
  ].join('\n'),
  metadata: {},
};

/**
 * One extracted event at The Ember Room, with whatever the model said about the
 * venue it names.
 * @param over - Fields to override on the record.
 */
function eventRecord(over: Record<string, unknown> = {}) {
  return {
    fields: { title: 'Open Mic Night', startDate: day(7), venueName: 'The Ember Room', venueCity: 'Riverton' },
    confidence: 0.9,
    suggestedDecision: 'approve',
    suggestedDecisionReason: 'Public listing with its own date line and a venue.',
    ...over,
  };
}

/**
 * The stubbed model's answer for one document.
 * @param records - The records it returns.
 */
function answer(records: Array<Record<string, unknown>>) {
  return {
    content: JSON.stringify({ records }),
    usage_metadata: { input_tokens: 1200, output_tokens: 240 },
  };
}

function context() {
  return {
    orgId: ORG,
    sourceId: 1,
    sourceSlug: 'riverton-listings',
    document,
    outcome: { status: 'created' as const, documentId: 909, chunks: 2, contentHash: 'fixture-hash' },
    config,
    budget: createSyncBudget(),
    syncContext: { cache: new Map<string, unknown>() },
    signal: new AbortController().signal,
    onProgress: vi.fn(),
  };
}

/** Every card this org has, split by what kind of thing it proposes. */
async function cards() {
  const rows = await db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));
  const kindOf = (row: typeof rows[number]) => (row.input as { objectType?: string }).objectType;
  return {
    events: rows.filter(row => kindOf(row) === 'event-candidate'),
    venues: rows.filter(row => kindOf(row) === 'venue-candidate'),
  };
}

/**
 * Approve a venue in the workspace, the way a moderator's decision leaves it.
 * @param name - The venue's canonical name.
 * @param city - Its canonical town.
 */
async function approveVenue(name: string, city: string) {
  const [type] = await db.select().from(businessObjectTypeSchema).where(eq(businessObjectTypeSchema.slug, 'venue-candidate'));
  await db.insert(businessObjectSchema).values({
    orgId: ORG,
    typeId: type!.id,
    title: name,
    status: CANDIDATE_STATUS.approved,
    metadata: { name, city },
  });
}

async function resetOrg() {
  invoke.mockReset();
  await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));
  await db.delete(businessObjectSchema).where(eq(businessObjectSchema.orgId, ORG));
  await db.delete(businessObjectTypeSchema).where(eq(businessObjectTypeSchema.orgId, ORG));
  forgetCachedObjectTypes();
  for (const slug of ['event-candidate', 'venue-candidate']) {
    await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug, label: slug, schema: {} });
  }
}

describe('an ingestion run, venue by venue', () => {
  beforeEach(resetOrg);

  it('files both cards with a recommendation and a reason when the model judged both', async () => {
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{
        objectType: 'venue-candidate',
        suggestedDecision: 'approve',
        suggestedDecisionReason: 'The page prints it with a street address, so it reads as a real room.',
      }],
    })]));

    await run(context());
    const { events, venues } = await cards();

    expect(events).toHaveLength(1);
    expect(events[0]!.proposal).toMatchObject({
      suggestedDecision: 'approve',
      suggestedDecisionReason: 'Public listing with its own date line and a venue.',
    });
    expect(venues).toHaveLength(1);
    expect(venues[0]!.proposal).toMatchObject({
      suggestedDecision: 'approve',
      suggestedDecisionReason: 'The page prints it with a street address, so it reads as a real room.',
    });
    // And the event names the venue run, so a reviewer can see what waits on it.
    expect((events[0]!.input as { fields: Record<string, unknown> }).fields.venueCandidateRun).toBe(venues[0]!.id);
  });

  it('carries a reject on the venue while the event it came from still recommends approving', async () => {
    // The two verdicts are independent: the listing can be a real event whose
    // venue line is the promoter. A reviewer has to see both, or they approve
    // a venue that is not a place.
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{
        objectType: 'venue-candidate',
        suggestedDecision: 'reject',
        suggestedDecisionReason: 'This is the promoter\'s name; the page prints the room separately.',
      }],
    })]));

    await run(context());
    const { events, venues } = await cards();

    expect(events[0]!.proposal).toMatchObject({ suggestedDecision: 'approve' });
    expect(venues[0]!.proposal).toMatchObject({
      suggestedDecision: 'reject',
      suggestedDecisionReason: 'This is the promoter\'s name; the page prints the room separately.',
    });
  });

  it('carries a snooze on the venue when the document says too little to settle it', async () => {
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{
        objectType: 'venue-candidate',
        suggestedDecision: 'snooze',
        suggestedDecisionReason: 'Named, but with no town or address anywhere on the page.',
      }],
    })]));

    await run(context());
    const { venues } = await cards();

    expect(venues[0]!.proposal).toMatchObject({ suggestedDecision: 'snooze' });
  });

  it('files the venue with no recommendation when the model judged the event and not the venue', async () => {
    invoke.mockResolvedValue(answer([eventRecord()]));

    await run(context());
    const { events, venues } = await cards();

    expect(events[0]!.proposal).toMatchObject({ suggestedDecision: 'approve' });
    expect(venues).toHaveLength(1);
    expect(venues[0]!.proposal).not.toHaveProperty('suggestedDecision');
    expect(venues[0]!.proposal).not.toHaveProperty('suggestedDecisionReason');
  });

  it('ignores a verdict for an object type the config never asked about', async () => {
    // A model naming a type nothing files would otherwise put a stranger's
    // verdict on the venue card.
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{
        objectType: 'promoter-candidate',
        suggestedDecision: 'reject',
        suggestedDecisionReason: 'Not a venue at all.',
      }],
    })]));

    await run(context());
    const { venues } = await cards();

    expect(venues[0]!.proposal).not.toHaveProperty('suggestedDecision');
  });

  it('files no venue card at all once the venue is approved, and keeps the event card', async () => {
    await approveVenue('The Ember Room', 'Riverton');
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{
        objectType: 'venue-candidate',
        suggestedDecision: 'approve',
        suggestedDecisionReason: 'Reads as a real room.',
      }],
    })]));

    await run(context());
    const { events, venues } = await cards();

    expect(venues).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]!.proposal).toMatchObject({ suggestedDecision: 'approve' });
  });

  it('proposes one venue card for two events at the same venue, not one each', async () => {
    invoke.mockResolvedValue(answer([
      eventRecord({
        referencedObjects: [{ objectType: 'venue-candidate', suggestedDecision: 'approve', suggestedDecisionReason: 'Reads as a real room.' }],
      }),
      eventRecord({
        fields: { title: 'Trivia', startDate: day(12), venueName: 'The Ember Room', venueCity: 'Riverton' },
        referencedObjects: [{ objectType: 'venue-candidate', suggestedDecision: 'approve', suggestedDecisionReason: 'Reads as a real room.' }],
      }),
    ]));

    await run(context());
    const { events, venues } = await cards();

    expect(events).toHaveLength(2);
    expect(venues).toHaveLength(1);

    // Both events point at the one venue card.
    const runIds = events.map(row => (row.input as { fields: Record<string, unknown> }).fields.venueCandidateRun);

    expect(new Set(runIds)).toEqual(new Set([venues[0]!.id]));
  });

  it('re-syncing while the venue is still pending refreshes that card instead of filing a second', async () => {
    const first = answer([eventRecord({
      referencedObjects: [{ objectType: 'venue-candidate', suggestedDecision: 'snooze', suggestedDecisionReason: 'No town printed anywhere.' }],
    })]);
    invoke.mockResolvedValue(first);
    await run(context());

    // The page now prints the address, and the model changes its mind.
    invoke.mockResolvedValue(answer([eventRecord({
      referencedObjects: [{ objectType: 'venue-candidate', suggestedDecision: 'approve', suggestedDecisionReason: 'The address is printed now, so it reads as a real room.' }],
    })]));
    await run(context());

    const { venues } = await cards();

    expect(venues).toHaveLength(1);
    expect(venues[0]!.proposal).toMatchObject({
      suggestedDecision: 'approve',
      suggestedDecisionReason: 'The address is printed now, so it reads as a real room.',
    });
  });
});

describe('a document read again with its venue worded differently', () => {
  const base = {
    objectType: 'event-candidate',
    agentSlug: 'event-ingestion-lead',
    dedupOn: ['title', 'startDate', 'venueName'],
    titleFrom: 'title',
    promptFragment: 'Only events open to the public.',
    timezone: 'America/New_York',
  };
  const plain = candidateExtractorConfigSchema.parse(base);
  const keeping = candidateExtractorConfigSchema.parse({ ...base, keepIdentityOnReread: { sameOn: ['title', 'startDate'] } });
  const read = (venueName: string) => answer([eventRecord({
    fields: { title: 'Open Mic Night', startDate: day(7), venueName, venueCity: 'Riverton' },
  })]);

  beforeEach(resetOrg);

  it('files a second card when nothing keeps the identity', async () => {
    invoke.mockResolvedValueOnce(read('The Ember Room'));
    await run({ ...context(), config: plain });
    invoke.mockResolvedValueOnce(read('The Ember Room [and online]'));
    const second = await run({ ...context(), config: plain });

    expect(second.counts).toMatchObject({ proposed: 1 });
    expect((await cards()).events).toHaveLength(2);
  });

  it('refreshes the card this document filed, with the new wording in its notes', async () => {
    invoke.mockResolvedValueOnce(read('The Ember Room'));
    await run({ ...context(), config: keeping });
    invoke.mockResolvedValueOnce(read('The Ember Room [and online]'));
    const second = await run({ ...context(), config: keeping });
    const { events } = await cards();

    expect(second.counts).toMatchObject({ refreshed: 1, identity_kept: 1 });
    expect(second.counts).not.toHaveProperty('proposed');
    expect(events).toHaveLength(1);

    const input = events[0]!.input as { fields: Record<string, unknown>; extractionNotes?: string };

    expect(input.fields.venueName).toBe('The Ember Room');
    expect(input.extractionNotes).toContain(`venueName: read as "The Ember Room [and online]" this time; kept "The Ember Room" from card #${events[0]!.id}, which this document filed`);
  });

  it('stops at the decision when the card this document filed was already approved', async () => {
    invoke.mockResolvedValueOnce(read('The Ember Room'));
    await run({ ...context(), config: keeping });
    await db.update(actionRunSchema).set({ status: 'done', decidedAt: new Date() }).where(eq(actionRunSchema.orgId, ORG));
    invoke.mockResolvedValueOnce(read('The Ember Room [and online]'));
    const second = await run({ ...context(), config: keeping });

    expect(second.counts).toMatchObject({ already_decided: 1, identity_kept: 1, identity_kept_decided: 1 });
    expect((await cards()).events).toHaveLength(1);
  });
});

describe('a series read again with its title worded differently', () => {
  const base = {
    objectType: 'event-candidate',
    agentSlug: 'event-ingestion-lead',
    dedupOn: ['title', 'startDate', 'venueName'],
    titleFrom: 'title',
    promptFragment: 'Only events open to the public.',
    timezone: 'America/New_York',
    occurrenceFields: { day: 'startDate' },
  };
  const plain = candidateExtractorConfigSchema.parse(base);
  const keeping = candidateExtractorConfigSchema.parse({ ...base, keepIdentityOnReread: { sameOn: ['startDate', 'venueName'] } });
  const read = (title: string) => answer([eventRecord({
    fields: { title, startDate: day(7), venueName: 'The Ember Room', venueCity: 'Riverton' },
    repeats: { rule: 'FREQ=WEEKLY', evidence: 'Thursday, 8pm' },
  })]);

  beforeEach(resetOrg);

  it('files the whole series again when nothing keeps the identity', async () => {
    invoke.mockResolvedValueOnce(read('Open Mic Night'));
    const first = await run({ ...context(), config: plain });
    invoke.mockResolvedValueOnce(read('Open Mic Nite'));
    const second = await run({ ...context(), config: plain });
    const filed = first.counts?.proposed ?? 0;

    expect(filed).toBeGreaterThan(1);
    expect(second.counts?.proposed).toBe(filed);
    expect((await cards()).events).toHaveLength(2 * filed);
  });

  it('refreshes every card of the series when the reread keeps the day and the venue', async () => {
    invoke.mockResolvedValueOnce(read('Open Mic Night'));
    const first = await run({ ...context(), config: keeping });
    invoke.mockResolvedValueOnce(read('Open Mic Nite'));
    const second = await run({ ...context(), config: keeping });
    const { events } = await cards();
    const filed = first.counts?.proposed ?? 0;

    expect(filed).toBeGreaterThan(1);
    expect(second.counts).toMatchObject({ refreshed: filed, identity_kept: filed });
    expect(second.counts).not.toHaveProperty('proposed');
    expect(events).toHaveLength(filed);
    expect(events.every(event => (event.input as { fields: { title?: string } }).fields.title === 'Open Mic Night')).toBe(true);
  });
});

describe('an event page and a listing that both name the event', () => {
  const EVENT_PAGE = 'https://listings.example.org/riverton/open-mic-night';
  const TICKETS = 'https://tickets.example.org/open-mic-night';
  const eventPage = {
    externalId: EVENT_PAGE,
    uri: EVENT_PAGE,
    title: 'Open Mic Night',
    content: 'Open Mic Night at The Ember Room, Riverton. Thursday, 8pm. Free. Tickets at the link below.',
    metadata: { links: [{ url: EVENT_PAGE, text: 'Open Mic Night' }, { url: TICKETS, text: 'Tickets' }] },
  };

  beforeEach(resetOrg);

  it('keeps the ticket link and source the event page wrote when the listing refreshes the card', async () => {
    invoke.mockResolvedValueOnce(answer([eventRecord({
      sourceUrl: EVENT_PAGE,
      fields: { title: 'Open Mic Night', startDate: day(7), venueName: 'The Ember Room', venueCity: 'Riverton', ticketUrl: TICKETS },
    })]));
    await run({ ...context(), document: eventPage, outcome: { status: 'created' as const, documentId: 910, chunks: 1, contentHash: 'event-page' } });

    invoke.mockResolvedValueOnce(answer([eventRecord()]));
    const listing = await run(context());

    expect(listing.counts).toMatchObject({ refreshed: 1 });

    const { events } = await cards();

    expect(events).toHaveLength(1);

    const input = events[0]!.input as { fields: Record<string, unknown>; sourceUrl?: string; rawExtractRef?: string };

    expect(input.fields.ticketUrl).toBe(TICKETS);
    expect(input.sourceUrl).toBe(EVENT_PAGE);
    expect(input.rawExtractRef).toBe('knowledge_document:910');
  });
});

describe('a venue the record cannot fill in, and a venue listed under another name', () => {
  const base = {
    objectType: 'event-candidate',
    agentSlug: 'event-ingestion-lead',
    dedupOn: ['title', 'startDate', 'venueName'],
    titleFrom: 'title',
    promptFragment: 'Only events open to the public.',
    timezone: 'America/New_York',
  };
  const matchFields = { venueName: 'name', venueCity: 'city' };
  const related = {
    objectType: 'venue-candidate',
    fromFields: { name: 'venueName', city: 'venueCity', addressLine1: 'venueAddress' },
    dedupOn: ['name', 'city'],
    writeRunIdTo: 'venueCandidateRun',
  };
  /** Neither new setting: the shape every source applied before them is in. */
  const plain = candidateExtractorConfigSchema.parse({
    ...base,
    resolveAgainst: [{ objectType: 'venue-candidate', matchFields }],
    relatedProposals: [related],
  });
  const requiring = candidateExtractorConfigSchema.parse({
    ...base,
    resolveAgainst: [{ objectType: 'venue-candidate', matchFields }],
    relatedProposals: [{ ...related, requireFields: ['addressLine1'] }],
  });
  const aliased = candidateExtractorConfigSchema.parse({
    ...base,
    resolveAgainst: [{ objectType: 'venue-candidate', matchFields, alsoMatch: { venueName: 'aliases' } }],
    relatedProposals: [related],
  });
  const ADDRESS = '12 Example Street';

  /**
   * One extracted event, at whatever venue the listing printed.
   * @param venue - The venue fields as printed; a missing key is a field the page did not carry.
   * @param title - The event's title.
   */
  const at = (venue: Record<string, unknown>, title = 'Open Mic Night') => eventRecord({
    fields: { title, startDate: day(7), venueName: 'The Ember Room', venueCity: 'Riverton', ...venue },
  });

  /**
   * An approved venue, with whatever else its record carries.
   * @param name - The venue's canonical name.
   * @param extra - Further stored fields, the list of other names among them.
   */
  async function approveVenueWith(name: string, extra: Record<string, unknown> = {}) {
    const [type] = await db.select().from(businessObjectTypeSchema).where(eq(businessObjectTypeSchema.slug, 'venue-candidate'));
    await db.insert(businessObjectSchema).values({
      orgId: ORG,
      typeId: type!.id,
      title: name,
      status: CANDIDATE_STATUS.approved,
      metadata: { name, city: 'Riverton', ...extra },
    });
  }

  const fieldsOf = (row: { input: unknown }) => (row.input as { fields: Record<string, unknown> }).fields;

  beforeEach(resetOrg);

  describe('a source that sets neither', () => {
    it('parses to a config carrying neither key', () => {
      expect(plain.relatedProposals?.[0]).toEqual({ ...related, oncePerRun: true, skipIfResolved: true });
      expect(plain.resolveAgainst?.[0]).toEqual({ objectType: 'venue-candidate', matchFields, copyOnMatch: true });
    });

    it('still proposes a venue the page gave no street address for', async () => {
      invoke.mockResolvedValue(answer([at({})]));

      const result = await run({ ...context(), config: plain });
      const { events, venues } = await cards();

      expect(result.counts).toMatchObject({ 'found': 1, 'proposed': 1, 'venues.proposed': 1 });
      expect(venues).toHaveLength(1);
      expect(venues[0]!.dedupKey).toBe('objects.propose_candidate:venue-candidate|the-ember-room|riverton');
      expect(venues[0]!.input).toMatchObject({
        objectType: 'venue-candidate',
        title: 'The Ember Room',
        fields: { name: 'The Ember Room', city: 'Riverton' },
        dedupOn: ['name', 'city'],
      });
      expect(fieldsOf(events[0]!).venueCandidateRun).toBe(venues[0]!.id);
    });

    it('still proposes a venue an approved one lists as another name, and leaves the record as printed', async () => {
      await approveVenueWith('Bellwater Hall', { aliases: ['The Ember Room'] });
      invoke.mockResolvedValue(answer([at({})]));

      const result = await run({ ...context(), config: plain });
      const { events, venues } = await cards();

      expect(result.counts).not.toHaveProperty('venues.matched');
      expect(venues).toHaveLength(1);
      expect(fieldsOf(events[0]!)).toMatchObject({ venueName: 'The Ember Room', venueCandidateRun: venues[0]!.id });
    });
  });

  describe('requireFields', () => {
    it('proposes no venue, and writes no run id, when the required field is missing', async () => {
      invoke.mockResolvedValue(answer([at({})]));

      const result = await run({ ...context(), config: requiring });
      const { events, venues } = await cards();

      expect(venues).toHaveLength(0);
      expect(result.counts).not.toHaveProperty('venues.proposed');
      // The event is still a card of its own, with the venue as the page printed it.
      expect(events).toHaveLength(1);
      expect(fieldsOf(events[0]!)).toMatchObject({ venueName: 'The Ember Room', venueCity: 'Riverton' });
      expect(fieldsOf(events[0]!)).not.toHaveProperty('venueCandidateRun');
    });

    it('reads a value of nothing but spaces as missing', async () => {
      invoke.mockResolvedValue(answer([at({ venueAddress: '   ' })]));

      await run({ ...context(), config: requiring });
      const { events, venues } = await cards();

      expect(venues).toHaveLength(0);
      expect(fieldsOf(events[0]!)).not.toHaveProperty('venueCandidateRun');
    });

    it('proposes the venue as before when the required field is filled in', async () => {
      invoke.mockResolvedValue(answer([at({ venueAddress: ADDRESS })]));

      const result = await run({ ...context(), config: requiring });
      const { events, venues } = await cards();

      expect(result.counts).toMatchObject({ 'venues.proposed': 1 });
      expect(venues).toHaveLength(1);
      expect(venues[0]!.dedupKey).toBe('objects.propose_candidate:venue-candidate|the-ember-room|riverton');
      expect(fieldsOf(venues[0]!)).toEqual({ name: 'The Ember Room', city: 'Riverton', addressLine1: ADDRESS });
      expect(fieldsOf(events[0]!).venueCandidateRun).toBe(venues[0]!.id);
    });

    it('decides record by record: one card for the venue, threaded only onto the event that carried the address', async () => {
      invoke.mockResolvedValue(answer([
        at({ venueAddress: ADDRESS }),
        at({}, 'Trivia'),
        at({ venueAddress: ADDRESS }, 'Late Set'),
      ]));

      await run({ ...context(), config: requiring });
      const { events, venues } = await cards();
      const runOf = (title: string) => fieldsOf(events.find(row => fieldsOf(row).title === title)!).venueCandidateRun;

      expect(events).toHaveLength(3);
      expect(venues).toHaveLength(1);
      expect(runOf('Open Mic Night')).toBe(venues[0]!.id);
      expect(runOf('Late Set')).toBe(venues[0]!.id);
      expect(runOf('Trivia')).toBeUndefined();
    });

    it('files one venue card when two documents of one sync name the same new venue at the same moment', async () => {
      // A sync reads its documents side by side on one cache. Each used to
      // look for the venue's card, find none, and propose it: two cards for
      // one venue, or a second document that failed on the venue's object and
      // lost its event. The stage is called directly so both documents reach
      // it together, which the model stub in front of `run` does not allow.
      const { proposeRelatedObjects } = await import('./resolve');
      const syncContext = { cache: new Map<string, unknown>() };
      const listing = (title: string): ValidatedRecord => ({
        fields: { title, startDate: day(7), venueName: 'The Ember Room', venueCity: 'Riverton', venueAddress: ADDRESS },
        confidence: 0.9,
        suggestedDecision: 'approve',
        suggestedDecisionReason: 'Public listing with its own date line and a venue.',
        issues: [],
      });
      const first = listing('Open Mic Night');
      const second = listing('Late Set');
      const stage = (record: ValidatedRecord) => proposeRelatedObjects({
        orgId: ORG,
        config: requiring,
        records: [record],
        resolved: new Set(),
        syncContext,
        dryRun: false,
      });

      const counts = await Promise.all([stage(first), stage(second)]);
      const { venues } = await cards();

      expect(venues).toHaveLength(1);
      expect(first.fields.venueCandidateRun).toBe(venues[0]!.id);
      expect(second.fields.venueCandidateRun).toBe(venues[0]!.id);
      // Proposed, and counted, once across the two documents.
      expect(counts.reduce((sum, count) => sum + (count['venues.proposed'] ?? 0), 0)).toBe(1);
    });

    it('refreshes the pending venue card on a second sync rather than filing another', async () => {
      invoke.mockResolvedValue(answer([at({ venueAddress: ADDRESS })]));
      await run({ ...context(), config: requiring });
      const second = await run({ ...context(), config: requiring });

      expect(second.counts).not.toHaveProperty('venues.proposed');
      expect((await cards()).venues).toHaveLength(1);
    });

    it('still skips a record that resolved to an approved venue, address or not', async () => {
      await approveVenueWith('The Ember Room');
      invoke.mockResolvedValue(answer([at({ venueAddress: ADDRESS }), at({}, 'Trivia')]));

      const result = await run({ ...context(), config: requiring });
      const { events, venues } = await cards();

      expect(result.counts).toMatchObject({ 'venues.matched': 2 });
      expect(venues).toHaveLength(0);
      expect(events.every(row => fieldsOf(row).venueCandidateRun === undefined)).toBe(true);
    });
  });

  describe('alsoMatch', () => {
    it('resolves a listing that uses another name of an approved venue, however it is cased, spaced or punctuated', async () => {
      await approveVenueWith('Bellwater Hall', { aliases: ['Hall Annexe', 'The Ember Room'] });
      invoke.mockResolvedValue(answer([at({ venueName: 'THE  EMBER-ROOM!', venueCity: 'riverton' })]));

      const result = await run({ ...context(), config: aliased });
      const { events, venues } = await cards();

      expect(result.counts).toMatchObject({ 'venues.matched': 1 });
      expect(result.counts).not.toHaveProperty('venues.proposed');
      expect(venues).toHaveLength(0);
      // The approved spelling is copied over the printed one, as for any match.
      expect(fieldsOf(events[0]!)).toMatchObject({ venueName: 'Bellwater Hall', venueCity: 'Riverton' });
      expect(fieldsOf(events[0]!)).not.toHaveProperty('venueCandidateRun');
    });

    it('does not resolve the other name in a different town', async () => {
      await approveVenueWith('Bellwater Hall', { aliases: ['The Ember Room'] });
      invoke.mockResolvedValue(answer([at({ venueCity: 'Lakemont' })]));

      const result = await run({ ...context(), config: aliased });
      const { events, venues } = await cards();

      expect(result.counts).not.toHaveProperty('venues.matched');
      expect(venues).toHaveLength(1);
      expect(fieldsOf(events[0]!)).toMatchObject({ venueName: 'The Ember Room', venueCity: 'Lakemont' });
    });

    it('does not resolve against a venue with no list, or with something that is not a list, and does not throw', async () => {
      await approveVenueWith('Bellwater Hall');
      await approveVenueWith('The Corvina', { aliases: 'The Ember Room' });
      await approveVenueWith('The Marlow', { aliases: [null, 7, { name: 'The Ember Room' }] });
      invoke.mockResolvedValue(answer([at({})]));

      const result = await run({ ...context(), config: aliased });

      expect(result.counts).not.toHaveProperty('venues.matched');
      expect((await cards()).venues).toHaveLength(1);
    });

    it('still resolves a listing that prints the venue\'s own name', async () => {
      await approveVenueWith('Bellwater Hall', { aliases: ['The Ember Room'] });
      invoke.mockResolvedValue(answer([at({ venueName: 'bellwater hall' })]));

      const result = await run({ ...context(), config: aliased });
      const { events, venues } = await cards();

      expect(result.counts).toMatchObject({ 'venues.matched': 1 });
      expect(venues).toHaveLength(0);
      expect(fieldsOf(events[0]!).venueName).toBe('Bellwater Hall');
    });

    it('prefers the venue whose own name matches over one that only lists it', async () => {
      await approveVenueWith('Bellwater Hall', { aliases: ['The Ember Room'] });
      await approveVenueWith('The Ember Room');
      invoke.mockResolvedValue(answer([at({ venueName: 'the ember room' })]));

      await run({ ...context(), config: aliased });
      const { events, venues } = await cards();

      expect(venues).toHaveLength(0);
      expect(fieldsOf(events[0]!).venueName).toBe('The Ember Room');
    });
  });
});
