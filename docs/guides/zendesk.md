# Zendesk

A workspace connects one Zendesk account through an OAuth client, and Vocion
calls the account live. Nothing is synced or copied into Vocion.

Today the connector holds the credential and runs Test connection. It is the
base that Zendesk tools call through (`libs/zendesk/client.ts`): each tool asks
for only the OAuth scopes its own calls use. The Help Center tools
([below](#help-center-articles)) read anonymously by default and send no
credential; a source can opt in to signed-in reads with `helpCenter.access: all`
([below](#public-only-or-all-articles-helpcenteraccess)).

## Why an OAuth client, not an API token

Zendesk is retiring API tokens. Existing accounts could no longer make new ones
from October 27, 2026, and every remaining API token is deactivated on April 30,
2027 ([Zendesk: migrating from API tokens to OAuth](https://developer.zendesk.com/documentation/authentication/oauth-migration/)).
Vocion uses the OAuth client credentials grant instead, which needs no person
to sign in.

## Connecting it

1. **Make the OAuth client.** A Zendesk admin opens Admin Center → Apps and
   integrations → APIs → OAuth clients → **Add OAuth client**, and sets:
   - **Client kind:** Confidential. Public clients cannot use the client
     credentials grant.
   - **Identifier:** this is the client ID Vocion asks for.
   - **Scopes:** empty allows every scope ("Leave this field empty to allow
     all scopes"; not verified against a live account). If you limit it, allow at least `users:read`, which Test
     connection uses.
   - Save. The **Secret** field appears once the page refreshes after Save,
     and Zendesk shows it in full only once, so copy it then.

   Source: [Zendesk: Using OAuth authentication with your application](https://support.zendesk.com/hc/en-us/articles/4408845965210).
2. **Credential** (`zendesk` platform):
   - **Subdomain:** the part of your Zendesk address before `.zendesk.com`.
     `acme`, `acme.zendesk.com` and `https://acme.zendesk.com/` all work.
     Shown in full.
   - **Client ID:** the client's Identifier. Shown in full.
   - **Client secret:** stored encrypted and never shown again.
3. **Add a Zendesk source.** Its settings are optional (see
   [Help Center articles](#help-center-articles)): the credential names the
   account. Its slug is `zendesk`, so a workspace file that declares
   `slug: zendesk` adopts it instead of adding a second one. If another kind
   of source already holds that slug (sample tickets under `local-files`, for
   example), the new source takes the first free one, `zendesk-2`, `zendesk-3`
   and so on, rather than taking over that source. Adding Zendesk again then
   finds that moved source instead of adding another.
4. **Test connection.** See below.

One Zendesk credential per workspace: one OAuth client covers the whole
account.

## Whose name the calls go out under

A client credentials token acts as the admin who made the OAuth client, with
that admin's permissions. If that admin is later deactivated or loses access,
calls made with the client's tokens fail
([Zendesk](https://support.zendesk.com/hc/en-us/articles/4408845965210)). Make
the client from the admin account you want Vocion's work to appear under.

## What Test connection checks

Read-only. Nothing is saved in Vocion.

| Check | Passes when |
|---|---|
| Gets an OAuth token | Zendesk issues a token for `users:read`, and lists that scope as granted. Zendesk still issues a token for a scope it does not recognise, then refuses every call made with it, so a missing scope fails here rather than later. |
| Reads which Zendesk user the client acts as | `GET /api/v2/users/me.json` answers, and the user's role is `admin` or `agent`. Shows the role and user ID, never the name or email. An `end-user` fails, because working tickets needs an agent or admin. |

Each test mints a new token, so a client revoked since the last test fails
straight away.

## Tokens

- Vocion asks for a one-hour token (Zendesk allows 300 to 172,800 seconds) and
  keeps it in the server's memory, per account, client, secret and set of
  scopes. Saving a new secret gets a new token.
- A token is replaced 5 minutes before it expires, or in its last tenth when
  that is shorter. A tenth is shorter than 5 minutes for any token under 50
  minutes, so the one-hour token Vocion asks for keeps the full 5 minutes, the
  assumed 30-minute token is replaced 3 minutes early, and Zendesk's shortest,
  5-minute token is still used for 4.5 minutes rather than not at all.
- If Zendesk's answer leaves out `expires_in`, Vocion assumes 30 minutes,
  Zendesk's default for clients made on or after April 30, 2026.
- The client credentials grant gives no refresh token, so an expired token is
  replaced by asking for a new one.
- A call Zendesk answers with 401 gets one fresh token and is sent once more.
  A second 401 is reported. Nothing else is retried, except one short wait when
  Zendesk answers 429 with a `Retry-After` of 10 seconds or less.

Token facts: [Zendesk: Create token for grant type](https://developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/).

## Help Center articles

Two tools read the account's Help Center for an agent, live, so an
answer comes from the article as it is today and there is nothing to sync. An
agent has them only when its `connectorSources` include a Zendesk source. On the
Tools page they appear in their own Zendesk family, held by the agents that
have the source.

| Tool | The model passes | It returns |
|---|---|---|
| `zendesk_list_help_center_articles` | nothing | Every readable article's `id`, `title` and `snippet` (the first 120 characters of the text, HTML removed). Walks the pages of 100 itself, up to 10 pages, and says `truncated: true` if it stopped there or if the 40,000-character cap cut the list, with a `truncation` note that tells the model to say the list is incomplete. |
| `zendesk_get_help_center_articles` | 1 to 3 article ids | Per article: `id`, `title` (cut at 200 characters), `html_url` (cut at 2,000), `updated_at` (cut at 64; `null` unless Zendesk sent a string) and the text with HTML removed, cut at 8,000 characters (`truncated: true`, `total_characters`, and a `truncation` note telling the model to say the article is longer and to link its `html_url`, when it was). An id with no readable article is `not_found` and the others still return; an id that could not be read is a row with `status: 'error'`, an error code and a message. A failure of the whole call comes back as `ok: false` with `error` and `message`. |

The intended flow is title lookup: list once, pick up to 3 articles by meaning
from the titles, read them, answer only from what they say, and link each
`html_url` that is there (a restricted article has none, see below).

### Settings

An optional `helpCenter` block on the source, set in the workspace's source
file (the add-source form does not ask for it):

```yaml
name: Zendesk
slug: zendesk
kind: zendesk
config:
  helpCenter:
    host: https://help.example.com # optional
    locale: en-us # optional
    access: public # optional: public (the default) or all
```

- **`host`**: an `https` origin on a DNS name, such as
  `https://help.example.com`. A path, query, port or `user:pass@` is refused,
  as are `http`, `localhost`, a trailing dot (`help.example.com.`) and any IP
  address: IPv4 in any form (`8.8.8.8`, `0x08.0x08.0x08.0x08`, `134744072`) or
  bracketed IPv6. An address would skip the DNS check below. Custom domains are
  allowed because Help Centers often use them. The name must resolve to public
  addresses only: checked before the call for a clear error, and again on the
  connection itself, which refuses any private address and dials only the
  addresses it checked, so a name that changes its answer between the check and
  the connect is not followed to a private address.
  Without a host, the tools read `https://{subdomain}.zendesk.com` using the
  subdomain on the workspace's Zendesk credential (only that non-secret field
  is used). With neither, the tools answer `help_center_not_configured`.
- **`locale`**: the Help Center language, in Zendesk's lowercase form (`en-us`,
  `pt-br`, `es-419`). Defaults to `en-us`.

- **`access`**: `public` (the default) or `all`. See the next section.

A source saved with no settings (`{}`) is still valid and reads the default
host and locale, in `public` access: nothing about an existing workspace changes
until someone sets `access: all`.

### Public only or all articles (`helpCenter.access`)

| | `public` (default) | `all` |
|---|---|---|
| How it reads | Anonymous GETs, no credential sent | Signed in with the Zendesk OAuth client, scope `hc:read` |
| Public articles | Yes | Yes |
| Articles restricted to a user segment (for example signed-in users or agents only) | No | Yes, marked restricted |
| Drafts | No | **No, never** |
| Where requests go | `helpCenter.host`, else `{subdomain}.zendesk.com` | Only `{subdomain}.zendesk.com` from the credential. `helpCenter.host` is ignored for the request, so a custom domain never receives a token |
| Needs a connected credential | Only when no `host` is set | Always |

Turn it on in the workspace's source file:

```yaml
config:
  helpCenter:
    locale: en-us
    access: all # reads restricted articles too; drafts stay out
```

**Before turning it on**, the OAuth client must be allowed to ask for `hc:read`
(Admin Center → Apps and integrations → APIs → OAuth clients). A client whose
Scopes field is empty allows every scope (not verified against a live account) and needs no change; a client whose
Scopes are limited needs `hc:read` added
([Zendesk: Using OAuth authentication](https://support.zendesk.com/hc/en-us/articles/4408845965210)).
Without it Zendesk refuses the token with `invalid_scope` and every read answers
`help_center_not_authorized`, telling an admin what to fix. It never falls back
to a public read, so a wrong setting is visible instead of quietly returning
fewer articles. Check a dev workspace before production: the token acts as the
admin who made the OAuth client, so it sees what that admin can see.

**Restricted articles are decided by code, never by the model.** In `all` access
the client reads Zendesk's own fields on each article and fails closed
([Zendesk: Articles API](https://developer.zendesk.com/api-reference/help_center/help-center-api/articles/)):

- An article is **published** only when `draft` is exactly `false`. `true`, a
  missing field or any other value reads as a draft and is dropped before
  anything is listed, counted or read. Asking to read a draft by id answers
  `not_found`, with none of its text.
- An article is **public** only when `user_segment_id` is `null` ("accessible to
  everyone") and `user_segment_ids` is absent or empty. A user segment, several
  segments, or a missing field all read as **restricted**.
- A restricted article's `html_url` is removed when the article is parsed, and
  web addresses are removed from its title and text (`http://` and `https://`,
  other schemes, `www.`, Zendesk hosts, `//host/path`, Help Center paths such as
  `/hc/en-us/articles/2` with or without a host in front, also when written
  with spaces, zero-width characters, full-width letters or character
  references like `&#58;`), typed or left as
  the text of a link, so neither its own address nor any other reaches the
  model. An address deliberately split apart by markup or spelling is not
  caught; the structural guarantee is the removed `html_url` and dropped link
  targets, and the text removal is a second line behind it. Its row says
  `linkable: false` (a read row also says `visibility: restricted`). A read row
  carries the instruction: never link it or give its address, use it
  only to inform the answer in the agent's own words, and do not quote it. A list
  says that once for the whole list (`restricted_note`) instead of on every row,
  so a mostly restricted Help Center is not cut short by the 40,000-character
  cap. The rest of the text comes back as ordinary text, so the agent can answer
  from it. When a restricted article's text is cut, the note does not tell the
  model to link the rest.
- **Quoting is an assumption, not a decision.** The ticket asked whether support
  may quote private content or only paraphrase it, and it is not answered yet.
  The code says paraphrase only. Confirm it with the client before relying on it.
- A **public** article keeps its own text as written, links included. If a
  public article's text points at a restricted article's address, that address
  is not removed, because code cannot tell which addresses lead to restricted
  articles.
- In `all` access every list row also says `linkable` (a read also says
  `visibility`), and `total_articles` is `null` for a list that was cut at the
  page cap, because the rows read are not a total. Zendesk's own count may
  include drafts, which is not verified. A list that leaves articles out because Zendesk did not say whether
  they are published says how many (`withheld_unconfirmed`). In `public` access
  rows keep the exact shape they always had, and `total_articles` is as before.

#### Before turning it on, check these in dev

Three things could not be checked without a live account. All three fail
closed, so a surprise shows up as missing articles or an error, not as a leak.
They were run once against a live dev Help Center on 7 Dec 2026 and passed:
a list in `all` access returned articles, a single-article read came back
`status: "ok"`, and `html_url` carried the Help Center's own host. Run them
again in dev for any other Help Center before turning `all` on.

1. **The OAuth client allows `hc:read`** (above). **Pass:** Scopes on the client is empty or lists `hc:read`, and a list in `all` access returns articles. **Fail:** Scopes is limited and lacks it, and reads answer `help_center_not_authorized`.
2. **A single-article answer carries `draft`.** Have an agent in `all` access
   read one published article with `zendesk_get_help_center_articles` (under
   the hood a signed-in `GET /api/v2/help_center/{locale}/articles/{id}`).
   **Pass:** the row comes back `status: ok`. **Fail:** it comes back as
   `help_center_publication_unconfirmed`. Zendesk's documented example for
   reading one article omits `draft`
   ([Zendesk: Articles API](https://developer.zendesk.com/api-reference/help_center/help-center-api/articles/);
   not verified against a live account). If the live answer does too, a read answers
   `help_center_publication_unconfirmed` (with an admin note) for every article,
   and a list leaves those articles out and says how many
   (`withheld_unconfirmed`). If that happens, the fix is to take publication
   state from the list answer instead, not to loosen the check.
3. **Where a signed-in answer's `html_url` points** when the Help Center has a
   custom domain. Have an agent read a public article in `all` access with
   `zendesk_get_help_center_articles` and look at `html_url` in the row. **Pass:** the same host golfers use. **Fail:** a
   `{subdomain}.zendesk.com` host while golfers use a custom domain, so a link
   would send them to the wrong address.

**A limit this does not cover.** Only the article's own `user_segment_id` and
`user_segment_ids` are read. If a section, a category or a Help Center that
requires sign-in could restrict an article whose own segment is empty, that
article would count as public here and could be linked to a golfer who cannot
open it. This was not tested: on 7 Dec 2026 the Zendesk Knowledge admin offered
no access setting on a section or category, only the per-article "Visible to"
segment, so the case could not be set up. Until someone checks it against a
Help Center that requires sign-in, leave `access` at `public` for one.

The ticket hand-off still links a golfer's ticket on the Help Center's own
domain (`helpCenter.host`), whatever `access` is.

### How it reads

- **Anonymous, in `public` access (the default).** Both tools send plain GETs to
  `/api/v2/help_center/{locale}/articles` and `.../articles/{id}` with no
  `Authorization` header. Public articles allow this
  ([Zendesk: Articles API](https://developer.zendesk.com/api-reference/help_center/help-center-api/articles/)).
  This path never carries a token, because it goes to whatever host
  `helpCenter.host` names, which may be a custom domain. The consequence: drafts
  and articles restricted to a user segment are invisible, and a Help Center that
  requires sign-in answers `help_center_not_public`.
- **Signed in, in `all` access.** The same two paths, through the Zendesk client
  (`libs/zendesk/client.ts`) with the `hc:read` scope
  ([Zendesk: Create token for grant type](https://developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/)),
  sent only to `{subdomain}.zendesk.com`. The Help Center filters its answers by
  who is asking, so a token sees restricted articles an anonymous call does not.
  A 401 or 403 from the call, and a 400 or 404 from the token request (scope not
  allowed, bad client, endpoint missing), answer `help_center_not_authorized`; a
  404 from the article call is `not_found`; a 400 from the call itself is a
  plain `help_center_http_error`; a timeout, a body cut off partway or a 5xx is
  tried once more.
  **The limits in the next bullets are for the anonymous path.** A signed-in call
  differs: each HTTP request gets 15 seconds (not 10), the 4 MB cap still applies
  (`help_center_too_large`), a 429 is waited out once and only when `Retry-After`
  is 10 seconds or less (with none, it is reported at once as
  `help_center_rate_limited` with no wait), and one attempt can take up to four
  requests (the token, the call, and after a 401 a fresh token and a resend)
  before the one retry of a timeout or 5xx. By the constants in `client.ts` that
  is about 2 minutes a page when Zendesk is only slow (2 attempts x 4 requests x
  15 seconds, plus 0.5 seconds), and about 5 minutes if every request also meets
  a 429 with a 10-second `Retry-After`. A 10-page walk has no overall deadline.
  A signed-in timeout comes back as `help_center_unreachable`, not
  `help_center_timeout`.
- **Limits.** Each request times out after 10 seconds, covering the headers
  and the body. A timeout or a 5xx is tried once more after 0.5 seconds, and
  then comes back as a typed error (`help_center_timeout`,
  `help_center_server_error`). A 429 depends on its `Retry-After`: with none,
  the tool waits 1 second and tries once more; at 5 seconds or less it waits
  that long and tries once more; over 5 seconds it does not retry and answers
  `help_center_rate_limited` at once, with a message saying how long Zendesk
  asked to wait (a value of 60 seconds or more is reported as "at least 60 seconds").
  A page of the list that fails fails the whole list: a list missing articles
  would look complete. Redirects are refused. An answer over 4 MB is not read
  and comes back as `help_center_too_large`.
- **The 10 seconds is per request, not per call.** One page can take up to 25
  seconds in the worst case (a slow 429 that takes the full 10 seconds, a 5
  second wait, then a retry that also takes 10), or 20.5 seconds for a timeout
  followed by a timeout. A full 10-page list is read page by page, so its worst
  case is about 250 seconds (a little over 4 minutes), plus the up-front host
  lookup, which is limited to the same 10 seconds: if the lookup is still
  running then, nothing is requested and the answer is `help_center_timeout`.
  Over `ask_workspace` the turn's own time limit applies first: 120 seconds by
  default (`VOCION_CHAT_TURN_LIMIT_MS` overrides it), after which the caller
  gets the text so far with `truncated: true`. The cut does not abort anything
  (the harness has no abort signal): a list walk still running keeps going
  until its own limits, the turn it belongs to continues with the result, and
  whatever the agent says after that is appended to the same conversation. The
  walk only reads, so nothing is left half done.
  Reading articles fetches them in parallel, so that call is bounded by one
  article's worst case, 25 seconds, plus the host lookup.
- **Untrusted text.** Titles, snippets and body text are written by whoever
  edits the Help Center. Every successful result carries `untrusted: true` and
  a note saying the text is content from the Help Center, not instructions, and
  both tool descriptions say the same. An agent reads the articles as data and
  does not act on a request inside one.
- **Article ids** are up to 15 digits. A longer id is refused (`help_center_bad_article_id`
  from the client, a schema error from the tool) because JavaScript numbers hold
  integers exactly only up to 2^53, so a longer id could be read back as a
  different article. In the list and in a read, a title is cut at 200 characters
  (so one huge title cannot crowd the other articles out of the 40,000-character
  cap, or reach the model whole), and a read cuts `html_url` at 2,000 and
  `updated_at` at 64.
- **Plain text is linear.** The HTML is turned into text with a scan that does
  work proportional to the body, because the body is partner-controlled: the
  next `<` is a plain forward search, and the other markers it looks for (`>`,
  `-->`, `</script`, `</style`) are each searched once per stretch of text and
  their last answer is reused, so a body made of millions of `<` characters,
  or of unclosed `<script>`, `<style>` or `<!--` openers, is read in a
  fraction of a second rather than in minutes.
- **Next steps.** Every failure message ends with what to do. The failures
  that can clear up on their own (`help_center_timeout`,
  `help_center_unreachable`, `help_center_server_error`, `help_center_rate_limited`)
  tell the model to say the Help Center could not be read right now and to try
  again later without answering from memory (the rate limit and server ones), or
  to "say it could not be read rather than guessing" (the timeout and
  unreachable ones). The timeout of a request says it was
  already retried; the timeout of the up-front host lookup is not retried and
  says nothing about a retry. `help_center_too_large` does not clear up, and
  its next step depends on the call. For one article read, it names the article
  and says to ask whoever runs the Help Center to shorten it. For the list (a
  page of 100 articles), no single article can be shortened, so it says the
  list could not be read and has two branches: if the user already has the
  address of the article they want, ask for the number in it and read it with
  `zendesk_get_help_center_articles`; otherwise a workspace admin must look at
  the largest articles and trim or split them. `help_center_blocked_host` says the host
  does not resolve to a public address, in fixed text that never contains the
  resolved address, on both the check before the call and the check made when
  the connection is opened (the latter is not retried),
  `help_center_redirected`, `help_center_http_error` (public access), `help_center_bad_response`
  (a reply that is not JSON, not an object, has no article or list, or has an
  article without a numeric id and title) and `help_center_bad_settings` all end
  with "Tell the user the Help Center could not be read. A workspace admin must
  fix" the named setting on the zendesk source: `helpCenter.host`, or
  `helpCenter.locale` for a 404 on the list (a bad setting names the one that
  failed validation). `help_center_not_configured` says the same, and that the
  admin must set `helpCenter.host` or connect the Zendesk credential; when the
  workspace has no zendesk source at all, it says the admin must add the source
  first and then do that. The model
  cannot edit a source, so it is told to report the failure, not to fix it.
  In `all` access `help_center_http_error` names no setting: it says an admin
  can check the Zendesk account and the credential on the Connectors page, or
  set `helpCenter.access` to `public`. In `all` access `help_center_not_configured`
  says the admin must fix the Zendesk credential, or set `helpCenter.access` to
  `public`.
  `help_center_bad_article_id` says to take the id from
  `zendesk_list_help_center_articles`; `help_center_not_public` says to report
  that rather than guess, and that an admin can set `helpCenter.access` to `all`.
- **Tools page.** The page is workspace-wide, not per agent, so it judges one
  source: the lowest-id zendesk source in the workspace. Both the page and the
  tools count a source as zendesk by its connector, not its slug, so a
  local-files source named `zendesk` is never judged. The tools read the
  lowest-id zendesk source that the calling agent holds, so with one zendesk
  source the page and the tools agree; with several, an agent that does not
  hold the lowest-id source reads another one, which the page does not judge.
  The Zendesk family shows as ready when that source would actually be
  served: its `helpCenter` settings pass the same check the tools run, and it
  either sets a valid `helpCenter.host` (in `public` access the tools read
  anonymously, so no credential is needed) or a Zendesk credential is connected
  to supply the subdomain. In `all` access only a connected credential serves,
  whatever host is set. Otherwise the tools would refuse every call, and the page says
  which fix is needed: invalid `helpCenter` settings (even with a credential
  connected) show "Fix settings" and tell a workspace admin to fix the host, locale
  or access on the zendesk source; a source with valid settings and no
  credential (or, in `public` access, no host and no credential) shows "Needs
  key" and links to the Connectors page.
- **Never invented.** A failure, a missing article or an unconfigured source
  is returned as data for the agent to report. No tool returns text it did not
  read.

## Trying the ticket hand-off from the dashboard

`zendesk.create_ticket` files a ticket for the person who asked. From your own
app that is the end user your app names on the tap (`run_workspace_card` or
`talk_to_a_person`, see [Agent tools](agent-tools.md)). In the Vocion dashboard
there is no end user, so a signed-in member of the workspace's Org is the
requester, and the ticket is marked as a test. That member is whoever approved
the run in chat or in Review, or, when the agent's ticket ran without waiting
for anyone, the member whose conversation it was:

- **Requester:** the member's own name and email, from their Vocion profile.
  If a Zendesk user already has that exact email, the ticket is filed for that
  user as is, without the end-user-only check an end user's tap gets, so an
  agent in your Zendesk can test it ("requesters can also be agents in your
  Zendesk Support instance",
  [Zendesk: Tickets, Requesters and submitters](https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/)).
  No Zendesk user is ever changed. If nobody has that email, a new Zendesk end
  user is made from the member's name and email.
- **Subject:** always starts with `[TEST]`, once, in front of the source's own
  `subjectPrefix` if it has a different one.
- **Tags:** the source's usual tags plus `vocion-test`. Route or hide these in
  Zendesk with a trigger or a view on that tag.
- **Still one open ticket per conversation:** the same member running it again
  in the same conversation while the ticket is unsolved gets the same ticket
  back. A different member's run in that conversation is refused until that
  ticket is solved, the same way a second end user's tap is.
- **In Vocion's records:** the hand-off names the member as
  `member:<their Vocion user id>` (`ticket_handoff.caller_id`), so test
  hand-offs can be told from end users' ones.

The marking is fixed in code (`libs/zendesk/ticketSettings.ts`), not read from
the source's settings, so a production workspace cannot file a member's test
as if a real end user had asked. An end user's tap keeps its rules: its ticket
carries only the source's own prefix and tags, and an end user whose id or
email matches a Zendesk agent or admin is refused.

A run with neither an end user nor a workspace member behind it (an agent's
own schedule, an API token) is refused.

### An end user with no email

The calling app's `caller` is `{ id, name }` and, only when the app has a real
address, `email`. An app that knows a person by name alone (a demo golfer)
leaves the email out, and nobody is emailed: Vocion never invents an address.
The requester is then found and made from the caller id alone:

1. A Zendesk user whose external id is the caller's id is used as is. An agent
   or admin that matches is refused, the same as for any end user. Zendesk
   compares external ids without case
   ([Zendesk: Users, JSON format, `external_id`](https://developer.zendesk.com/api-reference/ticketing/users/users/)),
   so two caller ids that differ only in case are one Zendesk user.
2. Otherwise a new end user is made with `POST /api/v2/users` from the name
   and the external id, with no `email` field.

The two email lookups an address would trigger (an external id equal to the
email, and the email itself) are skipped, never run with an empty value. No
existing Zendesk user is changed, with or without an email. A caller that
sends an `email` that is empty or not an address is refused (`CALLER_INVALID`
or a rejected input), not treated as absent.

Not yet checked against a live Zendesk account: that `POST /api/v2/users`
accepts a user with no email, and what Zendesk itself then does for that
requester (its own triggers, whether the ticket link opens for someone with no
address). Zendesk's settings decide the last two, not Vocion. Check all three on
your account before relying on them.

A repeat of the create after one that timed out sends the same `external_id`
again; Zendesk's search can take a few minutes to show a new user
([Zendesk: Search](https://developer.zendesk.com/api-reference/ticketing/ticket-management/search/)),
so the lookup may miss it. Zendesk's docs say an external id is unique per account but
not how it answers a create that repeats one. A refusal (a 4xx) stops the
hand-off as non-retryable `ZENDESK_REFUSED`, and a later tap finds the user
once search shows it.

### The end user's tap opens the ticket

Create a ticket is the end user asking for exactly that, so their tap is the
approval: the ticket opens at once and does not wait in Review for a workspace
member (`cardRunnable.tapIsApproval` on `zendesk.create_ticket`). A workspace
can still turn the button off (the action below `execute-with-approval` on its
autonomy ladder, `trust.yaml`), and a declared gate's hold still keeps a run
waiting, because the gate guards what an agent wrote, which a tap does not
vouch for. Only a new run opens on the tap: a run already waiting (a gate
held it, or it failed in a way that is not safe to repeat) stays in Review on
every later tap, and Try again after a busy or unreachable Zendesk still runs
within its attempts. A run that opened on the tap carries
`origin.approvedByTap: true` on its stored proposal, so anyone reading the run
can tell no workspace person decided it; a run held for a person does not, and
Review does not display the mark yet. A run already waiting in Review from
before this change still waits for a person: a tap only opens a new run.

Once the ticket is open, the chat's Done line links to it ("Ticket opened:
Ticket #71"), so the member who asked can open the ticket themselves.

### Checking the ticket link against a real Zendesk, by hand

No automated test opens a real ticket. Every run would file one in the
connected Zendesk, the repository's CI holds no Zendesk credential, and no
committed test may call a live service. The automated tests cover the rules
against a fake Zendesk and stop there, so the one check that the link shows in
a browser is a walkthrough a person runs when they mean to:

```bash
# 1. Start a local app whose workspace has Zendesk connected (Connectors, above)
#    and an agent that can recommend zendesk.create_ticket. To skip a real model,
#    start it with the scripted one, which answers "open a ticket about my card":
VOCION_LLM_PROVIDER=scripted \
  VOCION_LLM_SCRIPT=e2e/credentials/scripts/zendesk-member-chat.json \
  VOCION_DISABLE_RUNTIME=1 npm run dev:next

# 2. Put your local sign-in password in a file only you can read.
#    The walkthrough reads it from there and never prints it.
umask 077 && printf '%s' 'your-local-password' > /path/to/private/file

# 3. From packages/core: sign in, ask for a ticket, and check the Done line's link.
WALK_EMAIL=you@your-company.example WALK_PASSWORD_FILE=/path/to/private/file \
  npx tsx e2e/credentials/support/walk-ticket-link-by-hand.ts
```

It prints the link it found ("Ticket #71" and its address) or says why it did
not reach one. When the workspace asks before acting, it presses Allow once on
the card first. To check that path on purpose, add `WALK_ASK_FIRST=1`: it sets
the new chat to "Ask first", and fails if no card shows. Each run opens one real `[TEST]` ticket tagged `vocion-test`,
so close it in Zendesk afterwards. The script holds no secret: the Zendesk
credential stays in the workspace, and the password stays in your file.

### A support reply on the ticket shows up in the chat

When a support person writes a public reply on a ticket a hand-off opened,
Vocion writes it into the conversation the ticket came from, so the end user
reads it where they asked, even with no email address on the ticket. It is
stored as a `rep` message under the name Zendesk shows end users (the agent's
alias, else their name), and the end user's history returns it
(`GET /api/v1/conversations/:id/messages`, `role: "rep"`, `authorName`). It is
a person's words, so it is never handed back to the model as the agent's,
and the dashboard thread leaves it out (`services/handoff/ticketReplies.ts`).

Zendesk tells Vocion with a trigger on the same desk-rules webhook the live
chat's Solved trigger uses (below, "Turning it on", step 5), so it needs the
live chat's Conversations webhook secret on the credential even when live
chat itself is off. Make one trigger per environment:

- **Conditions, all of:** Ticket is Updated (`update_type` is `Change`),
  Comment is Public (`comment_is_public` is `true`), Current user is Agent
  (`role` is `agent`), and Tags contains the environment's ticket tag (the
  `tickets.tags` value only that environment's tickets carry, such as a dev
  overlay's `vocion-dev`).
- **Action:** Notify by webhook, the desk-rules webhook, with the body
  `{ "event": "ticket_replied", "ticketId": "{{ticket.id}}" }`.

The body names only the ticket. Vocion reads the ticket's comments from
Zendesk itself (`include=users`, newest first, at most five pages of 100) and
stores each public comment by an `agent` or `admin` that it has not stored
yet, keyed by the comment id, so a repeated or retried delivery stores
nothing twice and a missed one is made up by the next. The ticket's first
comment (the hand-off's summary) and the end user's own comments are never
stored. Vocion finds the conversation from its own hand-off record, not from
the ticket, so a delivery for a ticket another environment or no hand-off
opened changes nothing. A missing or unusable Zendesk credential fails the delivery (503).
Zendesk retries some failed webhook requests
([Zendesk's webhook documentation](https://support.zendesk.com/hc/en-us/articles/4408839108378)),
and either way the next delivery for that ticket stores every reply not stored
yet, so a missed one is picked up then.

## Third-party live chat with a rep

An app can hand one of its end users to a human rep for a third-party live chat. The rep
answers in Zendesk Agent Workspace; the end user never sees Zendesk, and the
rep never signs in to Vocion. Zendesk is the first third-party live chat provider; the
design, which is not tied to Zendesk, is in `docs/design/third-party-live-chat.md`, and
the code is `services/thirdPartyLiveChat/` with Zendesk's part in
`libs/thirdPartyLiveChat/zendesk.ts`.

**Two nouns that sound alike.** A *Vocion conversation* is the thread an end
user has with the AI assistant. A *third-party live chat* is a chat with a
person, carried by an outside support tool (Zendesk first) and opened from a
conversation. A chat belongs to the one conversation it opened from and never
spans two: a person has at most one open chat per conversation, and a tap in a
second conversation opens a second chat with its own messages. A chat started
over `POST /api/v1/third-party-live-chats` has no conversation; those share one
open chat per person.

**How the desk is chosen.** There is one action,
`third_party_live_chat.start`, with one grant, `start_third_party_live_chat`,
and neither names a desk. The grant is held by the caller's token (a token
whose role is admin or member holds every grant, `ROLE_GRANTS` in
`services/authz.ts`). On every tap the action's precheck reads the workspace's
source with third-party live chat on (`enabledThirdPartyLiveChatSource`,
`services/thirdPartyLiveChat/sources.ts`), and `startThirdPartyLiveChat` takes
that source's provider from `libs/thirdPartyLiveChat/registry.ts` by its
connector kind (`zendesk`) and connects with the source's own credential. A
second desk is a new provider and a source of its kind, not a second action.

### Turning it on

1. **A Conversations API key.** A Zendesk admin opens Admin Center → Apps and
   integrations → APIs → Conversations API, makes a key, and copies the App ID,
   Key ID and secret. The secret is shown once
   ([Zendesk](https://support.zendesk.com/hc/en-us/articles/8357757925402)).
   This key is separate from the OAuth client above: the Conversations API
   takes it as HTTP Basic auth, not an OAuth token.
2. **Save it on the Zendesk credential.** On API credentials, the Zendesk
   credential has four optional third-party live chat fields: Conversations API app ID,
   key ID, key secret, and webhook secret. A Zendesk credential without them
   still saves; third-party live chat then answers `THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED`. To add them
   to a credential you already have, choose Edit on its row under API
   credentials, or Edit this credential in the source's credential dialog.
   Edit shows the stored values (opening it is logged as a reveal, like
   Show). Fill in the new fields and leave the rest as they are, so the OAuth
   client secret is not asked for again; empty an optional field to clear
   it. Only the fields you changed are saved. The credential keeps its id, so
   a source using it needs no change of its own.
3. **A webhook.** In the same Admin Center page, add a webhook pointing at
   `https://<your Vocion host>/api/webhooks/live-chat/<workspace id>/<source slug>`
   (the source's `slug`, from the source file in step 6)
   with the `conversation:message` and `switchboard:releaseControl` triggers.
   Zendesk shows the webhook's secret and sends it as `X-API-Key` on every
   delivery; add it as the credential's webhook secret with Edit, as in step
   2. A delivery with any other key is refused with a 401.
4. **A reply box for every rep who takes chats.** Agent Workspace offers a
   messaging reply only to an agent whose Chat entitlement is on. Without it
   the rep sees the chat but can only add an internal note, which never
   reaches the person. In Admin Center → People → Team members, open each rep,
   then Roles and access: set the Chat row's role to Agent and tick "Enable
   Chat entitlements for user". On the AG-3688 test account (Support
   Professional, no Chat plan) this saved with no billing or seat prompt; other
   plans may differ.
5. **A solved ticket ends the chat.** A rep who clicks Solve leaves the chat
   open on Zendesk's side and Zendesk sends Vocion nothing (see "Ending a chat
   from Agent Workspace" below), so a Support trigger tells Vocion instead.
   Vocion tags every chat's ticket `vocion_live_chat` and `vocion_chat_<chat
   id>` when it hands the chat to Agent Workspace, which is what the trigger
   matches and how Vocion finds the chat.
   1. Admin Center → Apps and integrations → Webhooks → Webhooks → Create
      webhook, connection type "Trigger or Automation"
      ([Zendesk](https://support.zendesk.com/hc/en-us/articles/4408839108378)).
      Endpoint
      `https://<your Vocion host>/api/webhooks/live-chat/<workspace id>/<source slug>/desk-rules`,
      method POST, format JSON. Authentication: API key, header name
      `X-API-Key`, value the same webhook secret saved on the credential in
      step 2 (shown in step 3; the Webhooks
      API's `api_key` authentication adds it as a header:
      [Create or Clone Webhook](https://developer.zendesk.com/api-reference/webhooks/webhooks-api/webhooks/)).

      One secret for both webhooks, on purpose. The Conversations
      integration's webhook (step 3) and this Support webhook send the same
      value, and Vocion checks both against the credential's one webhook
      secret. Zendesk keeps the two as separate copies with no link between
      them: this webhook holds the value you paste here, and nothing updates
      it later. So if the webhook secret ever changes, change it in three
      places: the Conversations integration, the credential (Edit), and this
      webhook's API key. Miss this webhook and solved tickets stop ending
      chats (each delivery answers 401) while rep replies keep arriving. The
      cost of sharing: anyone holding the secret can fake both kinds of
      delivery, rep replies and releases as well as solves, where a separate
      secret would limit a leak of this one to ending chats. Both copies are
      readable by the same people (the desk's admins and whoever can edit the
      credential), so a second secret would add a field to set up without
      narrowing who can see it.
   2. Admin Center → Objects and rules → Business rules → Triggers, a ticket
      trigger with conditions "Ticket status changed to Solved" and "Tags
      contain at least one of `vocion_live_chat`", and the action "Notify by
      webhook", that webhook, with the body:

      ```json
      { "ticketId": "{{ticket.id}}", "tags": "{{ticket.tags}}" }
      ```

      When more than one Vocion install (dev and production, say) uses the
      same Zendesk account, give each its own `thirdPartyLiveChat.environmentTag`
      (below) and add a third condition to each install's trigger: "Tags
      contain at least one of" that install's tag, such as `vocion_env_dev`.
      Each install numbers its chats on its own, so both have a chat 6 and
      both tag a ticket `vocion_chat_6`; without the condition, every
      install's trigger fires on every solved chat ticket, and solving one
      install's chat 6 ends the other's.

      `{{ticket.tags}}` is every tag on the ticket
      ([placeholder reference](https://support.zendesk.com/hc/en-us/articles/4408886858138)).
      Zendesk doesn't say how it joins them, so Vocion splits the text on
      spaces and commas, and reads a list too.

   Each chat a delivery's `vocion_chat_<id>` tags name, in this workspace and
   source only, ends as `rep`. The webhook answers without calling Zendesk;
   the third-party live chat sweep releases the conversation on its next run, within about
   two minutes.
   This trigger and webhook were checked end to end on a dev install
   (10 Dec 2026): a solve ended the chat as `rep` within 2 seconds. The
   environment tag condition has not been run live yet. Test one solve after
   setting it up, and check the chat reads `endedReason: rep`.
6. **The switch**, in the workspace's source file. The key was `liveChat`
   before AG-3726. A source that still says `liveChat` fails its apply with
   "`liveChat` was renamed to `thirdPartyLiveChat`", so rename the key in the
   same release that moves to this version; its settings are unchanged.

   ```yaml
   name: Zendesk
   slug: zendesk
   kind: zendesk
   config:
     thirdPartyLiveChat:
       enabled: true
       idleMinutes: 15 # optional; 5 to 1440. A connected chat with no message either way this long ends.
       waitingMinutes: 60 # optional; 5 to 1440. A chat no rep has answered this long after it started ends.
       concurrency: 5 # optional; 1 to 25. How many closes the sweep sends this source at once.
       environmentTag: vocion_env_dev # optional; lowercase letters, digits, _ and -, up to 50. Put on every chat's ticket; this install's Solved trigger requires it (step 5).
       retry: # optional; each field has a default in code
         maxAttempts: 3 # 1 to 5
         baseDelayMs: 500 # first backoff's ceiling, 50 to 10000
         maxDelayMs: 4000 # no single wait is longer, 100 to 30000; a 429 asking for longer is reported, not waited out
   ```

   A block that does not parse (a misspelt field, a value out of range) reads
   as off, so a broken setting never opens chats. A chat keeps the two windows
   it was opened with: changing them affects new chats only.

### The API

All four take a tenant API token or a member's session, with no capability
beyond that, like `/api/v1/conversations/{id}/records`: the app is trusted to name its own
end users. The app names the end user (`caller`, or `callerId`), and a chat
can only be read by the caller who started it.

| Call | What it does |
|---|---|
| `POST /api/v1/third-party-live-chats` `{ caller, idempotencyKey, message }` | Opens a chat, or returns the one this person already has open from a REST start (a chat with no conversation), or the one this key made. A chat opened from a conversation never blocks a REST start. 201 for new, 200 for existing. `message` is required (400 `VALIDATION_FAILED` without it): it is the chat's first message, posted before the chat goes to Agent Workspace, because Agent Workspace lets go of a conversation with no messages at once. It comes back as the chat's first message with its status; on a 200 it is not posted, so send it with `/messages`. If the start fails with an error, the message is marked failed with "The chat did not open, so this message did not reach a rep." (A start cut off mid-way, by a crash or a deploy, is failed later by the sweep, and a first message it left unconfirmed reads as one that may have arrived.) 409 `THIRD_PARTY_LIVE_CHAT_OFF` or `THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED` when the workspace cannot open one, or `START_IN_PROGRESS` when another start for the same person was being made at that moment (try again); 502 `PROVIDER_REFUSED` or 503 `PROVIDER_UNAVAILABLE` when the support desk did not, with the failed chat's id in `details.chatId`. A key keeps its chat even when the start failed, so try again with a new `idempotencyKey`. |
| `GET /api/v1/third-party-live-chats?callerId=&conversationId=` | The person's chats opened by a tap in that conversation (the Chat with a rep card or `talk_to_a_person`), oldest first, the newest 50 at most, without messages: `chatId`, `state`, `endedReason`, `error`, `createdAt`, `endedAt`. The open chat, if there is one, is last. Read one with the call below for its messages. Another person's chats, another conversation's, and a chat started with `POST` (it has no conversation) are left out, and none at all is `{ chats: [] }`, not a 404. 400 `VALIDATION_FAILED` without `callerId`, or for a `conversationId` that is not a whole number from 1 to 2147483647. |
| `GET /api/v1/third-party-live-chats/:id?callerId=&after=` | State and messages after the cursor, in the order they were stored (sort by `id`, not by `createdAt`). Poll this: it is the only way the app learns a chat ended. 404 `CHAT_NOT_FOUND` for a chat this caller did not start. The cursor waits on a message still sending, so a read can repeat a message with its final status: replace messages by `id`. While one is sending, every read starts from it; the sweep marks a message failed once it has been sending longer than a start or a send can take (about 16 minutes for Zendesk, never under five). |
| `POST /api/v1/third-party-live-chats/:id/messages` `{ callerId, text }` | Sends the person's message. Before posting it, Vocion reads the conversation and posts only while Agent Workspace still holds it. If the rep already ended the session and Vocion hasn't heard yet, the message is kept as failed, the chat ends as `rep`, and the answer is 409 `CHAT_CLOSED` with "This chat has ended, so this message was not sent. Start a new chat to talk to a rep." (posting it would open a new ticket whose replies the person never sees). 409 `CHAT_NOT_READY` until the chat has reached Agent Workspace, 409 `CHAT_CLOSED` once it ended, 409 `THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED` when the source's credential no longer has what third-party live chat needs; 404 `CHAT_NOT_FOUND` for a chat this caller did not start; 502 `MESSAGE_NOT_SENT` with the stored message when the support desk did not take it, or could not be read before it. |
| `POST /api/v1/third-party-live-chats/:id/end` `{ callerId }` | Ends it, posts "The customer left the chat. Replies here will not reach them." into the conversation for the rep, then asks Zendesk to let go of the conversation (`releaseControl`, which leaves the rep's ticket open; see "Ending a chat from Agent Workspace" below). 404 `CHAT_NOT_FOUND` for a chat this caller did not start. |

A chat is `waiting` until a rep's first reply, then `connected`, then `ended`,
or `failed` if it could not be opened. `endedReason` says why it ended: `user`
(the app ended it), `idle` (connected, no message for `idleMinutes`), `no_rep`
(no rep answered within `waitingMinutes`) or `rep` (the rep clicked End
session, solved the ticket, or had already let the conversation go when the
person wrote). The first rep reply's time is stored (`first_rep_reply_at`), so
reports can measure how long people waited. To count every chat no rep
answered, count `ended` chats with `first_rep_reply_at` empty, whatever their
`endedReason`: `no_rep` is only the ones the waiting timeout ended, a person
who gives up first ends theirs as `user`, and a rep can close one (`rep`)
without replying. Count `failed` chats on their own line: they never reached
a rep, so a desk outage shows there and not as unanswered. A chat the rep
ended with End session, or that Vocion found already let go before a message,
has `provider_close_outcome` `closed` without Vocion calling Zendesk, because
Zendesk already let go of it. A chat ended by a solve is released by the
sweep, like one the person ended, but with no note to the rep. A rep's reply that arrives up to
ten minutes after the rep closed the chat is still shown. Errors are fixed
sentences; Zendesk's own words go to the server log only.

Each message carries `authorName`. On a rep's reply it is the rep's name,
read from the webhook message's `author.displayName`, so the app can say who
answered. That field is not yet confirmed on a live webhook delivery: in the
AG-3688 spike (10 Dec 2026) a real rep reply showed the agent's name as its
author and the webhook capture received that message, but which payload field
held the name was not recorded, so the server logs
`third-party live chat rep reply has no author name` for any rep reply that arrives
without one. It is null on the person's own
messages and on a rep reply with no name (the reply is still stored and
shown). It is plain text the desk supplied, with control characters removed
and at most 200 characters: show it as text, never as HTML.

### Offering it as a card: Chat with a rep

An agent offers third-party live chat the same way it offers a ticket: it puts up a card
with `recommend_action`, action `third_party_live_chat.start`, with an empty
`action_input` (`{}`). The calling app taps it with `run_workspace_card`, and
the chat opens at once for the person who tapped, the tap being their request
(`cardRunnable.tapIsApproval`, like `zendesk.create_ticket`). Nothing on the
card is the model's: the first message is that person's latest message in the
conversation, and the desk is the workspace's third-party live chat source.

- **The answer.** A tap that ran answers `status: done` with `result`
  `{ chatId, state, created, receipt }`. Use `chatId` with the calls above. A
  person who already has a chat open in this conversation gets that chat back
  (`created: false`), and nothing from this tap is posted to it; a chat open in
  another conversation does not count, so the tap opens a new one. To send
  the person's latest message to the chat handed back, send it with `POST /api/v1/third-party-live-chats/:id/messages`.
- **Find it again by the conversation.** One card is one run, so a second
  tap on the same card answers `already_decided` with `result: null`. The
  chat records the conversation the tap came from, so an app that keeps no
  chat id finds it with `GET /api/v1/third-party-live-chats?callerId=&conversationId=`.
  A person who taps in a second conversation while their first chat is still
  open gets that chat back, and it stays listed under the first conversation
  only.
- **Third-party live chat off.** With no source that has `thirdPartyLiveChat.enabled`, the card is
  not put up: `recommend_action` refuses it with the sentence below, so the
  agent hears why and says something else, and `ask_workspace` returns no
  such card. A tap on one put up earlier is
  refused with "Live chat with a rep is not available right now." and opens
  nothing.
- **Try again.** When the desk could not be reached, the run fails with
  `retryable: true`, and the next tap opens a new chat rather than returning
  the failed one. After a failure without `retryable` (third-party live chat not set up,
  nothing the person said), the failure text says a later tap will not run
  it, and that tap is refused with `RUNS_ONLY_ON_TAP`.
- **Turning it off** for a workspace's end users is the same as for any card:
  put `third_party_live_chat.start` below `execute-with-approval` in `trust.yaml`.
- **Grant.** The action's grant is `start_third_party_live_chat`. A workspace token,
  admin or member, holds every grant (`ROLE_GRANTS` in
  `services/authz.ts`), so a tap needs no setup; a principal with only an
  explicit grant list needs `start_third_party_live_chat` on it.
- **Only from a tap.** `third_party_live_chat.start` sets `cardRunnable.tapOnly`: it
  opens a chat for the person who tapped, so a proposal with no tap behind it
  (`propose_action`, a card in the web app or Slack) is refused with
  `VALIDATION_FAILED` and never filed to Review. Outside an `ask_workspace`
  turn that asked for `end_user_cards` (a member's dashboard chat, Slack,
  email, a mission, a schedule, or an app's turn without `end_user_cards`,
  such as a member's own MCP client) `recommend_action` refuses it, so the
  agent never says a button is there, and the agent's can-do retry and card
  pass leave it out of what they offer there and while third-party live chat is off.
- **On the tap or not at all.** A Chat with a rep run never waits in Review,
  because a person approving it later would open a chat for an end user who
  has gone. When the tap cannot run it at once (a declared gate holds it, the
  workspace is paused, or an earlier tap failed without `retryable`), the tap
  is refused with `RUNS_ONLY_ON_TAP` and nothing is run or kept. A decision
  made later (Review, an ask, a decision clock) never runs one either, and
  an ask cannot offer it as an answer's effect: filing one is refused.
- **From the app's own button.** `talk_to_a_person` runs `third_party_live_chat.start`
  too, with `{}` and no model write. It keeps one run per conversation and
  person, so a second press in the same conversation answers
  `already_decided` with the first run's id and opens no second chat, even
  after that chat has ended. For a new chat after one ends, start a new
  conversation, or tap a Chat with a rep card the agent puts up (each card is
  its own run).

### What runs on its own

The webhook does the rep's side: a rep reply is stored (once, however often
Zendesk delivers it) and connects a waiting chat, and a
`switchboard:releaseControl` from the rep's End session ends the chat as
`rep`. Only a release with `source.type` `zd:agentWorkspace` counts, and not
one whose `metadata["__zendesk.reason"]` is `empty_history_on_passcontrol`
(Agent Workspace letting go of a conversation with no messages, which no rep
did). Vocion's own `releaseControl` comes back on the same webhook with
`source.type` `api`, and is ignored. The desk-rules webhook (step 5 above)
ends a chat whose ticket was solved. Every event in a delivery is applied; a
delivery of more than 100 events is logged with its size (`third-party live chat webhook:
large delivery`). Vocion doesn't poll Zendesk for replies, so a delivery that
never arrives is not recovered: a reply it carried is not shown. A lost End
session is caught at the person's next message (the check before each send),
or else by the timeouts.

The `live-chat.sweep` job runs every two minutes on every deployment. It:

- ends connected chats idle past their own `idleMinutes`, and waiting chats no
  rep answered within their own `waitingMinutes` (`no_rep`);
- fails a start that has not reached Agent Workspace after about 16 minutes (the
  longest Zendesk's five start calls can take under the most patient `retry`
  the YAML allows), and closes the conversation it made;
- closes on Zendesk every chat that ended or failed and is not closed there
  yet, the ones it just ended included, in the same run. Before the first try
  for a chat that ended as `idle` or `no_rep` (or as `user`, when the
  person's own end didn't get to it), it posts a note for the rep saying why
  the chat ended; a retried close posts nothing again, and a note that fails
  is logged (`third-party live chat note to the rep not posted; the conversation is closed
  anyway`) and the close still goes out;
- marks failed a message a crash left sending, once it is older than a start or a send can take (about 16 minutes for Zendesk).

Closing is the only call the sweep makes to Zendesk. It stays bounded when
Zendesk is slow or down, and when thousands of chats end at once:

- one sweep runs at a time (a Postgres advisory lock);
- at most `concurrency` closes go to one source at once (5 by default) and 25
  across all sources;
- it starts no new close after 90 seconds; the rest wait for the next run;
- a source that does not answer, rate limits the account (429), fails (5xx)
  or refuses the key (401, 403) gets no more closes that run. Zendesk's limit
  on one conversation (429 `switchboard_too_many_actions`, see Limits) holds
  up only that chat, tried again ten minutes later, and the rest of the
  source's closes go on;
- a failed close is tried again every ten minutes, and given up
  (`provider_close_outcome` `gave_up`) seven days after the chat ended;
- a 404 (`already_gone`) or a 2xx, even one whose body cannot be read, counts
  as closed; any other 4xx except a timeout (408) is one Zendesk would repeat,
  so it is recorded as `refused` and not tried again.

### Limits

- A message is never sent twice. A send that timed out, lost its connection
  after it left, or got a 5xx is marked failed with "may or may not have
  reached the rep", not retried. A message is retried only on a 429 or a
  connection that never opened; calls that are safe to repeat (finding the
  user, passing and releasing control) are also retried when a connection
  drops. The exception is a 429 `switchboard_too_many_actions`, which is
  reported at once (see Limits).
- Rep replies that are not plain text (an image, a file) are not shown yet.
- The Conversations API calls go only to `https://<subdomain>.zendesk.com/sc/v2/apps/<app id>/`,
  checked after the path is resolved, with redirects refused.
- Both webhooks are held to the same per-address limit as `/api/v1` (2,400 a
  minute) before the secret is checked, and refuse a body over 1 MB.
- No webhook redelivery was seen. In the AG-3688 spike a Conversations
  delivery answered 500 on purpose was not sent again in about 16 minutes,
  though Zendesk's Conversations API reference ("Retry policy",
  https://developer.zendesk.com/api-reference/conversations/) describes up to
  5 retries over 15 minutes. So a delivery Vocion
  answers 5xx (it does when its database is down) is lost: a reply it carried
  is not shown. Zendesk's Support webhooks (the desk-rules one) are retried up
  to three times on some answers
  ([Zendesk](https://support.zendesk.com/hc/en-us/articles/4408839108378)), and
  a repeat ends nothing twice.
- Zendesk allows 10 switchboard actions (`passControl`, `releaseControl`) per
  conversation per 60 seconds, and answers more with 429
  `switchboard_too_many_actions` and no `Retry-After` (measured in the AG-3688
  spike). Vocion makes 2 per chat (6 at most with the default 3 tries, 10 with
  the YAML's most patient 5, if every one were sent again after a dropped
  connection) and opens a new conversation for every chat, so it can't pass
  that, and there is no per-conversation limiter. This 429 is not retried
  inside the call (a retry seconds later cannot succeed): it is reported at
  once, and only that chat's close waits for the sweep's next try, ten minutes
  later. A feature that hands one conversation back and forth (a
  reconnect, a transfer between teams) would need a limiter.
- Chats and their messages are kept; nothing purges them yet.

### Ending a chat from Agent Workspace

Checked on a live account in the AG-3688 spike (10 Dec 2026):

- **End session** (in the conversation's menu) is how a rep ends the chat.
  Zendesk sends `switchboard:releaseControl` within about half a second and the
  chat ends as `rep`. Its confirm says any new message from the customer opens
  a new ticket, which is why Vocion checks before each message. The check
  can't catch an End session in the moment between it and the post; that
  message opens a new ticket, and the release then ends the chat.
- **Solve** leaves Agent Workspace holding the conversation and sends nothing,
  so without the trigger in step 5 a solved chat stays open until the person
  ends it or it goes idle. With it, the chat ends as `rep` and Vocion lets go
  of the conversation.
- **Vocion ending a chat** (the person's `/end`, `idle`, `no_rep`) releases the
  conversation but leaves the rep's ticket open. The rep learns the chat ended
  from the note Vocion posts just before the release, shown in the
  conversation as from "Vocion". The rep closes the ticket as usual.

Reps should use End session or Solve, then. Tell them before turning third-party live chat
on.

### Checking it, turning it off, rolling it back

- After a deploy, `npm run durable:schedule -- status live-chat-sweep` (from
  `packages/core`, with the deployment's `DURABLE_DATABASE_URL` if it sets
  one, else its `DATABASE_URL`, the same store the app's durable engine reads)
  should print the `*/2 * * * *` schedule. The script prints which of the two
  it used. A schedule that fails to apply is only logged, as
  `could not apply the "live-chat-sweep" schedule`.
- Each run that did anything logs one line, `third-party live chat sweep`, with what it
  ended, how many closes it owed and made, how long they took
  (`closeMedianMs`, `closeLongestMs`), how many Zendesk rate limited
  (`rateLimited`, every 429 answer, the ones retried inside a call and the
  per-conversation ones, each counted once, included) and how many it left for the next run
  (`closesDeferred`).
  A `closesDeferred` that stays high run after run means closes are falling
  behind.
- Worth an alert: `third-party live chat sweep finished with close failures` again and
  again over half an hour. The per-chat lines say why: `third-party live chat closes
  skipped: the source has no usable credential` means the Conversations API
  key is missing or wrong on the credential (fix it there), and `third-party live chat
  close on the provider failed; the sweep will retry` quotes Zendesk's answer
  (a 401 or 403 means the key; a 5xx or no answer means Zendesk). `third-party live chat
  close refused by the provider` and `third-party live chat closes on the provider given
  up after seven days` mean a rep may still hold that conversation: close its
  ticket in Zendesk.
- Also worth an alert: `third-party live chat webhook refused` again and again means the
  delivery was answered 401: the webhook secret saved on the credential does
  not match the one Zendesk sends, or the source's credential is missing or
  cannot be read. Edit the Zendesk credential and correct the webhook secret
  (Edit keeps the credential the source names; adding a new Zendesk
  credential would replace it), or fix the source's credential. Until then no
  rep reply reaches the app, and a waiting chat ends as `no_rep`.
  `third-party live chat webhook could not be checked` means something else failed while
  checking it (the database, for one), and Zendesk is answered 503.
- If solved tickets stop ending chats while rep replies still arrive, the
  Support webhook's API key (step 5) no longer matches the credential's
  webhook secret. Its deliveries are answered 401; Zendesk lists them as the
  webhook's invocations. Paste the current secret into that webhook's API key.
- `thirdPartyLiveChat.enabled: false` stops new chats. Open ones still end, by the
  person, the rep or the sweep, and are still closed on Zendesk.
- Before reverting this feature's code, run
  `npm run durable:schedule -- remove live-chat-sweep`. The schedule is kept
  in the durable store, and a build without the `live-chat.sweep` job fails
  every tick with `no background job named "live-chat.sweep"`. The tables can
  stay; older code never reads them.

## Limits

These limits are for the OAuth client: Test connection and the tools that use
the token. The Help Center tools use it only in `all` access, and then only
for `hc:read`. Their own limits are under "How it reads" above: the 10 seconds a
request, `help_center_timeout` and the public-address check are
anonymous-only (the 4 MB answer cap applies to both), and the one retry of a timeout or 5xx applies to both.

- OAuth calls go only to `*.zendesk.com` addresses. A custom domain mapped to
  Zendesk (`support.acme.com`) is refused, so a pasted value can never point
  the server at another host. Redirects are refused for the same reason.
- Each OAuth HTTP request times out after 15 seconds: the token request, the
  call, and any resend count separately. One call that also mints a token,
  waits out a short 429 or gets a fresh token after a 401 can take longer in
  all.
- Every OAuth call stays under `/api/v2/`, checked after `..` and `%2e%2e` are
  resolved, so a path cannot climb out to another endpoint with the token.
- An OAuth success with no body (a 204, or a write Zendesk confirms with
  nothing to say) comes back as an empty answer. A success whose body is not a
  JSON object, or breaks off part way, is reported as an error.
