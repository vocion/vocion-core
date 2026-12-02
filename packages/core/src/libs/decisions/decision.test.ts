/**
 * A Decision is the ask, read as one shape. Fixtures are fictional
 * (Northwind, Kestrel Capital).
 */
import type { AskLike } from './decision';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DECIDER } from '@/libs/needsYou/deadlines';
import { answerLine, answerProblem, decisionAnswerWire, decisionForModel, decisionKindOf, decisionOptionsOf, decisionStateOf, decisionTitle, decisionViewOf, failedRunNote, plainText, previewText, readDecisionAnswerWire } from './decision';

const repo: AskLike = {
  id: 41,
  kind: 'ruling',
  title: 'Which repo should the factory build in?',
  body: 'Two repos match "Northwind".',
  options: [
    { id: 'portal', label: 'Northwind Portal', description: 'Builds land in the customer portal.' },
    { id: 'api', label: 'Northwind API', description: 'Builds land in the API; CI runs on every push.', recommended: true, action: { id: 'objects.update_meta', input: { objectId: 7 } } },
  ],
  status: 'open',
  agentSlug: 'product-manager',
  ownerUserId: 'usr-dana',
  conversationId: 392,
  allowOther: true,
  multiSelect: false,
  createdAt: new Date('2026-10-08T12:00:00Z'),
};

describe('a Decision read off an ask', () => {
  it('maps the ask\'s kinds onto the five Decision kinds, without a vocabulary of its own', () => {
    expect(decisionKindOf('input')).toBe('question');
    expect(decisionKindOf('credential')).toBe('question');
    expect(decisionKindOf('ruling')).toBe('choice');
    expect(decisionKindOf('recommendation')).toBe('choice');
    expect(decisionKindOf('approval')).toBe('approval');
    expect(decisionKindOf('merge')).toBe('approval');
    expect(decisionKindOf('gate')).toBe('approval');
    expect(decisionKindOf('signoff')).toBe('signoff');
    expect(decisionKindOf('setup')).toBe('setup');
  });

  it('draws the recommended option first, with its consequence and whether it runs an effect', () => {
    expect(decisionOptionsOf(repo)).toEqual([
      { id: 'api', label: 'Northwind API', consequence: 'Builds land in the API; CI runs on every push.', recommended: true, hasEffect: true },
      { id: 'portal', label: 'Northwind Portal', consequence: 'Builds land in the customer portal.' },
    ]);
  });

  it('answers an approval that named no options with Approve or Reject, and a question with words only', () => {
    expect(decisionOptionsOf({ kind: 'approval', options: [] }).map(o => o.id)).toEqual(['approve', 'reject']);
    expect(decisionOptionsOf({ kind: 'input', options: [] })).toEqual([]);
    expect(decisionViewOf({ ...repo, kind: 'input', options: [], allowOther: false }).allowOther).toBe(true);
  });

  it('reads the state off the row: open, answered, skipped, defaulted, withdrawn, expired, undone', () => {
    expect(decisionStateOf({ status: 'open' })).toBe('open');
    expect(decisionStateOf({ status: 'open' }, { clockHeld: true })).toBe('expired');
    expect(decisionStateOf({ status: 'done', decidedBy: 'usr-dana' })).toBe('answered');
    expect(decisionStateOf({ status: 'approved', decidedBy: DEFAULT_DECIDER })).toBe('defaulted');
    expect(decisionStateOf({ status: 'skipped', decidedBy: 'usr-dana' })).toBe('skipped');
    expect(decisionStateOf({ status: 'superseded' })).toBe('withdrawn');
    expect(decisionStateOf({ status: 'done', decidedBy: 'usr-dana' }, { effectUndone: true })).toBe('undone');
  });

  it('carries what was answered, by option id and label, every option chosen', () => {
    const view = decisionViewOf({ ...repo, multiSelect: true, status: 'done', decision: 'api', chosenOptionIds: ['api', 'portal'], decidedBy: 'usr-dana', decidedAt: new Date('2026-10-08T12:05:00Z'), decidedVia: 'card' });

    expect(view.state).toBe('answered');
    expect(view.answer).toEqual({ kind: 'option', optionIds: ['api', 'portal'], labels: ['Northwind API', 'Northwind Portal'], freeText: null, by: 'usr-dana', at: '2026-10-08T12:05:00.000Z', via: 'card' });
  });

  it('reads an "other" answer as their own words', () => {
    const view = decisionViewOf({ ...repo, status: 'done', decision: 'other', decisionNote: 'Neither — Kestrel Capital\'s fork', decidedBy: 'usr-dana', decidedVia: 'composer' });

    expect(view.answer).toMatchObject({ kind: 'free_text', freeText: 'Neither — Kestrel Capital\'s fork', via: 'composer' });
  });
});

