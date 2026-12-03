/**
 * The signed-in ("all") Help Center read against a fake Zendesk: no network, no
 * real account. The rules pinned here are the ones a plausible edit would
 * quietly break, and each one protects a golfer or a secret:
 *   - who may open an article is decided in code, failing closed, from
 *     Zendesk's own fields, and never by the model;
 *   - a restricted article never keeps its link;
 *   - a draft never reaches the caller;
 *   - the credential goes only to the account's own zendesk.com host, with the
 *     hc:read scope, and never on the anonymous path.
 */
import type { HelpCenterReader } from './helpCenterClient';
import { describe, expect, it } from 'vitest';
import { depsFor, FakeZendesk, tokenAnswer } from './fakeZendesk';
import { listHelpCenterArticles, readHelpCenterArticles, visibilityOfSignedInArticle } from './helpCenterClient';

const LIST_PATH = '/api/v2/help_center/en-us/articles';
const TARGET = { origin: 'https://acme.zendesk.com', locale: 'en-us', access: 'all' as const };

let clientCounter = 0;

/**
 * A signed-in reader with a client id nobody used before, because tokens are
 * cached per client and a reused one would skip the token request a test wants
 * to look at.
 * @param subdomain - The account.
 */
function freshReader(subdomain = 'acme'): HelpCenterReader {
  clientCounter += 1;
  return { kind: 'signed_in', credentials: { subdomain, clientId: `client-${clientCounter}`, clientSecret: `fixture-secret-${clientCounter}` } };
}

/**
 * An article with one field left out entirely, as Zendesk might omit it.
 * @param id - Article id.
 * @param field - The field to remove.
 */
function articleWithout(id: number, field: string) {
  return Object.fromEntries(Object.entries(article(id)).filter(([key]) => key !== field));
}

/**
 * One article as Zendesk's list sends it.
 * @param id - Article id.
 * @param fields - Fields to add or override.
 */
function article(id: number, fields: Record<string, unknown> = {}) {
  return {
    id,
    title: `Title ${id}`,
    body: `<p>Body ${id}</p>`,
    html_url: `https://help.example.com/hc/en-us/articles/${id}`,
    updated_at: '2026-11-01T00:00:00Z',
    draft: false,
    user_segment_id: null,
    ...fields,
  };
}

describe('who may open an article, decided in code and failing closed', () => {
  it.each([
    ['published and visible to everyone', { draft: false, user_segment_id: null }, 'public'],
    ['published, no multi-segment list at all', { draft: false, user_segment_id: null, user_segment_ids: undefined }, 'public'],
    ['published, an empty multi-segment list', { draft: false, user_segment_id: null, user_segment_ids: [] }, 'public'],
    ['published, limited to one user segment', { draft: false, user_segment_id: 4455 }, 'restricted'],
    ['published, limited to several user segments', { draft: false, user_segment_id: null, user_segment_ids: [4455, 9] }, 'restricted'],
    ['published, with no user_segment_id field at all (an omission must not read as everyone)', { draft: false }, 'restricted'],
    ['published, user_segment_id is a string, which Zendesk never sends', { draft: false, user_segment_id: 'null' }, 'restricted'],
    ['a draft', { draft: true, user_segment_id: null }, 'draft'],
    ['no draft field at all (an omission must not read as published)', { user_segment_id: null }, 'draft'],
    ['draft is the text "false", not the boolean', { draft: 'false', user_segment_id: null }, 'draft'],
    ['a restricted draft is a draft first', { draft: true, user_segment_id: 4455 }, 'draft'],
    ['user_segment_ids is the text "5", not a list', { draft: false, user_segment_id: null, user_segment_ids: '5' }, 'restricted'],
    ['user_segment_ids is the number 0', { draft: false, user_segment_id: null, user_segment_ids: 0 }, 'restricted'],
    ['user_segment_ids is an object', { draft: false, user_segment_id: null, user_segment_ids: {} }, 'restricted'],
  ])('%s is %s', (_label, fields, expected) => {
    expect(visibilityOfSignedInArticle(fields as Record<string, unknown>)).toBe(expected);
  });
});

