-- 0241 — "live chat" becomes "third-party live chat", and a person gets one
-- open chat per Vocion conversation (AG-3726).
--
-- WHY THE RENAME. "Chat" and "conversation" read as the same thing. The two
-- nouns are now: a Vocion conversation, the thread with the AI assistant; and a
-- third-party live chat, a chat with a person carried by an outside support tool
-- (Zendesk first). Not "rep chat" (a rep could one day answer inside Vocion) and
-- not "provider chat" ("provider" already names the model vendor).
--
-- EXPAND NOW, CONTRACT NEXT RELEASE (CONVENTIONS.md, section 2). Migrations run
-- before the containers roll, so for a few minutes the previous release still
-- reads and writes "live_chat" while this one uses "third_party_live_chat". So:
--   - the tables are renamed with their rows, ids and sequences kept;
--   - a view under each old name stands in for the old table. A one-table
--     SELECT * view is automatically updatable in Postgres: the previous
--     release's inserts (ON CONFLICT DO NOTHING ... RETURNING, serial ids),
--     updates, deletes and FOR UPDATE locks all reach the renamed table;
--   - each Zendesk source's `liveChat` settings block is copied to
--     `thirdPartyLiveChat`, and the old key is left for the previous release to
--     read. A workspace apply that sends the new key replaces the whole config.
-- The release after this one drops both views and the leftover `liveChat` key:
--   DROP VIEW IF EXISTS "live_chat_message"; DROP VIEW IF EXISTS "live_chat";
--   UPDATE "knowledge_source" SET "config_json" = "config_json" - 'liveChat'
--     WHERE "config_json" ? 'liveChat';
--
-- KEPT AS THEY WERE, because something outside this database holds them: the
-- webhook path /api/webhooks/live-chat/... (set on each Zendesk webhook), the
-- `vocion_live_chat` ticket tag (Zendesk triggers match on it), and the durable
-- sweep's job name `live-chat.sweep` and schedule id `live-chat-sweep` (stored
-- schedule rows and queued jobs). `live_chat.start` and `start_live_chat` never
-- shipped, so no stored row names them.
--
-- ONE OPEN CHAT PER CONVERSATION. "live_chat_open_caller_uq" allowed one open
-- chat per person per workspace, so a tap in a second conversation handed back
-- the first conversation's chat. It is replaced by two partial unique indexes:
-- one open chat per (org, caller, conversation), and one open chat per (org,
-- caller) among chats started over the REST API with no conversation. Two
-- indexes rather than one NULLS NOT DISTINCT index, because drizzle's index
-- builder cannot declare NULLS NOT DISTINCT, so Schema.ts could not say what
-- this file builds. Every existing row satisfies both: the old index was
-- stricter.
--
-- SAFE TO RUN AGAIN (CONVENTIONS.md, section 3). Each rename runs only while
-- its old name still exists, the indexes use IF [NOT] EXISTS, the views are
-- CREATE OR REPLACE, and the config copy skips a row that has the new key.
--
-- WORKSPACE YAML. A Zendesk source that still says `liveChat:` now fails its
-- apply with "`liveChat` was renamed to `thirdPartyLiveChat`"
-- (libs/sources/zendesk.ts), rather than applying cleanly and silently
-- turning third-party live chat off. Rename the key in the same release.
--
-- TO REVERSE: drop the two views, rename every table, sequence, constraint and
-- index below back, drop the two new indexes, rebuild "live_chat_open_caller_uq"
-- (which fails if a person now has two open chats), and delete the
-- `thirdPartyLiveChat` key from knowledge_source.config_json.
DO $$ BEGIN
  IF to_regclass('public.third_party_live_chat') IS NULL THEN
    ALTER TABLE "live_chat" RENAME TO "third_party_live_chat";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.third_party_live_chat_message') IS NULL THEN
    ALTER TABLE "live_chat_message" RENAME TO "third_party_live_chat_message";
  END IF;
END $$;
--> statement-breakpoint
ALTER SEQUENCE IF EXISTS "live_chat_id_seq" RENAME TO "third_party_live_chat_id_seq";
--> statement-breakpoint
ALTER SEQUENCE IF EXISTS "live_chat_message_id_seq" RENAME TO "third_party_live_chat_message_id_seq";
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_chat_pkey') THEN
    ALTER TABLE "third_party_live_chat" RENAME CONSTRAINT "live_chat_pkey" TO "third_party_live_chat_pkey";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_chat_message_pkey') THEN
    ALTER TABLE "third_party_live_chat_message" RENAME CONSTRAINT "live_chat_message_pkey" TO "third_party_live_chat_message_pkey";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_chat_message_chat_id_live_chat_id_fk') THEN
    ALTER TABLE "third_party_live_chat_message" RENAME CONSTRAINT "live_chat_message_chat_id_live_chat_id_fk" TO "third_party_live_chat_message_chat_id_fk";
  END IF;
END $$;
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_idempotency_uq" RENAME TO "third_party_live_chat_idempotency_uq";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_conversation_idx" RENAME TO "third_party_live_chat_provider_conversation_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_connected_activity_idx" RENAME TO "third_party_live_chat_connected_activity_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_waiting_created_idx" RENAME TO "third_party_live_chat_waiting_created_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_unclosed_idx" RENAME TO "third_party_live_chat_unclosed_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_message_provider_uq" RENAME TO "third_party_live_chat_message_provider_uq";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_message_chat_idx" RENAME TO "third_party_live_chat_message_chat_idx";
--> statement-breakpoint
ALTER INDEX IF EXISTS "live_chat_message_pending_idx" RENAME TO "third_party_live_chat_message_pending_idx";
--> statement-breakpoint
-- migration-safety: allow blocking-index on "third_party_live_chat" because a
-- partial UNIQUE index has no concurrent route, and the table is small and
-- rarely written: one row per hand-off to a person, with a few open at a time.
-- The build is milliseconds against writes that arrive at human speed.
CREATE UNIQUE INDEX IF NOT EXISTS "third_party_live_chat_open_conversation_uq" ON "third_party_live_chat" USING btree ("org_id","caller_id","conversation_id") WHERE "third_party_live_chat"."state" in ('waiting', 'connected') and "third_party_live_chat"."conversation_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "third_party_live_chat_open_rest_uq" ON "third_party_live_chat" USING btree ("org_id","caller_id") WHERE "third_party_live_chat"."state" in ('waiting', 'connected') and "third_party_live_chat"."conversation_id" is null;
--> statement-breakpoint
DROP INDEX IF EXISTS "live_chat_open_caller_uq";
--> statement-breakpoint
CREATE OR REPLACE VIEW "live_chat" AS SELECT * FROM "third_party_live_chat";
--> statement-breakpoint
CREATE OR REPLACE VIEW "live_chat_message" AS SELECT * FROM "third_party_live_chat_message";
--> statement-breakpoint
UPDATE "knowledge_source"
SET "config_json" = "config_json" || jsonb_build_object('thirdPartyLiveChat', "config_json" -> 'liveChat')
WHERE "config_json" ? 'liveChat' AND NOT ("config_json" ? 'thirdPartyLiveChat');