describe('what an answer may be', () => {
  const view = decisionViewOf(repo);

  it('takes one known option, a non-empty answer in words where words are offered, or a skip', () => {
    expect(answerProblem(view, { kind: 'option', optionIds: ['api'] })).toBeNull();
    expect(answerProblem(view, { kind: 'free_text', text: 'use the fork' })).toBeNull();
    expect(answerProblem(view, { kind: 'skip' })).toBeNull();
  });

  it('refuses two options on a Decision that takes one, an unknown option, empty words, and words where only options are offered', () => {
    expect(answerProblem(view, { kind: 'option', optionIds: ['api', 'portal'] })).toBe('this decision takes one option');
    expect(answerProblem(view, { kind: 'option', optionIds: ['gateway'] })).toBe('no such option: gateway');
    expect(answerProblem(view, { kind: 'free_text', text: '  ' })).toMatch(/cannot be empty/);
    expect(answerProblem({ ...view, allowOther: false }, { kind: 'free_text', text: 'x' })).toMatch(/takes one of its options/);
  });

  it('refuses any answer to a Decision already decided', () => {
    expect(answerProblem({ ...view, state: 'answered' }, { kind: 'option', optionIds: ['api'] })).toBe('it was already decided');
  });

  it('takes several options where several may be chosen', () => {
    expect(answerProblem({ ...view, multiple: true }, { kind: 'option', optionIds: ['api', 'portal'] })).toBeNull();
    expect(answerProblem({ ...view, multiple: true }, { kind: 'option', optionIds: ['api', 'api'] })).toMatch(/twice/);
  });
});

describe('the answer on the wire and to the agent', () => {
  it('reads exactly one of options, words or skip — and nothing else', () => {
    expect(readDecisionAnswerWire({ id: 41, option_ids: ['api'] })).toEqual({ id: 41, subject: 'ask', answer: { kind: 'option', optionIds: ['api'] }, via: 'card' });
    expect(readDecisionAnswerWire({ id: 41, free_text: ' the fork ' })).toEqual({ id: 41, subject: 'ask', answer: { kind: 'free_text', text: 'the fork' }, via: 'card' });
    expect(readDecisionAnswerWire({ id: 41, skip: true })).toEqual({ id: 41, subject: 'ask', answer: { kind: 'skip' }, via: 'card' });
    expect(readDecisionAnswerWire({ id: 6061, subject: 'proposal', option_ids: ['approve'] })).toEqual({ id: 6061, subject: 'proposal', answer: { kind: 'option', optionIds: ['approve'] }, via: 'card' });
    expect(readDecisionAnswerWire({ id: 41 })).toBeNull();
    expect(readDecisionAnswerWire({ id: 41, skip: true, option_ids: ['api'] })).toBeNull();
    expect(readDecisionAnswerWire({ id: -1, skip: true })).toBeNull();
    expect(readDecisionAnswerWire('approve')).toBeNull();
    expect(readDecisionAnswerWire({ id: 41, option_ids: ['approve'], via: 'chat_chip' })).toEqual({ id: 41, subject: 'ask', answer: { kind: 'option', optionIds: ['approve'] }, via: 'chat_chip' });
  });

  it('round-trips through the wire shape the client sends, ask or proposal', () => {
    for (const answer of [{ kind: 'option' as const, optionIds: ['api'] }, { kind: 'free_text' as const, text: 'the fork' }, { kind: 'skip' as const }]) {
      expect(readDecisionAnswerWire(decisionAnswerWire({ id: 41 }, answer))).toEqual({ id: 41, subject: 'ask', answer, via: 'card' });
      expect(readDecisionAnswerWire(decisionAnswerWire({ id: 6061, subject: 'proposal' }, answer))).toEqual({ id: 6061, subject: 'proposal', answer, via: 'card' });
    }
  });

  it('is told to the asking agent as the record of what was chosen, by id — never as their words', () => {
    const view = decisionViewOf(repo);
    const told = decisionForModel(view, { kind: 'option', optionIds: ['api'] });

    expect(told).toContain('[decision #41 answered] Which repo should the factory build in?');
    expect(told).toContain('Chosen: Northwind API (option api) — its action ran as theirs');
    expect(told).toContain('do not ask it again');
    expect(decisionForModel(view, { kind: 'skip' })).toContain('Skipped: the person chose not to answer');
    expect(decisionForModel(view, { kind: 'free_text', text: 'the fork' })).toContain('Answered in their own words: the fork');
  });

  it('says the answer in one line for the transcript\'s receipt', () => {
    const view = decisionViewOf(repo);

    expect(answerLine(view, { kind: 'option', optionIds: ['api', 'portal'] })).toBe('Northwind API, Northwind Portal');
    expect(answerLine(view, { kind: 'skip' })).toBe('Skipped');
  });
});

