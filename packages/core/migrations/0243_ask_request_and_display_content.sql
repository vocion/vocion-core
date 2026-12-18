-- 0243 — a retried ask runs once, and an end user's history shows what they saw (AG-3784).
--
-- WHY `ask_request`. A calling app (Northwind's mobile app, say) retries a send
-- when its own request failed or timed out, and by then the turn may already
-- have run, saved the end user's message and been charged. `ask_workspace` now
-- takes `idempotency_key`, the app's id for that one send. The first call with
-- a key inserts a row here and runs the turn; a repeat reads the row: the stored
-- result when it was answered, ASK_UNDERWAY while it runs, a rerun on the saved
-- message when it failed (`services/chat/askRequest.ts`). It is a table of its
-- own because the first message of a conversation has no conversation yet when
-- the key is claimed. The unique index on (org_id, actor_id, idempotency_key)
-- is what makes two sends at once run one turn: the database decides, not a
-- read in the app.
--
-- WHY `conversation_message.display_content`. The app sends a draft card's
-- `draft.prompt` to the model as the end user's message, but the end user saw
-- and tapped the card's label. `ask_workspace` now takes `display_text` for
-- that label; the end user's history route shows it, and the model and the
-- dashboard keep reading `content`.
--
-- EXPAND ONLY. A new table, and a nullable column with no default on
-- `conversation_message`, which rewrites nothing and takes only a brief lock.
-- The previous release never reads or writes either, so it runs unchanged
-- against the new schema while containers roll.
--
-- DELETED WITH ITS CONVERSATION. `conversation_id` cascades, so deleting a
-- conversation deletes the stored reply in `result_json` with it, and a repeat
-- of the key runs afresh instead of replaying a reply nobody can see. Adding
-- the constraint locks `conversation` only briefly: `ask_request` is empty, so
-- there is nothing to validate.
--
-- THE INDEXES ARE BUILT HERE, not in concurrent/: `ask_request` is created by
-- this same migration, so nothing can be writing to it yet (CONVENTIONS.md,
-- section 1). `ask_request_conversation_idx` is the cascade's lookup.
--
-- NOT PURGED YET. Rows are kept until their conversation is deleted. A sweep
-- of rows past the retry window is a follow-up.
--
-- REVERSE. Reverting the code alone is safe: the table and the column stay,
-- unread. Then, once no code reads them:
--   DROP TABLE IF EXISTS "ask_request";  (drops its constraint and indexes too)
--   ALTER TABLE "conversation_message" DROP COLUMN IF EXISTS "display_content";
CREATE TABLE IF NOT EXISTS "ask_request" (
  "id" serial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL,
  "actor_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "end_user_id" text,
  "fingerprint" text NOT NULL,
  "state" text DEFAULT 'running' NOT NULL,
  "attempt" integer DEFAULT 1 NOT NULL,
  "conversation_id" integer,
  "user_message_id" integer,
  "result_json" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "ask_request" ADD CONSTRAINT "ask_request_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ask_request_key_uq" ON "ask_request" USING btree ("org_id","actor_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ask_request_conversation_idx" ON "ask_request" USING btree ("conversation_id");
--> statement-breakpoint
ALTER TABLE "conversation_message" ADD COLUMN IF NOT EXISTS "display_content" text;
