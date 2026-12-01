/**
 * WHAT THE PERSON MEANT — read by a model, never by matching words (Chris,
 * 2026-09-29: "we should be using LLM to determine or route based on intent.
 * NEVER HARD CODE WORD MATCHES … ANYWHERE.").
 *
 * Two readings, each one call to a small model bound to one tool whose
 * schema is the typed answer:
 *
 *   - `readIntent` — once, before the turn runs: answer, change, file,
 *     decide or work. An answer turn is read-only (`turnScope.ts`).
 *   - `saidToDecide` — before a decide tool acts on one item for a person:
 *     did their own words say to take exactly that decision?
 *
 * A reader that fails returns "no signal", so the turn is never held up by
 * its own judge, and a failed intent read never makes a turn read-only.
 */
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { z } from 'zod';

export const TURN_ASKS = ['answer', 'change', 'file', 'decide', 'work'] as const;

export const TurnIntentSchema = z.object({
  asks: z.enum(TURN_ASKS).describe([
    'What the person wants from this turn, as ONE of:',
    'answer — to know or understand something: a question, an explanation, a status, how something works, how it would be done, what it would take, why it is so. Asking how a change would be made is still a question. This is the default when they ask rather than tell.',
    'change — an existing record changed (its fields, scope, acceptance, story, title), however they phrase it ("expand the scope", "add X to it").',
    'file — a new or separate record filed, or new work started that does not exist yet. A request phrased politely as a question ("can we add dark mode?") is a filing.',
    'decide — something waiting on them decided: approve, reject, dismiss, build, merge, defer, stop, cancel, send back; or this message confirms one named just before ("do it").',
    'work — some other act done on the record or for them: a mockup, a document, an image, a run, a send.',
  ].join(' ')),
  changed_record_type: z.string().max(60).nullable().describe('With change: the type of the record they want changed, as one lower-case slug (e.g. request); null otherwise.'),
  record_type: z.string().max(60).nullable().describe('With file: its type as one lower-case slug from the types named below (e.g. request, bug); null otherwise.'),
  summary: z.string().max(200).describe('What they want, in one short line.'),
  replies_to_agent: z.boolean().optional().describe('True when the agent\'s previous message asked the person something, or asked them for something, and this message is their reply to it: the fact, value, choice or go-ahead it asked for, however short. They are telling, not asking. False when the agent asked nothing, or when this message asks something of its own.'),
});
export type TurnIntent = z.infer<typeof TurnIntentSchema>;

/**
 * No reading (the read failed, or there is no person's turn). `unread` keeps
 * a failed read from making a turn read-only: a judge that cannot read never
 * stops the person who asked.
 */
export const NO_INTENT: TurnIntent & { unread: true } = { asks: 'answer', changed_record_type: null, record_type: null, summary: '', unread: true };

/**
 * The reading of a turn that answers an open Decision. The answer is a typed
 * record, so the turn is not read again: the person decided, and the asking
 * agent acts on it — never read-only.
 * @param summary - The answer, in a line.
 */
export function answeredIntent(summary: string): TurnIntent {
  return { asks: 'decide', changed_record_type: null, record_type: null, summary: summary.slice(0, 200) };
}

/**
 * The person asked for an act, not an answer.
 * @param intent - The turn's reading.
 */
export function asksForAct(intent: Pick<TurnIntent, 'asks'>): boolean {
  return intent.asks !== 'answer';
}

/**
 * The person asked a question, so the turn writes nothing (`turnScope.ts`).
 * A reply to what the agent itself asked is not a question, whatever `asks`
 * came back as: the agent asked so it could act on the answer (2026-11-11, a
 * one-word answer to the agent's own question made the turn read-only, and
 * passing the answer on was refused). A failed read is never read-only.
 * @param intent - The turn's reading.
 */
export function asksOnlyToKnow(intent: TurnIntent & { unread?: true }): boolean {
  return intent.asks === 'answer' && intent.replies_to_agent !== true && !('unread' in intent);
}

type Model = Pick<BaseChatModel, 'bindTools'>;

async function ask<T>(orgId: string, model: Model, schema: z.ZodType<T>, name: string, description: string, system: string, human: string): Promise<T | null> {
  const { tool } = await import('@langchain/core/tools');
  const { HumanMessage, SystemMessage } = await import('@langchain/core/messages');
  const report = tool(async () => 'recorded', { name, description, schema: schema as never });
  const bound = model.bindTools!([report], { tool_choice: name } as never);
  const res = await bound.invoke([new SystemMessage(system), new HumanMessage(human)]) as { tool_calls?: Array<{ name: string; args: unknown }> };
  const { chargeModelCall } = await import('@/services/budget/chargeModelCall');
  await chargeModelCall({ orgId, feature: 'chat.judge', role: 'classifier', response: res });
  const call = (res.tool_calls ?? []).find(c => c.name === name);
  const parsed = call ? schema.safeParse(call.args) : null;
  return parsed?.success ? parsed.data : null;
}