describe('phase two: subjects, links, sign-off', () => {
  it('keys a Decision by its subject and id, so a question and a proposal never collide', async () => {
    const { decisionKey } = await import('./decision');

    expect(decisionKey({ id: 41 })).toBe('ask:41');
    expect(decisionKey({ id: 41, subject: 'proposal' })).toBe('proposal:41');
  });

  it('keeps a link option only when it opens an in-app path', () => {
    const options = decisionOptionsOf({ kind: 'setup', options: [
      { id: 'connect:github', label: 'Connect with GitHub', href: '/api/connect/github/start?connector=github' },
      { id: 'evil', label: 'Elsewhere', href: 'https://evil.example/login' },
      { id: 'proto', label: 'Protocol-relative', href: '//evil.example' },
    ] });

    expect(options.map(o => [o.id, o.href ?? null])).toEqual([['connect:github', '/api/connect/github/start?connector=github'], ['evil', null], ['proto', null]]);
  });

  it('a sign-off with no options is Approve or Discard — revising is the answer in their own words', () => {
    const view = decisionViewOf({ id: 9, kind: 'signoff', title: 'Sign off the Northwind proposal v3?', status: 'open', objectRefs: [{ type: 'artifact', id: '77' }] });

    expect(view.kind).toBe('signoff');
    expect(view.options).toEqual([
      { id: 'approve', label: 'Approve', consequence: 'Marks it approved, as it stands.', recommended: true },
      { id: 'reject', label: 'Discard', consequence: 'Nothing is kept or sent.' },
    ]);
    expect(view.allowOther).toBe(true);
    expect(view.refs).toEqual([{ type: 'artifact', id: '77' }]);
  });

  it('tells the asker what it asked with and what the answer was about, and a proposal as a proposal', () => {
    const told = decisionForModel({ id: 12, question: 'Build "Request link creator"', body: 'Why: no link can be made today', refs: [{ type: 'artifact', id: '41' }], options: [{ id: 'build', label: 'Build it', consequence: 'Files it as a request and starts the build.' }] }, { kind: 'option', optionIds: ['build'] });

    expect(told).toContain('Asked with: Why: no link can be made today');
    expect(told).toContain('About: artifact #41');
    expect(told).toContain('Chosen: Build it (option build) — Files it as a request and starts the build.');
    expect(decisionForModel({ id: 6061, subject: 'proposal', question: 'Move Northwind', options: [] }, { kind: 'skip' })).toContain('[proposal #6061 answered]');
  });

  it('links a context URL only when it is an in-app path', () => {
    expect(decisionViewOf({ ...repo, contextUrl: '/dashboard/missions/pipeline/41' }).href).toBe('/dashboard/missions/pipeline/41');
    expect(decisionViewOf({ ...repo, contextUrl: 'https://github.example/pull/127' }).href).toBeUndefined();
  });
});

