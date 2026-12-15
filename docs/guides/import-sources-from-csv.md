# Import many sources from a CSV

Adding a source is one form per source. A workspace with eighty documentation
pages or a dozen S3 prefixes can fill in a spreadsheet instead: the Connectors
page takes a CSV with one source per row and creates them in one action.

## Using it

1. On the Connectors page, connect a system that takes a file. Its dialog has
   two tabs: **One at a time** and **Import many**.
2. On **Import many**, download the CSV template. It has the connector's
   columns and one example row.
3. Fill in one row per source and upload the file. The preview lists every row
   with what would happen to it, and nothing is created yet.
4. Confirm. The rows marked **Will be added** become sources, each with its
   schedules and a first sync, as a source added by hand gets. A blank crawl
   bound takes the single-add form's value (depth 1, 20 pages). The dialog
   closes on "Added N sources." The file is judged again as it goes in, so if
   anything changed since the preview (a source added elsewhere in between),
   the dialog stays open instead, says how many rows were left out, and shows
   each one's reason. The rows that went in then read **Added**, and **Done**
   closes the dialog.

Only an admin can import, the same rule as adding one source. A file is at most
1,000 rows and 1 MB, and has to be text: a spreadsheet saved as .xlsx, a PDF or
a picture is refused as not a CSV.

## What each row can come back as

| Outcome | Meaning |
|---|---|
| Will be added | The row is valid and names a source the workspace does not have. |
| Not valid | A cell is missing or wrong, or the chosen slug is already used by another source. The line names the column, and shows what the row named even when it never got as far as a slug. |
| Duplicate | An earlier row in the same file names the same source, or chose the same slug. |
| Already configured | The workspace already has this source. It is left exactly as it is. |

A row that is not added never blocks the others. The import is all or nothing
for the rows it does add: if the write fails partway, none of them is created.

## Which connectors take a file

`web`, `slack`, `drive`, `gmail`, `google-calendar`, `ga4`, `google-ads`,
`jira`, `hubspot` and `s3`. A connector qualifies when its settings fit in flat
columns. **No template has a credential column**: every imported source reads
with the workspace's own connection to the system. So a connector that needs a
sign-in (everything here but `web` and `s3`) imports only once the workspace has
connected it; until then the preview says so and nothing is made. A key pasted
into one source's form belongs to that source alone and does not count.

Strapi is left out because adding it checks each collection against the live
instance; Granola and Zoom exist once per workspace.

## Columns

Every template starts with an optional `slug` column. Left blank, the name is
derived from what the row reads (for a URL, its host and path), so fifty pages
on one host become fifty sources. A name that is still taken gets `-2`, `-3`
and so on. A cell that
holds a list (`project_keys`, `dimensions`, `metrics`, `properties`,
`not_done_statuses`, `extensions`) separates its values with semicolons.

A row is "already configured" by what it reads (its URL, its channel, its
bucket and prefix), not by its name. A URL's host is compared without case and
without a trailing slash; anything else is compared as written. Only a web
source's first URL or crawl start is compared, so one that lists many URLs, or
reads them from a feed, is never matched.

A chosen slug is checked against every source in the workspace, whatever its
connector, because no two sources may share one. The settings are stored as
the file wrote them, so a connector's defaults still apply to them later.

## Adding it to a connector

A connector opts in by declaring `bulkImport` on its `SourceConnector`
(`libs/sources/types.ts`): the columns, which of them identify a source, and,
where flat columns cannot express the config, a `buildConfig`. The template,
the preview and the Connectors page read that one descriptor.

## Pieces

| What | Where |
|---|---|
| Parsing, cell coercion, row verdicts, slugs (pure) | `libs/sources/bulkImport.ts` |
| Preview and commit against the workspace's sources | `services/SourceImportService.ts` |
| The all-or-nothing write | `addSourcesFromImport` in `services/SourceSyncService.ts` |
| Template, preview, import | `GET /rpc/sources/import-template`, `POST /rpc/sources/import/preview`, `POST /rpc/sources/import` |
| The tab and the preview table | `features/dashboard/sources/BulkImportSourcesForm.tsx`; its wording in `bulkImportOutcome.ts` |

## Testing it

```bash
npx vitest run --project unit src/libs/sources/bulkImport src/services/SourceImportService.test.ts src/features/dashboard/sources/bulkImportOutcome.test.ts
npx playwright test --project=bulk-import   # the dialog, on a fresh database
```
