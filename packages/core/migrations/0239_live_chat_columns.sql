-- 0238 was first pushed (3c35b7813) without these three columns and was then
-- amended in place while the branch was still unmerged, so only a database
-- that ran this branch before the amendment has the first version. This
-- brings such a database level; on any other it changes nothing. `source_slug`
-- needs a value for rows already there, so it is added with an empty default
-- that is dropped again, matching 0238; such a row names no source, and its
-- release is skipped and logged until the seven-day give-up. To see whether a
-- database has any: SELECT count(*) FROM live_chat WHERE source_slug = '';
-- The amended 0238's sweep indexes are not rebuilt here: they only make the
-- sweep faster, and an index on an existing table belongs in concurrent/
-- (CONVENTIONS.md, rule 1).
ALTER TABLE "live_chat" ADD COLUMN IF NOT EXISTS "source_slug" text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE "live_chat" ALTER COLUMN "source_slug" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "live_chat" ADD COLUMN IF NOT EXISTS "zendesk_released_at" timestamp;
--> statement-breakpoint
ALTER TABLE "live_chat" ADD COLUMN IF NOT EXISTS "zendesk_opened_at" timestamp;