describe('a signed-in list', () => {
  it('returns public and restricted articles and never a draft', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1), article(2, { user_segment_id: 77 }), article(3, { draft: true }), article(4, { draft: true, user_segment_id: 77 })], next_page: null } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed.ok && listed.articles.map(a => [a.id, a.visibility])).toEqual([[1, 'public'], [2, 'restricted']]);
  });

  it('keeps the link of a public article and removes the link of a restricted one, at parse time', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1), article(2, { user_segment_id: 77 }), articleWithout(5, 'user_segment_id')], next_page: null } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    const byId = new Map(listed.ok ? listed.articles.map(a => [a.id, a]) : []);

    expect(byId.get(1)!.html_url).toBe('https://help.example.com/hc/en-us/articles/1');
    expect(byId.get(2)!.html_url).toBeNull();
    // The restricted article's text is still there to inform the answer.
    expect(byId.get(2)!.body).toBe('<p>Body 2</p>');
    // No user_segment_id field: read as restricted, so no link either.
    expect(byId.get(5)).toMatchObject({ visibility: 'restricted', html_url: null });
  });

  it('walks every page, and drops the drafts on later pages too', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [
        { status: 200, body: { articles: [article(1), article(2, { draft: true })], count: 4, next_page: 'https://acme.zendesk.com/next' } },
        { status: 200, body: { articles: [article(3, { user_segment_id: 5 }), article(4, { draft: true })], count: 4, next_page: null } },
      ],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed.ok && listed.articles.map(a => a.id)).toEqual([1, 3]);
    expect(fake.sentTo(LIST_PATH).map(call => new URL(call.url).searchParams.get('page'))).toEqual(['1', '2']);
    // Zendesk's own count includes the drafts, so it would overstate what is returned.
    expect(listed.ok && listed.totalCount).toBeNull();
  });

  it('keeps walking past a page that holds only drafts, so the published articles after it are not lost', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [
        { status: 200, body: { articles: [article(1, { draft: true }), article(2, { draft: true })], next_page: 'https://acme.zendesk.com/next' } },
        { status: 200, body: { articles: [article(3)], next_page: null } },
      ],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed.ok && listed.articles.map(a => a.id)).toEqual([3]);
    expect(fake.sentTo(LIST_PATH)).toHaveLength(2);
  });

  it('retries a 5xx once, then reports a typed failure and no partial list', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [{ status: 503 }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_server_error', status: 503 });
    expect(!listed.ok && listed.message).toContain('do not answer from memory');
    expect(fake.sentTo(LIST_PATH)).toHaveLength(2);
  });
});

describe('a signed-in read of one article', () => {
  it('hands over a restricted article\'s text with no link, and a public one with its link', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [`${LIST_PATH}/10`]: [{ status: 200, body: { article: article(10) } }],
      [`${LIST_PATH}/11`]: [{ status: 200, body: { article: article(11, { user_segment_id: 77 }) } }],
    });

    const read = await readHelpCenterArticles(TARGET, ['10', '11'], depsFor(fake), freshReader());

    expect(read).toMatchObject([
      { id: '10', status: 'found', article: { visibility: 'public', html_url: 'https://help.example.com/hc/en-us/articles/10' } },
      { id: '11', status: 'found', article: { visibility: 'restricted', html_url: null, body: '<p>Body 11</p>' } },
    ]);
  });

  it('answers not_found for a draft, so its text is never handed over, and for an article Zendesk does not have', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [`${LIST_PATH}/20`]: [{ status: 200, body: { article: article(20, { draft: true }) } }],
      [`${LIST_PATH}/21`]: [{ status: 404 }],
    });

    const read = await readHelpCenterArticles(TARGET, ['20', '21'], depsFor(fake), freshReader());

    expect(read).toEqual([{ id: '20', status: 'not_found' }, { id: '21', status: 'not_found' }]);
  });
});

describe('the same Help Center read in both modes', () => {
  /**
   * A Zendesk that answers by who is asking, as the Help Center does: anonymous
   * callers get public articles only; a signed-in caller also gets restricted
   * articles and drafts.
   * @param url - The requested URL.
   * @param init - The request.
   */
  async function helpCenterThatFiltersByCaller(url: string, init: RequestInit): Promise<Response> {
    if (new URL(url).pathname === '/oauth/tokens') {
      return new Response(JSON.stringify({ access_token: 'token-1', token_type: 'bearer', scope: 'hc:read', expires_in: 3600 }), { status: 200 });
    }
    const signedIn = new Headers(init.headers).has('authorization');
    const everything = [article(1), article(2, { user_segment_id: 77 }), article(3, { draft: true })];
    const visible = signedIn ? everything : [article(1)];
    return new Response(JSON.stringify({ articles: visible, next_page: null }), { status: 200 });
  }

  it('public returns public and no private; all returns public and private; neither returns a draft', async () => {
    const publicTarget = { origin: 'https://acme.zendesk.com', locale: 'en-us', access: 'public' as const };
    const deps = { fetch: helpCenterThatFiltersByCaller, checkHost: async () => ({ ok: true as const }) };

    const publicList = await listHelpCenterArticles(publicTarget, deps);
    const allList = await listHelpCenterArticles(TARGET, deps, freshReader());

    expect(publicList.ok && publicList.articles.map(a => [a.id, a.visibility])).toEqual([[1, 'public']]);
    expect(allList.ok && allList.articles.map(a => [a.id, a.visibility])).toEqual([[1, 'public'], [2, 'restricted']]);
    expect(allList.ok && allList.articles.find(a => a.visibility === 'restricted')!.html_url).toBeNull();
  });
});

