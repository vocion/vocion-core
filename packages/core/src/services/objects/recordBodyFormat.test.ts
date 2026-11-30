/**
 * The body/headmatter split is read off the type's schema, never a list of
 * keys — so it is tested against a fictional support ticket type that
 * annotates its prose, and against a type that annotates nothing.
 */
import { describe, expect, it } from 'vitest';
import { bodyFields, fieldDiff, recordBodyEnabled, recordFields, renderRecordBody, restoreSet } from './recordBodyFormat';

const TICKET = {
  schema: {
    type: 'object',
    properties: {
      title: { 'type': 'string', 'x-display': { hidden: true } },
      kind: { 'type': 'string', 'enum': ['bug', 'gap', 'idea', 'question'], 'x-display': { label: 'Kind', format: 'badge', group: 'Triage' } },
      outcome: { 'type': 'string', 'x-display': { label: 'Outcome', role: 'prose', order: 0 } },
      body: { 'type': 'string', 'x-display': { label: 'In their words', role: 'prose', order: 1 } },
      story: { 'type': 'string', 'x-display': { label: 'The story', role: 'prose', order: 2 } },
      askedBy: { 'type': 'object', 'properties': { name: { type: 'string' }, email: { type: 'string' } }, 'x-display': { label: 'Asked by', group: 'Where it came from' } },
      evidence: { 'type': 'object', 'properties': { urls: { type: 'array', items: { type: 'string' } }, screenshotArtifactIds: { type: 'array', items: { type: 'integer' } } }, 'x-display': { label: 'Evidence', role: 'prose', format: 'steps', order: 3 } },
      visuals: { 'type': 'object', 'properties': { beforeArtifactIds: { type: 'array', items: { type: 'integer' } }, surfaceUrl: { type: 'string' } }, 'x-display': { label: 'Visuals', role: 'prose', format: 'steps', order: 4 } },
      acceptance: {
        'type': 'array',
        'items': { type: 'object', required: ['statement'], properties: { statement: { type: 'string' }, met: { type: 'boolean' } } },
        'x-display': { label: 'Acceptance criteria', role: 'prose', format: 'steps', order: 5 },
      },
      state: { 'type': 'string', 'enum': ['new', 'triaged', 'in_scope', 'out_of_scope', 'deferred', 'answered'], 'x-display': { label: 'State', format: 'badge', group: 'Triage' } },
      tags: { 'type': 'array', 'items': { type: 'string' }, 'x-display': { label: 'Tags', group: 'Triage' } },
      priority: { 'type': 'integer', 'minimum': 0, 'maximum': 100, 'x-display': { label: 'Priority', group: 'Ranking' } },
      priorityReason: { 'type': 'string', 'x-display': { label: 'Why that priority', role: 'prose', order: 4 } },
      decisionReason: { 'type': 'string', 'x-display': { label: 'Their reason', role: 'prose', order: 5 } },
    },
  } as Record<string, unknown>,
};

describe('what is body and what is headmatter', () => {
  it('reads the ticket type: its prose strings and its acceptance list are body, facts are not', () => {
    const keys = bodyFields(TICKET.schema).map(f => f.key);

    expect(keys).toEqual(expect.arrayContaining(['outcome', 'body', 'story', 'acceptance', 'priorityReason', 'decisionReason']));
    expect(keys).not.toContain('state');
    expect(keys).not.toContain('tags');
    expect(keys).not.toContain('title');
    // Structured prose (evidence links, the visuals block) is data, not text.
    expect(keys).not.toContain('evidence');
    expect(keys).not.toContain('visuals');
    expect(bodyFields(TICKET.schema).find(f => f.key === 'acceptance')).toMatchObject({ shape: 'statements', statementKey: 'statement' });
    // Reading order is the type's own.
    expect(keys.indexOf('outcome')).toBeLessThan(keys.indexOf('story'));
    expect(keys.indexOf('story')).toBeLessThan(keys.indexOf('acceptance'));
  });

  it('defaults a type that annotates nothing through the named prose keys', () => {
    const schema = { properties: { notes: { type: 'string' }, amount: { type: 'integer' } } };

    expect(bodyFields(schema).map(f => f.key)).toEqual(['notes']);
  });

  it('turns on for every type unless its schema opts out', () => {
    expect(recordBodyEnabled('ticket', TICKET.schema)).toBe(true);
    expect(recordBodyEnabled('vendor', {})).toBe(true);
    expect(recordBodyEnabled('note', null)).toBe(true);
    expect(recordBodyEnabled('vendor', { 'x-record-body': false })).toBe(false);
    expect(recordBodyEnabled('vendor', { 'x-record-body': true })).toBe(true);
    expect(recordBodyEnabled('ticket', { 'x-record-body': false })).toBe(false);
  });
});

describe('rendering', () => {
  it('puts facts in YAML headmatter and prose in sections, the row\'s columns in neither', () => {
    const fields = recordFields({ title: 'Kestrel sign-in', kind: 'bug', state: 'new', story: 'People at Kestrel Capital cannot sign in.', acceptance: [{ statement: 'Sign-in works', met: true }, 'A plain line'] }, TICKET.schema);
    const md = renderRecordBody({ title: 'Kestrel sign-in', schema: TICKET.schema, fields });

    expect(md.startsWith('---\n')).toBe(true);
    expect(md).toMatch(/\nkind: bug\n/);
    expect(md).not.toMatch(/^title:/m);
    expect(md).toContain('# Kestrel sign-in');
    expect(md).toContain('## The story\n\nPeople at Kestrel Capital cannot sign in.');
    expect(md).toContain('- [x] Sign-in works\n- A plain line');
    expect(md.indexOf('The story')).toBeLessThan(md.indexOf('Acceptance criteria'));
  });
});

describe('diff and restore', () => {
  it('diffs values, not key order', () => {
    expect(fieldDiff(TICKET.schema, { askedBy: { name: 'Ana', email: 'ana@northwind.example' } }, { askedBy: { email: 'ana@northwind.example', name: 'Ana' } })).toEqual([]);
    expect(fieldDiff(TICKET.schema, { priority: 1 }, { priority: 2, state: 'new' }).map(c => c.key)).toEqual(['state', 'priority']);
  });

  it('writes only what differs, and clears what the target did not have', () => {
    expect(restoreSet({ priority: 90, state: 'in_scope' }, { state: 'in_scope' }, ['priority', 'state'])).toEqual({ priority: null });
    expect(restoreSet({ priority: 90 }, { priority: 90 }, ['priority'])).toEqual({});
    expect(restoreSet({ title: 'x' }, { title: 'y' }, ['title'])).toEqual({});
  });
});
