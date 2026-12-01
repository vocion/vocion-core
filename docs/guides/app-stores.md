# App stores: App Store Connect and Google Play

A workspace connects each of its apps on each store as a source: an iOS app
through App Store Connect, an Android app through Google Play. A sync files
every review as a document, so an agent can search them and filter them by
rating, reply, storefront, language and app version.

| | App Store Connect | Google Play |
|---|---|---|
| Connector kind | `app-store-connect` | `google-play` |
| Credential platform | `app-store-connect`: a team API key (plus a vendor number for sales) | `google-play`: a service account (plus a reports bucket for installs, ratings and earnings) |
| One source is | the team's apps it names, by bundle ID (an app and its dev build, say) | the account's apps it names, by package name |
| A sync files | every review, with its developer reply | the reviews Play returns: those written or changed in the last week |
| Deleted reviews | dropped by the weekly full pass | kept as last read (see below) |

One credential per store covers every app of the account, so a workspace with
three apps has one credential and three sources per store.

## Connecting App Store Connect

1. **Make a team API key.** In App Store Connect
   (<https://appstoreconnect.apple.com/access/integrations/api>, signed in as
   the Account Holder or an Admin), pick the team that publishes the app
   (your name, top right, lists the teams an Apple account is on), open Users
   and Access → Integrations → App Store Connect API → Team Keys, and
   generate a key with the blue + next to Active
   ([Apple: Creating API keys](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)).
   - **Access:** Admin reads and writes everything the app store tools will
     use. A narrower key works for what its role allows: Customer Support
     for reviews, App Manager for releases and TestFlight, Finance or Sales
     and Reports for reports.
   - Copy the **Issuer ID** (above the list of keys) and the **Key ID** (in
     the key's row), and download the `.p8` file. Apple lets you download it
     once.
2. **Credential** (`app-store-connect` platform): the issuer ID and key ID,
   shown in full, and the whole `.p8` file, including its BEGIN and END
   lines, stored encrypted and never shown again (the box keeps line breaks,
   and a key pasted onto one line has them put back). Optionally the **vendor
   number** (Reports in the top bar opens Payments and Financial Reports; the
   Vendor # is top left, under the team name), which downloads and
   proceeds are read by; without it, `app_sales` reads ratings only.
3. **Add an App Store Connect source** with the apps' **bundle IDs**
   (`com.example.app, com.example.app.dev`), on App Store Connect → the app →
   App Information. Once the key is saved, the form lists the apps it sees
   to tick instead (on Change settings, or a second connection).
4. **Test connection.** It checks that Apple accepts the key, lists the apps
   the key sees, finds each bundle ID among them, and reads a review of each.
   Read-only.

Each request is signed with a new 15-minute token (Apple refuses one that
lives longer than 20 minutes). Nothing is cached, so a replaced key is used
on the next call.

## Connecting Google Play

1. **Make a service account.** In the app's own Google Cloud project (for a
   Firebase app, its Firebase project): IAM & Admin → Service accounts →
   Create service account, then Create and close. It needs no Cloud role.
   Then Keys → Add key → Create new key → JSON.
2. **Enable two APIs** in that project: the Google Play Android Developer API
   (reviews, releases, listings) and the Google Play Developer Reporting API
   (the apps it sees, vitals)
   ([Google: Getting started](https://developers.google.com/android-publisher/getting_started)).
3. **Invite the service account** in the Play Console developer account that
   publishes the app: Users and permissions → Invite new users, its email,
   then Account permissions → Give access: View app information and download
   bulk reports, View financial data, Release to production, Release apps to
   testing tracks, and Reply to reviews. Account permissions rather than
   per-app ones, because the reports bucket is the account's.
4. **Credential** (`google-play` platform): the `client_email` and
   `private_key` values from the JSON key (the whole file pasted into Private
   key works too). The key is stored encrypted and never shown again.
   Optionally the **reports bucket**: Play Console → Download reports →
   Statistics → Copy Cloud Storage URI, pasted as copied
   (`gs://pubsite_prod_…/stats/installs/`; only the bucket is kept), where
   installs, ratings and earnings are read. Google can take up to a day to
   open the bucket to a newly invited service account; until then Test
   connection says so on the reports check.
5. **Add a Google Play source** with the apps' **package names**
   (`com.example.app, com.example.app.dev`), shown under each app's name in
   Play Console; ticked from a list once the service account is saved.
6. **Test connection.** It gets a token for the service account, lists the
   apps it sees through the Reporting API, and reads the app's reviews
   through the Android Publisher API. Each check names the API it used, so a
   disabled API is named in Google's own words.

A service account does not depend on any person's access, so the connection
keeps working when someone leaves. Tokens last an hour and are kept in the
server's memory per service account, key and scope set.

### Play only returns the last week of reviews

Play's API returns the reviews written or changed in the last seven days, and
nothing older. So:

- **Schedule the source more often than weekly** (`schedule: '0 */6 * * *'`
  in the source file is a good default). A review that is written and left
  alone for more than a week before the next sync is never read.
- **A sync never deletes a Google Play review.** The connector is marked
  `windowedListing`: even a full run sees only a week, so a review missing
  from it is not gone. A review older than a week stays in Vocion as it was
  last read. A reply written in Play Console to an older review is not seen.

## What a review document holds

The text is the store, the app, the rating, the title and body, the
reviewer's public name, the storefront or language, the app version and
device where the store gives them, the date, and the developer reply (or "No
developer reply yet."). The title is the stars and the review's title, like
`★☆☆☆☆ Upload stalls`. The link is the app's public store page: neither
store gives a public address for one review.

The metadata carries these filters (`libs/retrieval/facets.ts`), so a
question about state is one filtered query (`search_knowledge`,
`query_state`):

| Filter | Holds | Stores |
|---|---|---|
| `rating` | 1 to 5 | both |
| `replied` | whether the developer replied | both |
| `territory` | the storefront, a three-letter country code (`USA`) | App Store |
| `language` | the reviewer's language (`en`, `pt_BR`) | Google Play |
| `app_version` | the app version the reviewer ran | Google Play |
| `updated_at` | the later of when it was written (Google Play: last changed) and when its reply was | both |

For example, one-star and two-star reviews with no reply from the last two
weeks: `{ "rating": { "lt": 3 }, "replied": false, "updated_at": { "since": "-14d" } }`.
`query_state` reads them as the kinds `apps.review` (App Store) and
`apps.play_review` (Google Play).

## Replying to a review

An agent replies with `propose_action` `app_store.reply_review`, offered only
to an agent holding an app store source:

| Input | |
|---|---|
| `reviewId` | `reviewId` on the review document |
| `reply` | the public reply, plain text: at most 350 characters on Google Play, 5,970 on the App Store |
| `source` | the review's app, `app-store:<bundle ID>` or `google-play:<package name>` (the review document's `store` and `app`), when the workspace has more than one app |

- **The card** shows the review, the reply there now when there is one (it is
  replaced: both stores keep one reply per review), and the new reply as an
  editable message. A reply longer than the store takes is refused before it
  is queued, with its length.
- **Approving** posts the reply where every customer reads it. Apple checks a
  reply before publishing it (`PENDING_PUBLISH`, then `PUBLISHED`); the run
  says so. The review document is then filed again, so `replied` is true at
  once rather than at the next sync.
- **Undo** puts the earlier reply back. Where there was none, it deletes the
  new reply on the App Store. Google Play's API cannot delete a reply, so
  there Undo says to delete it in Play Console → Ratings and reviews, and the
  card warns of that before approving.
- It needs the grant `reply_review`, and the ladder decides who approves it
  (`trust.yaml`, `app_store.reply_review`).

## Releases and builds

Two tools read the rest of the account live, for an agent holding an app
store source. With no `source`, each answers for every app the agent holds,
one entry per app, so "is 1.4 out on both stores" is one call; an app that
cannot be read says why in its own entry and the others still answer.

| Tool | Returns |
|---|---|
| `app_releases` | Each release: its version, builds, `state` in words both stores share, the store's own `storeState`, its rollout and its "What's New" by language. App Store: one per version, newest first (10 by default). Google Play: one per release on each track. |
| `app_builds` | The uploaded builds, newest first (20 by default). App Store: version and build number, upload date, processing state, whether it expired, TestFlight's internal and external states, and the TestFlight groups. Google Play: each bundle's version code and the tracks it is on. |

`state` is one of `live`, `rolling_out`, `paused`, `halted`,
`pending_release` (approved, waiting to be released), `in_review`,
`waiting_for_review`, `preparing`, `rejected`, `draft`, `replaced` or
`other`. A rollout is Apple's seven-day phased release (`rollout.day`) or
Play's share of users (`rollout.fraction`, 0 to 1).

Google Play reads tracks and bundles through an *edit*, a draft of the app's
store state: a read opens one and deletes it, so nothing is left behind.

## Crashes and stability

`app_stability` reads each app's stability live. Each part is read on its
own, so a part the store refuses (an API not enabled, a permission not
granted) is named in `unread` with the store's reason, and the rest still
answer.

**Google Play** (Android vitals, through the Play Developer Reporting API):

- `rates`: daily crash and ANR rates over the last `days` days Play has
  (default 28, up to 90), each a share of daily users: `rate`, and
  `userPerceivedRate`, which Play's bad-behaviour thresholds use (1.09% for
  crashes, 0.47% for ANRs). `by_version` gives one row per version code per
  day. Days are Pacific time, and Play's latest is usually two days ago.
- `issues`: the error issues Play groups crashes, ANRs and non-fatal errors
  into, most reported first, each with its cause, location, reports, users,
  first and last version, and its Play Console link.
- `anomalies`: the metrics Play saw move past their usual range, with what
  each is about and when.

**App Store**:

- `issues`: Xcode's diagnostics for the latest processed build (hangs, disk
  writes and slow launches), each a code signature with its share of the
  build's reports.
- `testerCrashes`: the crashes TestFlight testers sent, newest first, with
  their comment, device, OS and build. The tester's email is left out.
- The App Store's own crash counts and rates are in Apple's Analytics
  Reports, which this connector does not read yet; the tool says so in its
  `note`.

## Downloads, revenue and ratings

`app_sales` reads them by day, ending yesterday (`days`, default 30). Neither
store answers these live, so each comes from the store's own report files,
and each part is read on its own: a part a store would not give is named in
`unread` with what fixes it. A count a store does not give is `null`, never 0.

| | App Store | Google Play |
|---|---|---|
| From | Apple's daily sales report for the account, by vendor number; at most the last 31 days, one report a day | the monthly overview files in the reports bucket, a few days behind |
| By day | first-time downloads, re-downloads, updates | user installs, user uninstalls, updates, active devices |
| Money | proceeds by currency, and in-app purchase units, for the days read | earnings by currency for each closed month in the window (Play writes them early in the next month) |
| Ratings | Apple's public lookup for one storefront (`storefront`, default `us`): the all-time average and count, and the current version's | the average by day from the ratings file, and the latest overall average (Play's file has no count) |

A day Apple has not made its report for yet is left out and named in the
`note`; a day with no sales counts as zero. Apple's report covers the whole
account, so only rows for this app (by its Apple ID) and its in-app purchases
(by its SKU as their parent) are counted.

Test connection reads one day's sales report when the credential has a
vendor number, and lists the app's installs files when it has a reports
bucket.

## Changing a rollout

`app_store.set_rollout` changes one release's rollout. A person approves
every one, because it decides what users install.

| Input | |
|---|---|
| `release` | the release's `id`, from `app_releases` |
| `change` | `pause` (Google Play: halt), `resume`, `complete` (everyone, now), or `share` (Google Play only) |
| `fraction` | for `share`: the new share of users, 0 to 1 |
| `reason` | why, in a sentence shown on the card |
| `source` | the app, by bundle ID or package name (prefixed `app-store:` / `google-play:` when both stores share it), when the workspace has more than one app |

- A change the store would refuse is refused before it is queued, with the
  reason: a release that is not rolling out, a phased release that has not
  started, a share on the App Store (which rolls out by day), or a share
  smaller than the release has now (Play cannot go back).
- The card says where the rollout stands, where it goes, and whether it can
  be taken back.
- **Undo** reverses a pause or a resume. A larger share and a completed
  rollout cannot be taken back; Undo says so and changes nothing.
- On Google Play the change is made in an edit that is committed; if any
  step fails the edit is deleted, so no half-made change is left open.
- It needs the grant `manage_app_release`.

## Releasing, App Review, What's New and TestFlight

Each is an action proposed with `propose_action`, offered only to an agent
holding an app store source, and each needs the grant `manage_app_release`.
A change the store would refuse is refused before it is queued, with the
reason.

| Action | Stores | What approving does | Who approves | Undo |
|---|---|---|---|---|
| `app_store.release` | both | App Store: releases a version Apple approved and is holding (`PENDING_DEVELOPER_RELEASE`); it goes on sale, or starts its phased release. Google Play: puts a release on another track (`to_track`), to everyone there or to a share of its users (`fraction`). | a person, every time | none: users who got it keep it. A staged Play release can be halted with `app_store.set_rollout`. |
| `app_store.submit_for_review` | App Store | Submits a version being prepared, or one sent back, to App Review. | a person, every time | takes the submission back while it waits |
| `app_store.set_release_notes` | both | Sets one language's "What's New" (`language`, `text`), shown on the card as an editable message beside the text it replaces. At most 500 characters on Google Play, 4,000 on the App Store, which takes it only while the version can be edited. | the ladder | puts the earlier text back |
| `app_store.testflight_add_build` | App Store | Lets a TestFlight group (by id or name, from `app_builds`) install a build. An external group may also need the build through Apple's beta review. | the ladder | takes the build out of the group |
| `app_store.testflight_invite` | App Store | Invites a person by email to a TestFlight group; Apple emails a new tester, and someone already testing another app of the account is added to the group. | the ladder | takes them out of the group (an emailed invitation cannot be unsent; it no longer lets them in) |

On Google Play, a release put on a track in stages keeps that track's
completed release for everyone else, as Play requires; one released to
everyone replaces it. Both are made in an edit that is committed, and deleted
if any step fails.

## Syncs

- **App Store:** the first run reads every review. Later runs read the
  reviews written since the last run, newest first, starting a day before
  it. A full pass every Sunday (`defaultReconcileCron`, `0 5 * * 0`, which a
  source's `reconcileSchedule` overrides) reads them all again, picking up
  replies written in App Store Connect and dropping reviews Apple removed.
  A walk stops after 500 pages of 200 reviews and says so, and a run that
  stopped early deletes nothing.
- **Google Play:** every run reads all the reviews Play returns (the last
  week's) and deletes nothing.

## Limits

- App Store calls go only to `api.appstoreconnect.apple.com` under a
  versioned path (`/v1/…`), checked after `..` and encoded dots are
  resolved. Apple's next-page links are followed only on that host.
- Google Play calls go only to the Android Publisher and Play Developer
  Reporting APIs, and a package name is checked before it is put in a path.
- Redirects are refused on both.
- Each request times out after 30 seconds, and a 429 is waited out once
  (up to 5 seconds) before it is reported.
