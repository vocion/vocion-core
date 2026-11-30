import { describe, expect, it } from 'vitest';
import { recordLinker, recordLinksOf } from '@/libs/workspace/recordHref';
import { reportLead, runChanges } from './runChanges';

/**
 * What an agent run is credited with filing or changing comes from the
 * sentence each tool wrote back, never from what the model said about it.
 * Outputs below are the tools' own wording (`services/agents/tools/*`).
 * @param tool
 * @param input
 * @param output
 * @param error
 */
const call = (tool: string, input: Record<string, unknown>, output: string | null, error: string | null = null) => ({ tool, input, output, error });

describe('what a run filed or changed', () => {
  it('reads each write the tool reported, with a link to the record', () => {
    expect(runChanges([
      call('update_object', { object_type: 'job', id: 77 }, 'job #77 "Room PDF export" updated — status written (run #3, confidence 0.9). Done for you.'),
      call('propose_action', { action_id: 'objects.propose_candidate' }, 'objects.propose_candidate is DONE (run #4, confidence 0.9) — it was reversible. Result: {"mode":"recorded","objectId":130,"objectType":"ticket"}'),
      call('propose_action', { action_id: 'worker.start_task' }, 'worker.start_task is DONE (run #5, confidence 0.9) — it ran. Result: {"workerRunId":502,"agentSlug":"site-engineer","taskId":77}'),
      call('file_ask', { title: 'Which rooms first?' }, 'Ask #88 filed (question, run #6). A person decides it there.'),
      call('render_markdown', {}, 'Rendered markdown "Release notes" (2 sections), now open beside the conversation at v1. To change it later call update_artifact(640, …) rather than rendering a second one.'),
    ])).toEqual([
      { text: 'Updated job #77 "Room PDF export"', href: '/dashboard/objects/77' },
      { text: 'Filed ticket #130', href: '/dashboard/objects/130' },
      { text: 'Ran start task — RUN-502', href: '/dashboard/runs/502' },
      { text: 'Filed ask #88 "Which rooms first?"', href: '/dashboard/inbox/ask%3A88' },
      { text: 'Made markdown "Release notes"', href: '/dashboard/artifacts/640' },
    ]);
  });

  it('says a write that waits for a person is waiting, and never counts a refusal, a failure or a read', () => {
    expect(runChanges([
      call('update_object', { object_type: 'ticket', id: 41 }, 'Update to ticket #41 (priority) is PENDING a person\'s decision (run #7, confidence 0.4 was under the bar). Do NOT say the record changed.'),
      call('propose_action', { action_id: 'gmail.send' }, 'Proposed gmail.send → action run #8 is PENDING human approval in the review queue (confidence 0.7).'),
      call('update_object', { object_type: 'ticket', id: 42 }, 'Update refused (forbidden): nope'),
      call('update_object', { object_type: 'ticket', id: 43 }, null, 'boom'),
      call('read_object', { id: 41 }, '{"id":41}'),
    ])).toEqual([
      { text: 'Proposed a change to ticket #41 — waiting for a person', href: '/dashboard/objects/41' },
      { text: 'Proposed send — waiting for a person', href: null },
    ]);
  });

  it('names a record written five times once, at its last write', () => {
    const write = (n: number) => call('update_object', { object_type: 'ticket', id: 41 }, `ticket #41 "v${n}" updated — state written (run #${n}).`);
    const out = runChanges([write(1), call('file_ask', {}, 'Ask #9 filed (question, run #2).'), write(2)]);

    expect(out.map(o => o.text)).toEqual(['Filed ask #9', 'Updated ticket #41 "v2"']);
  });

  it('links each record in its workspace (#827)', () => {
    const link = recordLinker(recordLinksOf('northwind'));
    const out = runChanges([call('update_object', { object_type: 'ticket', id: 41 }, 'ticket #41 updated — state written (run #1).')], link);

    expect(out[0]!.href).toBe('/w/northwind/dashboard/objects/41');
  });
});

describe('the first lines of a run\'s report', () => {
  it('drops headings and marks, keeps two lines, cuts at a sentence', () => {
    expect(reportLead('## Verdict\n\n**Filed** ticket #41 as in scope.\n\nMore after.')).toBe('Verdict Filed ticket #41 as in scope.');
    expect(reportLead(`${'A long sentence that keeps going. '.repeat(20)}`, 80)).toBe('A long sentence that keeps going. A long sentence that keeps going.');
    expect(reportLead('\n\n')).toBeNull();
  });
});

it('names the endpoint and the source of a pending rest.request, not "request"', () => {
  expect(runChanges([
    call('propose_action', { action_id: 'rest.request', action_input: { sourceSlug: 'acme-delivery', action: 'update_milestone', input: { documentId: 'm-12' }, summary: 'Move it.' } }, 'Proposed rest.request → action run #9 is PENDING human approval in the review queue (confidence 0.7).'),
  ])).toEqual([{ text: 'Proposed update milestone on acme-delivery — waiting for a person', href: null }]);
});