async function classifier(orgId: string): Promise<Model> {
  const { buildChatModelForOrg } = await import('@/libs/llm');
  return buildChatModelForOrg('classifier', orgId, { temperature: 0, streaming: false, maxTokens: 500 }) as Promise<Model>;
}

/**
 * What the person wants from this turn.
 * @param input - The turn.
 * @param input.orgId - The workspace.
 * @param input.message - The person's message.
 * @param input.previous - The exchange just before it, when there is one.
 * @param input.previous.person - What the person said last.
 * @param input.previous.agent - What the agent answered.
 * @param input.page - The record the person is on, as they know it ("request #201"), when there is one.
 * @param input.waiting - What is waiting on them here, one line each.
 * @param input.recordTypes - The record types the agent can file, for `record_type`.
 * @param model - Injected in tests.
 */
export async function readIntent(input: { orgId: string; message: string; previous?: { person?: string; agent?: string }; page?: string | null; waiting?: string; recordTypes?: string[] }, model?: Model): Promise<TurnIntent & { unread?: true }> {
  try {
    const out = await ask(input.orgId, model ?? await classifier(input.orgId), TurnIntentSchema, 'report_intent', 'Report what the person wants from this turn.', 'You read one message a person sent to an agent in a work app and report, as typed fields, what they want. Judge the meaning, not the wording. Answer only through the tool.', [
      input.page ? `The person is on the page of ${input.page}.` : 'The person is not on a record\'s page.',
      input.waiting ? `Waiting on them here:\n${input.waiting}` : '',
      input.recordTypes && input.recordTypes.length > 0 ? `Record types this agent can file: ${input.recordTypes.join(', ')}` : '',
      input.previous?.person ? `They said just before: ${input.previous.person.slice(0, 1_500)}` : '',
      input.previous?.agent ? `The agent's previous message, which theirs may be a reply to: ${input.previous.agent.slice(-1_500)}` : '',
      `Their message now: ${input.message.slice(0, 4_000)}`,
    ].filter(Boolean).join('\n\n'));
    return out ?? NO_INTENT;
  } catch (err) {
    console.warn('turn judge: intent read failed', { orgId: input.orgId, message: (err as Error).message });
    return NO_INTENT;
  }
}

export const SaidToDecideSchema = z.object({
  said: z.boolean().describe('The person\'s own words (the latest message, or the one before it when the latest only confirms it) tell the agent to take exactly this decision — this action, on this target. Words about the same work that ask for a different action are not consent to this one.'),
  // No length cap in the schema: a long request is quoted whole, and a cap here failed the parse
  // and read as no consent (2026-10-21, a 400-character "use the browser to …"). Cut after.
  quote: z.string().nullable().describe('Their words that say it, quoted exactly (the sentence that says it, not the whole message); null when they did not.'),
});

/**
 * THE AUTHORIZATION A DECISION TAKEN FOR A PERSON NEEDS: did they say to do
 * exactly this? A decide tool acts on a person's behalf only when a model
 * reading their own words says yes — never on a word match, and never on the
 * agent's own reading of the thread. False on any failure.
 * @param input - The decision and the person's words.
 * @param input.orgId - The workspace.
 * @param input.messages - The person's recent messages, newest first (the latest, then the one before).
 * @param input.decision - The decision, as a sentence ("approve proposal #5201: Build vanity links").
 * @param input.page - The record the person is on, so "build this" reads as that record (2026-10-02: "Plan this again and build it" on FE-224 read as no consent without it).
 * @param input.asked - The agent's message their latest one replies to, where the person reads only words (a thread): what a bare "yes" is a yes to. Context for their words, never consent itself.
 * @param model - Injected in tests.
 */
