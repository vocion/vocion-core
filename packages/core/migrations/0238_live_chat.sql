-- Live chat with a human rep (services/liveChat/, docs/design/live-chat.md).
-- Folded from the branch's first two migrations (0238 and 0239) before either
-- merged. A database that ran that earlier pair has the tables already, so this
-- file stops on "relation already exists" there; drop `live_chat_message` and
-- `live_chat`, delete the two earlier rows from the migrations table, and run
-- the migrations again (the pull request for AG-3688 lists the statements).
CREATE TABLE "live_chat" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"caller_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider" text NOT NULL,
	"source_slug" text NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"ended_reason" text,
	"provider_user_id" text,
	"provider_conversation_id" text,
	"provider_opened_at" timestamp,
	"first_rep_reply_at" timestamp,
	"idle_minutes" integer NOT NULL,
	"waiting_minutes" integer NOT NULL,
	"last_error" text,
	"last_activity_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ended_at" timestamp,
	"provider_closed_at" timestamp,
	"provider_close_outcome" text
);
--> statement-breakpoint
CREATE TABLE "live_chat_message" (
	"id" serial PRIMARY KEY NOT NULL,
	"chat_id" integer NOT NULL,
	"direction" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"provider_message_id" text,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "live_chat_message" ADD CONSTRAINT "live_chat_message_chat_id_live_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."live_chat"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_open_caller_uq" ON "live_chat" USING btree ("org_id","caller_id") WHERE "live_chat"."state" in ('waiting', 'connected');
--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_idempotency_uq" ON "live_chat" USING btree ("org_id","caller_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX "live_chat_conversation_idx" ON "live_chat" USING btree ("provider_conversation_id");
--> statement-breakpoint
CREATE INDEX "live_chat_connected_activity_idx" ON "live_chat" USING btree ("last_activity_at") WHERE "live_chat"."state" = 'connected';
--> statement-breakpoint
CREATE INDEX "live_chat_waiting_created_idx" ON "live_chat" USING btree ("created_at") WHERE "live_chat"."state" = 'waiting';
--> statement-breakpoint
CREATE INDEX "live_chat_unclosed_idx" ON "live_chat" USING btree ("updated_at") WHERE "live_chat"."state" in ('ended', 'failed') and "live_chat"."provider_closed_at" is null and "live_chat"."provider_conversation_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_message_provider_uq" ON "live_chat_message" USING btree ("chat_id","provider_message_id") WHERE "live_chat_message"."provider_message_id" is not null;
--> statement-breakpoint
CREATE INDEX "live_chat_message_chat_idx" ON "live_chat_message" USING btree ("chat_id","id");
--> statement-breakpoint
CREATE INDEX "live_chat_message_pending_idx" ON "live_chat_message" USING btree ("created_at") WHERE "live_chat_message"."status" = 'pending';
