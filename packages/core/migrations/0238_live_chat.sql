CREATE TABLE "live_chat" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"caller_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"ended_reason" text,
	"zendesk_user_id" text,
	"zendesk_conversation_id" text,
	"last_error" text,
	"last_activity_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ended_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "live_chat_message" (
	"id" serial PRIMARY KEY NOT NULL,
	"chat_id" integer NOT NULL,
	"direction" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"zendesk_message_id" text,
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
CREATE INDEX "live_chat_conversation_idx" ON "live_chat" USING btree ("zendesk_conversation_id");
--> statement-breakpoint
CREATE INDEX "live_chat_open_activity_idx" ON "live_chat" USING btree ("last_activity_at") WHERE "live_chat"."state" in ('waiting', 'connected');
--> statement-breakpoint
CREATE UNIQUE INDEX "live_chat_message_zendesk_uq" ON "live_chat_message" USING btree ("chat_id","zendesk_message_id") WHERE "live_chat_message"."zendesk_message_id" is not null;
--> statement-breakpoint
CREATE INDEX "live_chat_message_chat_idx" ON "live_chat_message" USING btree ("chat_id","id");