describe('an approval, asked as a permission prompt', () => {
  it('is titled "Allow <agent> to <plain action>?" — a question already asked as one keeps its words', () => {
    expect(decisionTitle({ kind: 'approval', question: 'Move Northwind to Negotiation' }, 'Revenue lead')).toBe('Allow Revenue lead to move Northwind to Negotiation?');
    expect(decisionTitle({ kind: 'approval', question: 'HubSpot: update deal 4410.' }, null)).toBe('Allow the agent to HubSpot: update deal 4410?');
    expect(decisionTitle({ kind: 'approval', question: 'Send the follow-up to Kestrel Capital?' }, 'Revenue lead')).toBe('Send the follow-up to Kestrel Capital?');
    expect(decisionTitle({ kind: 'choice', question: 'Which repo' }, 'Product manager')).toBe('Which repo');
  });

  it('shows its payload as plain text — the storage fence is not part of it — and an approval with no named options is Allow once or Deny', () => {
    expect(previewText('```json\n{\n  "to": "pat@northwind.example"\n}\n```')).toBe('{\n  "to": "pat@northwind.example"\n}');
    expect(previewText('dealstage → negotiation')).toBe('dealstage → negotiation');
    expect(previewText('  ')).toBeNull();

    const view = decisionViewOf({ ...repo, kind: 'gate', options: [], contextMd: '```json\n{"to":"pat@northwind.example"}\n```' });

    expect(view.options.map(o => [o.id, o.label])).toEqual([['approve', 'Allow once'], ['reject', 'Deny']]);
    expect(view.preview).toBe('{"to":"pat@northwind.example"}');
    expect(decisionViewOf({ ...repo, contextMd: 'not an approval' }).preview).toBeUndefined();
  });
});

it('passes failed execution to the continuation instead of telling it to act again', () => {
  const text = decisionForModel({ id: 7, subject: 'proposal', question: 'Correct expense', options: [{ id: 'approve', label: 'Allow once', consequence: 'Runs it as you.' }] }, { kind: 'option', optionIds: ['approve'] }, { runId: 7, status: 'failed', error: 'MCP tool reported failure' });

  expect(text).toContain('Execution result for ACT-7: failed');
  expect(text).toContain('not pending or processing');
  expect(text).toContain('MCP tool reported failure');
  expect(text).not.toContain('Act on it now');
  expect(text).not.toContain('Runs it as you.');
});

it('does not execute a completed approved action again', () => {
  const text = decisionForModel({ id: 7, subject: 'proposal', question: 'Correct expense', options: [] }, { kind: 'option', optionIds: ['approve'] }, { runId: 7, status: 'done' });

  expect(text).toContain('already executed');
  expect(text).toContain('do not submit or propose it again');
});

// 2026-10-23: a bulk decline read only "done", and the reply said "Done.
// Cleared 100" beside a queue still holding rows it was asked to clear.
it('hands the continuation the action\'s own account, and forbids "done" while it says something is open', () => {
  const text = decisionForModel({ id: 9, subject: 'proposal', question: 'Decline 112 decisions: Open decisions waiting 7 days or more', options: [{ id: 'approve', label: 'Allow once', consequence: 'Runs it as you.' }] }, { kind: 'option', optionIds: ['approve'] }, { runId: 9, status: 'done', resultLine: 'Declined 112 of the 112 on the card. Still open in that selection: 6 runs (a paused run is resumed or cancelled on its own page).' });

  expect(text).toContain('What it did, in its own words: Declined 112 of the 112 on the card. Still open in that selection: 6 runs');
  expect(text).toContain('never call it done or cleared');
});