export async function saidToDecide(input: { orgId: string; messages: string[]; decision: string; page?: string | null; asked?: string | null }, model?: Model): Promise<{ said: boolean; quote: string | null }> {
  if (input.messages.length === 0) {
    return { said: false, quote: null };
  }
  try {
    const out = await ask(input.orgId, model ?? await classifier(input.orgId), SaidToDecideSchema, 'report_consent', 'Report whether the person said to take this decision.', 'An agent is about to take a decision on a person\'s behalf. You decide from the person\'s own words only whether they told it to take exactly this decision: this action, on this target, with this effect. A question about it, a maybe, a different decision, or a decision about something else is not consent. Consent to one action is never consent to another on the same work: a person who asked to defer, close, file or change a record has not asked for a revert, a merge, a deploy, a delete or any other change to production unless they named that action themselves. Answer only through the tool.', [
      input.page ? `The person is on the page of ${input.page}; "this" or "it" in their words means that record.` : '',
      `The decision: ${input.decision}`,
      input.asked ? `The agent's message just before theirs, which their words may be a reply to. It is not the person's word; when it asked them for exactly this decision, a reply that agrees is their word for it, and when it asked for anything else, it is not: ${input.asked.slice(-1_500)}` : '',
      `The person, latest message: ${input.messages[0]!.slice(0, 2_000)}`,
      input.messages[1] ? `The person, message before: ${input.messages[1].slice(0, 2_000)}` : '',
    ].filter(Boolean).join('\n\n'));
    return out ? { said: out.said, quote: out.quote ? out.quote.slice(0, 300) : null } : { said: false, quote: null };
  } catch (err) {
    console.warn('turn judge: consent read failed', { orgId: input.orgId, message: (err as Error).message });
    return { said: false, quote: null };
  }
}

/**
 * ANSWERS FIRST. While a Decision is open in a conversation, the person's
 * next message is read against it before it is routed or intent-read: did
 * they answer it — by number, by label, by meaning — in their own words, or
 * is this a new topic? A model returns the typed field; code routes on it
 * (`decisionAnswerFromReading`).
 */
export const DecisionAnswerReadSchema = z.object({
  answers_open_decision: z.object({
    kind: z.enum(['option', 'free_text', 'none']).describe([
      'option — the message picks one or more of the listed options, by number ("2", "the second"), by label, or by meaning ("go with the API repo").',
      'free_text — the message answers the question in their own words but is not one of the options: a different value, a condition, "neither, use X".',
      'none — the message is not an answer: a new topic, a different request, or a question ABOUT the decision rather than an answer to it.',
    ].join(' ')),
    option_ids: z.array(z.string().max(80)).max(8).describe('With option: the ids of every option the message picks, in the order said. Empty otherwise.'),
    free_text: z.string().max(2_000).nullable().describe('With free_text: their answer, in their words. Null otherwise.'),
  }),
});
export type DecisionAnswerReading = z.infer<typeof DecisionAnswerReadSchema>['answers_open_decision'];

/** No reading: the message is routed as it would have been, and the Decision stays docked. */
export const NO_DECISION_ANSWER: DecisionAnswerReading = { kind: 'none', option_ids: [], free_text: null };

/**
 * Does this message answer the open Decision? Fails to "none", so a judge
 * that cannot read never holds up the turn — the message routes as usual and
 * the Decision stays where it is.
 * @param input - The message and the Decision.
 * @param input.orgId - The workspace.
 * @param input.message - What the person typed.
 * @param input.decision - The open Decision.
 * @param input.decision.question - Its question.
 * @param input.decision.options - Its options, in the order the card numbers them.
 * @param input.decision.allowOther - Whether a free-text answer is accepted.
 * @param input.decision.multiple - Whether several options may be chosen.
 * @param model - Injected in tests.
 */
export async function readDecisionAnswer(input: { orgId: string; message: string; decision: { question: string; options: ReadonlyArray<{ id: string; label: string; consequence?: string }>; allowOther: boolean; multiple: boolean } }, model?: Model): Promise<DecisionAnswerReading> {
  try {
    const d = input.decision;
    const out = await ask(input.orgId, model ?? await classifier(input.orgId), DecisionAnswerReadSchema, 'report_decision_answer', 'Report whether the message answers the open decision.', 'An agent asked a person one question in a work app, shown as a card with numbered options. You read the person\'s next message and report, as typed fields, whether it answers that question. Judge the meaning, not the wording. Answer only through the tool.', [
      `Open decision: ${d.question}`,
      d.options.length > 0 ? `Options, numbered as the card shows them:\n${d.options.map((o, i) => `${i + 1}. [id ${o.id}] ${o.label}${o.consequence ? ` — ${o.consequence}` : ''}`).join('\n')}` : 'It has no options: it is answered in words.',
      d.multiple ? 'Several options may be chosen together.' : 'Exactly one option may be chosen.',
      d.allowOther ? 'An answer in their own words is accepted.' : 'Only the options are accepted.',
      `Their message now: ${input.message.slice(0, 4_000)}`,
    ].join('\n\n'));
    return out?.answers_open_decision ?? NO_DECISION_ANSWER;
  } catch (err) {
    console.warn('turn judge: decision answer read failed', { orgId: input.orgId, message: (err as Error).message });
    return NO_DECISION_ANSWER;
  }
}