describe('where the credential goes', () => {
  it('asks for the hc:read scope and sends the token only to the account\'s own zendesk.com host, even when the target names a custom domain', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-for-help-center')],
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1)], next_page: null } }],
    });
    const customDomainTarget = { origin: 'https://help.example.com', locale: 'en-us', access: 'all' as const };

    await listHelpCenterArticles(customDomainTarget, depsFor(fake), freshReader());

    const hosts = new Set(fake.calls.map(call => new URL(call.url).host));

    expect([...hosts]).toEqual(['acme.zendesk.com']);

    const mint = JSON.parse(String(fake.sentTo('/oauth/tokens')[0]!.init.body));

    expect(mint).toMatchObject({ grant_type: 'client_credentials', scope: 'hc:read' });

    const apiHeaders = new Headers(fake.sentTo(LIST_PATH)[0]!.init.headers);

    expect(apiHeaders.get('authorization')).toBe('Bearer token-for-help-center');
  });

  it('sends no token and makes no token request on the anonymous path, which is what keeps public mode public', async () => {
    const fake = new FakeZendesk({
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1)], next_page: null } }],
    });
    const publicTarget = { origin: 'https://acme.zendesk.com', locale: 'en-us', access: 'public' as const };
    const deps = { ...depsFor(fake), checkHost: async () => ({ ok: true as const }) };

    const listed = await listHelpCenterArticles(publicTarget, deps);

    expect(listed.ok).toBe(true);
    expect(fake.sentTo('/oauth/tokens')).toHaveLength(0);
    expect(new Headers(fake.calls[0]!.init.headers).has('authorization')).toBe(false);
  });
});

describe('an answer that lacks the draft field', () => {
  // Zendesk's documented single-article example omits `draft`. Whether the live answer does is
  // unverified (a release gate in docs/guides/zendesk.md), so the omission fails closed AND is reported.
  it('reads nothing and says why, instead of guessing the article is published or answering not_found', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [`${LIST_PATH}/30`]: [{ status: 200, body: { article: articleWithout(30, 'draft') } }],
    });

    const read = await readHelpCenterArticles(TARGET, ['30'], depsFor(fake), freshReader());

    expect(read).toMatchObject([{ id: '30', status: 'error', failure: { error: 'help_center_publication_unconfirmed' } }]);
    expect(JSON.stringify(read)).not.toContain('Body 30');
  });

  it('leaves such an article out of a list and counts it, separately from a real draft', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-1')],
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1), articleWithout(2, 'draft'), article(3, { draft: true })], next_page: null } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed.ok && listed.articles.map(a => a.id)).toEqual([1]);
    expect(listed.ok && listed.withheldUnconfirmed).toBe(1);
  });
});

