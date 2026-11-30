import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/objects/recordHref', () => ({
  recordLinksForOrg: async () => ({ workspaceSlug: 'kestrel', codes: new Map([['ticket', 'TIC'], ['deal', 'DEAL']]) }),
}));

const { db } = await import('@/libs/DB');
const { artifactSchema, businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');
const { recordMentionLinks } = await import('./recordMentionLinks');

const ORG = 'org_mention_links';

async function record(slug: string, label: string, title: string): Promise<number> {
  const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug, label }).returning({ id: businessObjectTypeSchema.id });
  const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title, metadata: {} } as never).returning({ id: businessObjectSchema.id });
  return row!.id;
}

describe('the answer\'s record mentions, resolved against the workspace', () => {
  it('links a real ticket by #id, by its type\'s slug, label and code; leaves a wrong kind and a missing id alone', async () => {
    const ticket = await record('ticket', 'Issue', 'Link expiry');
    const deal = await record('deal', 'Deal', 'Northwind renewal');
    // Ids this small are ranks as often as records; pad the text to real ids.
    const text = `Fix #${ticket} next (ticket ${ticket}, issue ${ticket}, TIC-${ticket}). Deal ${ticket} is not a deal, nor is DEAL-${ticket}; deal ${deal} is. #999999 does not exist.`;

    const links = await recordMentionLinks(ORG, text);
    const byText = Object.fromEntries(links.map(l => [l.text, l.href]));
    const href = `/w/kestrel/dashboard/objects/${ticket}`;

    expect(byText[`ticket ${ticket}`]).toBe(href);
    expect(byText[`issue ${ticket}`]).toBe(href);
    expect(byText[`TIC-${ticket}`]).toBe(href);
    expect(byText[`Deal ${ticket}`]).toBeUndefined();
    expect(byText[`DEAL-${ticket}`]).toBeUndefined();
    expect(byText[`deal ${deal}`]).toBe(`/w/kestrel/dashboard/objects/${deal}`);
    expect(byText['#999999']).toBeUndefined();
    // A bare #id below ten is left alone (a rank more often than a record).
    expect(byText[`#${ticket}`]).toBe(ticket >= 10 ? href : undefined);
  });

  it('links an artifact the answer names when it is this workspace\'s, and never as a record of the same number', async () => {
    const [mine] = await db.insert(artifactSchema).values({ orgId: ORG, kind: 'chart', title: 'Cumulative revenue' }).returning({ id: artifactSchema.id });
    const [theirs] = await db.insert(artifactSchema).values({ orgId: 'org_someone_else', kind: 'chart', title: 'Not yours' }).returning({ id: artifactSchema.id });
    const text = `The chart is artifact #${mine!.id}. Artifact ${theirs!.id} is another workspace's.`;

    const byText = Object.fromEntries((await recordMentionLinks(ORG, text)).map(l => [l.text, l.href]));

    expect(byText[`artifact #${mine!.id}`]).toBe(`/w/kestrel/dashboard/artifacts/${mine!.id}`);
    expect(byText[`Artifact ${theirs!.id}`]).toBeUndefined();
    expect(byText[`#${mine!.id}`]).toBeUndefined();
  });

  it('says nothing, and throws nothing, for an answer with no numbers', async () => {
    expect(await recordMentionLinks(ORG, 'Nothing to link here.')).toEqual([]);
  });
});
