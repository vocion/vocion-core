import { describe, expect, it } from 'vitest';
import { actionInputHints } from './registry';

describe('the fields each action takes, for a model', () => {
  it('names the fields with * on the required ones, through refinements, for the actions cards are refused on', () => {
    const hints = actionInputHints(['objects.propose_candidate', 'tracker.create_issue', 'tracker.comment', 'ask.file']);

    expect(hints).toMatch(/^objects\.propose_candidate: .*objectType\*/m);
    // Required by the refine, not the shape, until 2026-09-25 — and so unmarked, and left out (the last refusal standing on walk 17).
    expect(hints).toMatch(/objects\.propose_candidate: .*dedupOn\*=\[…\]/);
    expect(hints).toMatch(/^tracker\.create_issue: .*issueType\*.*summary\*/m);
    expect(hints).toMatch(/^tracker\.create_issue: .*recordId(?!\*)/m);
    expect(hints).toMatch(/^ask\.file: .*title\*/m);
    // Values too: the enum's options, a number — what the second wave of refusals was about.
    expect(hints).toMatch(/^ask\.file: .*kind\*?=approval\|input\|ruling/m);
    expect(hints).toMatch(/^ask\.file: .*decisionCost\*?=number/m);
    // An array of objects names its element's fields (walk 19's refusal: objectRefs.0.type).
    expect(hints).toMatch(/^ask\.file: .*objectRefs\*?=\[\{type\*/m);
    expect(hints).toMatch(/^tracker\.comment: .*kind=completion\|sensitive\|update/m);
  });

  it('tells the model an action with no fields takes {}, never a blank line it might fill in', () => {
    expect(actionInputHints(['third_party_live_chat.start'])).toBe('third_party_live_chat.start: (no fields; send {})');
    // An action with fields still lists them.
    expect(actionInputHints(['zendesk.create_ticket'])).toMatch(/^zendesk\.create_ticket: .*subject\*/);
  });

  it('describes every registered action when asked for none in particular', () => {
    expect(actionInputHints().split('\n').length).toBeGreaterThan(10);
  });
});