/**
 * The answer code routes on, from the model's reading — or null when the
 * message is not an answer this Decision can take, and routes as usual.
 *
 * Options the Decision does not have are dropped. Two options on a Decision
 * that takes one ("1 and 3") is not a choice the card could make: it is the
 * person's words, so it goes to the asking agent as a free-text answer where
 * free text is accepted, and routes as usual where it is not.
 * @param decision - The open Decision.
 * @param decision.options - Its options.
 * @param decision.allowOther - Whether a free-text answer is accepted.
 * @param decision.multiple - Whether several options may be chosen.
 * @param reading - What the judge read.
 * @param message - What the person typed.
 */
export function decisionAnswerFromReading(decision: { options: ReadonlyArray<{ id: string }>; allowOther: boolean; multiple: boolean }, reading: DecisionAnswerReading, message: string): import('@/libs/decisions/decision').DecisionAnswer | null {
  const words = message.trim();
  const asText = (text: string) => (decision.allowOther && text.trim() ? { kind: 'free_text' as const, text: text.trim() } : null);
  if (reading.kind === 'none') {
    return null;
  }
  if (reading.kind === 'free_text') {
    return asText(reading.free_text?.trim() || words);
  }
  const known = [...new Set(reading.option_ids)].filter(id => decision.options.some(o => o.id === id));
  if (known.length === 0) {
    return asText(words);
  }
  if (known.length > 1 && !decision.multiple) {
    return asText(words);
  }
  return { kind: 'option', optionIds: known };
}

export const UnableClaimSchema = z.object({
  claims_unable: z.boolean().describe('The agent\'s reply tells the person it cannot, is unable to or has no way to do the act they asked for (update, send, publish, file, run, execute it), or tells them to do it themselves, instead of doing it.'),
  action_id: z.string().max(120).nullable().describe('With claims_unable: the id, from the list, of the action that does what they asked; null when none on the list does.'),
});
export type UnableClaim = z.infer<typeof UnableClaimSchema>;

/**
 * Added to the read when the turn tried no action. Without it the read
 * cannot tell "the step I just ran failed" from "it failed an hour ago, so I
 * did not try", and it let the second through as a real failure (2026-12-01,
 * a ticket hand-off that had failed twice before the fix was deployed).
 */
const TRIED_NOTHING_NOTE = 'The agent tried no action on this turn before answering; at most it looked things up. So any failure its reply describes happened earlier in the conversation, not now. A reply that points at an earlier failure, or sends the person to do it themselves, without trying again now, IS a claim that it cannot.';

/**
 * CAN BEFORE CAN'T (2026-10-28, a HubSpot deal update: "I can't execute the
 * CRM update directly in this session", then done at once when the person said
 * "yes you can"). Did the reply say it cannot do what was asked, and which of
 * the turn's actions does it? A model reads the reply against the catalog;
 * code routes on the typed fields (`services/agents/canDo.ts`). Never claims
 * on a failure of a step the turn ran. A failure the reply only remembers
 * from earlier in the conversation is different: the turn tried nothing, so
 * the read is told so (`triedNothing`), counted off the turn's own tool
 * calls and never off the reply's words.
 * @param input - The turn.
 * @param input.triedNothing - The turn tried no action before answering (`triedNoAct` in `canDo.ts`).
 * @param input.orgId - The workspace.
 * @param input.message - What the person asked.
 * @param input.reply - What the agent answered.
 * @param input.actions - The turn's action catalog, one line each (`id — what it does`).
 * @param model - Injected in tests.
 */
export async function readUnableClaim(input: { orgId: string; message: string; reply: string; actions: ReadonlyArray<{ id: string; line: string }>; triedNothing?: boolean }, model?: Model): Promise<UnableClaim> {
  const none: UnableClaim = { claims_unable: false, action_id: null };
  if (!input.reply.trim() || input.actions.length === 0) {
    return none;
  }
  try {
    const out = await ask(input.orgId, model ?? await classifier(input.orgId), UnableClaimSchema, 'report_unable', 'Report whether the agent said it cannot do what was asked, and which action does it.', 'An agent in a work app answered a person. You report, as typed fields, whether its reply says it cannot do the act the person asked for, and which action from the list does that act. Judge the meaning, not the wording. A reply that did the act, or explains a real failure of a step it ran, is not a claim that it cannot. Answer only through the tool.', [
      `Actions the agent has:\n${input.actions.map(a => `${a.id} — ${a.line}`).join('\n').slice(0, 8_000)}`,
      `The person asked: ${input.message.slice(0, 2_000)}`,
      `The agent answered: ${input.reply.slice(-3_000)}`,
      ...(input.triedNothing ? [TRIED_NOTHING_NOTE] : []),
    ].join('\n\n'));
    if (!out) {
      return none;
    }
    const known = out.action_id && input.actions.some(a => a.id === out.action_id) ? out.action_id : null;
    return { claims_unable: out.claims_unable, action_id: known };
  } catch (err) {
    console.warn('turn judge: unable-claim read failed', { orgId: input.orgId, message: (err as Error).message });
    return none;
  }
}
