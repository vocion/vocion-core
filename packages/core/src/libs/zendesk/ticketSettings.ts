/**
 * The `tickets` block of a zendesk source: how a hand-off ticket is tagged and
 * titled in this workspace's Zendesk.
 *
 * Nothing here comes from the model. The agent picks a topic name for the
 * ticket; this block turns that name into the tag the account's own triggers
 * route on, and adds the account's fixed tags (an environment tag, say) and an
 * optional subject prefix (`[TEST]` on a test workspace). The requester never
 * comes from here either: it is the end user who tapped the card, or the
 * workspace member testing the hand-off from the dashboard, whose ticket gets
 * the fixed test marking at the bottom of this file on top of these settings.
 *
 * The block is checked when the workspace applies, because it is part of the
 * source's `configSchema` (`libs/sources/zendesk.ts`, run by
 * `validateSourceSpec` in `libs/sources/upsert.ts`). A bad block fails there,
 * in front of the person editing the workspace, and never on an end user's tap.
 */
import { z } from 'zod';

/** One tag. A tag here has no spaces or commas, so it reaches Zendesk as exactly one tag. */
const zendeskTagSchema = z.string().trim().min(1).max(80).regex(/^[^\s,]+$/, 'A Zendesk tag here has no spaces or commas.');

export const zendeskTicketSettingsSchema = z.object({
  /** Topic name, as the agent picks it, to the tag the account routes that topic on. */
  topicTags: z.record(z.string().trim().min(1).max(60), zendeskTagSchema).default({}),
  /** The tag for a topic the agent named that is not in `topicTags`. */
  fallbackTopicTag: zendeskTagSchema,
  /** Tags every hand-off ticket carries, like an environment tag. */
  tags: z.array(zendeskTagSchema).max(20).default([]),
  /** Put in front of every subject, like `[TEST]` on a test workspace. Empty for none. */
  subjectPrefix: z.string().max(40).default(''),
}).strict();

export type ZendeskTicketSettings = z.infer<typeof zendeskTicketSettingsSchema>;

/**
 * The tag for the topic the agent picked: its own tag when the settings name
 * it (matched without regard to case or surrounding spaces), the fallback tag
 * otherwise. Never the topic text itself, so the model can't invent a tag the
 * account's triggers don't know.
 * @param settings - The validated `tickets` block.
 * @param topic - The topic the agent picked.
 */
export function topicTagFor(settings: ZendeskTicketSettings, topic: string): string {
  const wanted = topic.trim().toLowerCase();
  for (const [name, tag] of Object.entries(settings.topicTags)) {
    if (name.trim().toLowerCase() === wanted) {
      return tag;
    }
  }
  return settings.fallbackTopicTag;
}

/**
 * The tags one hand-off ticket carries: its topic tag, then the fixed tags,
 * each once, in that order.
 * @param settings - The validated `tickets` block.
 * @param topic - The topic the agent picked.
 */
export function ticketTagsFor(settings: ZendeskTicketSettings, topic: string): string[] {
  return [...new Set([topicTagFor(settings, topic), ...settings.tags])];
}

/**
 * The subject Zendesk gets: the prefix, a space, then the agent's subject.
 * @param settings - The validated `tickets` block.
 * @param subject - The agent's subject.
 */
export function ticketSubjectFor(settings: ZendeskTicketSettings, subject: string): string {
  const prefix = settings.subjectPrefix.trim();
  return prefix ? `${prefix} ${subject.trim()}` : subject.trim();
}

/** The subject prefix every workspace member's test ticket carries, whatever the source's own prefix is. */
export const MEMBER_TEST_SUBJECT_PREFIX = '[TEST]';

/** The tag every workspace member's test ticket carries, so support can filter them out or route them away. */
export const MEMBER_TEST_TAG = 'vocion-test';

/**
 * The tags on a ticket a workspace member opened as a test from the Vocion
 * dashboard: the usual tags, then `MEMBER_TEST_TAG`. The test tag is fixed
 * here and not read from the settings, so a production workspace whose
 * settings carry no test marking still cannot file a member's test as if a
 * real end user had asked.
 * @param settings - The validated `tickets` block.
 * @param topic - The topic the agent picked.
 */
export function memberTestTagsFor(settings: ZendeskTicketSettings, topic: string): string[] {
  return [...new Set([...ticketTagsFor(settings, topic), MEMBER_TEST_TAG])];
}

/**
 * The subject of a workspace member's test ticket: the usual subject with
 * `MEMBER_TEST_SUBJECT_PREFIX` in front, once. A test workspace whose own
 * prefix is already `[TEST]`, in any letter case, keeps its single prefix.
 * @param settings - The validated `tickets` block.
 * @param subject - The agent's subject.
 */
export function memberTestSubjectFor(settings: ZendeskTicketSettings, subject: string): string {
  const usual = ticketSubjectFor(settings, subject);
  return usual.toUpperCase().startsWith(MEMBER_TEST_SUBJECT_PREFIX) ? usual : `${MEMBER_TEST_SUBJECT_PREFIX} ${usual}`;
}