describe('when Zendesk will not sign the client in', () => {
  it('reports a missing token endpoint as a failed sign-in, never as an article that does not exist', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [{ status: 404 }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());
    const read = await readHelpCenterArticles(TARGET, ['31'], depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_not_authorized', status: 404 });
    expect(read).toMatchObject([{ id: '31', status: 'error', failure: { error: 'help_center_not_authorized' } }]);
  });

  it('says the OAuth client needs hc:read when the token request is refused for that scope, without leaking the secret, and reads nothing', async () => {
    const reader = freshReader();
    const fake = new FakeZendesk({
      '/oauth/tokens': [{ status: 400, body: { error: 'invalid_scope', error_description: 'The scope is not allowed.' } }],
      [LIST_PATH]: [{ status: 200, body: { articles: [article(1)], next_page: null } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), reader);

    expect(listed).toMatchObject({ ok: false, error: 'help_center_not_authorized' });
    expect(!listed.ok && listed.message).toContain('hc:read');
    expect(!listed.ok && listed.message).toContain('helpCenter.access to public');
    expect(JSON.stringify(listed)).not.toContain(reader.kind === 'signed_in' ? reader.credentials.clientSecret : '');
    expect(fake.sentTo(LIST_PATH)).toHaveLength(0);
  });

  it('does not fall back to an anonymous read of public articles, which would hide that the setting is not working', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [{ status: 401, body: { error: 'invalid_client' } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_not_authorized' });
    expect(fake.calls.every(call => new URL(call.url).pathname === '/oauth/tokens')).toBe(true);
  });
});

describe('when Zendesk answers a signed-in read with a failure', () => {
  const tokens = { '/oauth/tokens': [tokenAnswer('token-1')] };

  it('reports a 429 as rate limited, waits once at most (inside the shared client) and never retries it again in the Help Center layer', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [{ status: 429, headers: { 'retry-after': '3' } }] });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_rate_limited', status: 429 });
    expect(!listed.ok && listed.message).toContain('do not answer from memory');
    expect(fake.sentTo(LIST_PATH)).toHaveLength(2);
    expect(fake.waits).toEqual([3000]);
  });

  it('reports a 429 with no Retry-After at once, with one request and no wait', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [{ status: 429 }] });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_rate_limited' });
    expect(fake.sentTo(LIST_PATH)).toHaveLength(1);
    expect(fake.waits).toEqual([]);
  });

  it('mints a fresh token and sends the request again when the first token is refused with a 401', async () => {
    const fake = new FakeZendesk({
      '/oauth/tokens': [tokenAnswer('token-old'), tokenAnswer('token-new')],
      [LIST_PATH]: [{ status: 401 }, { status: 200, body: { articles: [article(1)], next_page: null } }],
    });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: true });
    expect(fake.sentTo('/oauth/tokens')).toHaveLength(2);

    const sent = fake.sentTo(LIST_PATH).map(call => new Headers(call.init.headers).get('authorization'));

    expect(sent).toEqual(['Bearer token-old', 'Bearer token-new']);
  });

  it('retries a network failure once and then says Zendesk was unreachable, with no partial list', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [new Error('socket hang up')] });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_unreachable' });
    expect(fake.sentTo(LIST_PATH)).toHaveLength(2);
  });

  it('retries once when the connection drops in the middle of the body, and reports unreachable, not a generic HTTP error', async () => {
    const reader = freshReader();
    let listCalls = 0;
    const fake = new FakeZendesk({ ...tokens });
    const deps = {
      ...depsFor(fake),
      fetch: async (url: string, init: RequestInit) => {
        if (new URL(url).pathname !== LIST_PATH) {
          return fake.send(url, init);
        }
        listCalls += 1;
        const cutOff = new ReadableStream({ start: (controller) => {
          controller.error(new Error('connection reset'));
        } });
        return new Response(cutOff, { status: 200 });
      },
    };

    const listed = await listHelpCenterArticles(TARGET, deps, reader);

    expect(listed).toMatchObject({ ok: false, error: 'help_center_unreachable' });
    expect(listCalls).toBe(2);
  });

  it('says the credential is not authorized for a 403 on the call, and does not retry it', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [{ status: 403, body: { error: 'Forbidden' } }] });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_not_authorized', status: 403 });
    expect(!listed.ok && listed.message).toContain('Connectors page');
    expect(fake.sentTo(LIST_PATH)).toHaveLength(1);
  });

  it('does not call a 400 on the call itself an authorization problem, because it names no credential or scope', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [{ status: 400, body: { error: 'InvalidPage' } }] });

    const listed = await listHelpCenterArticles(TARGET, depsFor(fake), freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_http_error', status: 400 });
    expect(!listed.ok && listed.message).not.toContain('hc:read');
  });

  it('stops at the byte cap instead of holding a huge answer, and says so without retrying', async () => {
    const fake = new FakeZendesk({ ...tokens, [LIST_PATH]: [{ status: 200, body: { articles: [article(1, { body: `<p>${'x'.repeat(5000)}</p>` })], next_page: null } }] });

    const listed = await listHelpCenterArticles(TARGET, { ...depsFor(fake), maxResponseBytes: 1000 }, freshReader());

    expect(listed).toMatchObject({ ok: false, error: 'help_center_too_large' });
    expect(fake.sentTo(LIST_PATH)).toHaveLength(1);
  });
});