describe('text a synced system escaped', () => {
  it('reads a CRM deal name the way the person typed it', () => {
    const view = decisionViewOf({ ...repo, title: 'Northwind &amp; Kestrel: 8 weekly flags, no action', options: [{ id: 'close', label: 'Mark &quot;closed-lost&quot;', description: 'Removes it from open pipeline &#8212; both deals' }] });

    expect(view.question).toBe('Northwind & Kestrel: 8 weekly flags, no action');
    expect(view.options[0]?.label).toBe('Mark "closed-lost"');
    expect(view.options[0]?.consequence).toBe('Removes it from open pipeline — both deals');
  });

  it('leaves text with no entity, and an unknown one, as it is', () => {
    expect(plainText('Q3 & Q4 <draft>')).toBe('Q3 & Q4 <draft>');
    expect(plainText('a &notanentity; b')).toBe('a &notanentity; b');
  });
});

it('tells the agent a failed approved run is that attempt only, so a later ask is put up again (a ticket hand-off, 2026-12-01)', () => {
  const text = decisionForModel({ id: 12, subject: 'proposal', question: 'Create a ticket', options: [{ id: 'approve', label: 'Allow once', consequence: 'Runs it as you.' }] }, { kind: 'option', optionIds: ['approve'] }, { runId: 12, status: 'failed', error: 'Zendesk could not be reached.' });

  expect(text).toContain('Execution result for ACT-12: failed. Error: Zendesk could not be reached.');
  expect(text).toContain('never run it again on your own');
  expect(text).toContain('when the person asks for it again, put it up again for them to approve');
  expect(text).not.toContain('assume another attempt is authorized');
});

describe('what the agent is told after an approved run failed', () => {
  it('says the connection is not authorized and who fixes it, and never to show a secret', () => {
    const note = failedRunNote('not_authorized');

    expect(note).toContain('the connection is not authorized');
    expect(note).toContain('a workspace admin has to reconnect it');
    expect(note).toContain('Never show a key, token or any other secret value.');
    expect(note).toContain('still try when they ask');
  });

  it('says an app that was down usually comes back, and offers to try again', () => {
    expect(failedRunNote('unavailable')).toContain('could not be reached or was busy, which usually passes');
    expect(failedRunNote('unavailable')).not.toContain('not authorized');
  });

  it('sends nobody to reconnect when the action could not say why it failed', () => {
    expect(failedRunNote(null)).not.toContain('reconnect');
    expect(failedRunNote(null)).not.toContain('could not be reached');
  });

  it('always keeps "that attempt only" and the ways forward when it keeps failing', () => {
    for (const kind of ['not_authorized', 'unavailable', null] as const) {
      expect(failedRunNote(kind)).toContain('never tell them it is unavailable because an earlier attempt failed');
      expect(failedRunNote(kind)).toContain('try again in a little while, start a new chat, or contact support');
    }
  });

  it('passes the kind to the agent as a category, with none of the error on a card\'s path', () => {
    const view = { id: 7, question: 'Open a ticket?', options: [{ id: 'allow_once', label: 'Allow once' }], subject: 'proposal' as const, body: null, refs: [] };
    const told = decisionForModel(view as never, { kind: 'option', optionIds: ['allow_once'] }, { runId: 3, status: 'failed', failureKind: 'not_authorized' });

    expect(told).toContain('Execution result for ACT-3: failed.');
    expect(told).not.toContain('Error:');
    expect(told).toContain('the connection is not authorized');
  });

  it('leaves the outside app\'s own words out when the failure has a kind, and keeps them when it has none', () => {
    const view = { id: 7, question: 'Open a ticket?', options: [{ id: 'allow_once', label: 'Allow once' }], subject: 'proposal' as const, body: null, refs: [] };
    const answer = { kind: 'option' as const, optionIds: ['allow_once'] };
    const vendorWords = 'Zendesk refused the OAuth token: invalid_token at northwind.zendesk.example';

    expect(decisionForModel(view as never, answer, { runId: 3, status: 'failed', error: vendorWords, failureKind: 'not_authorized' })).not.toContain('invalid_token');
    expect(decisionForModel(view as never, answer, { runId: 3, status: 'failed', error: 'RecordInvalid: subject is blank' })).toContain('Error: RecordInvalid: subject is blank');
  });
});
