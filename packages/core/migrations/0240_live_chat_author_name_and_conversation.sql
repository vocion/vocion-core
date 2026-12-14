-- The rep's name on each live chat rep reply (AG-3726), read from the support
-- desk's webhook so the calling app can show who answered. Nullable and with
-- no default: existing rows stay null (an end user's message never has one,
-- and a reply stored before this has none), so the column adds no rewrite and
-- takes no lock beyond the brief ALTER. To reverse: DROP COLUMN "author_name".
ALTER TABLE "live_chat_message" ADD COLUMN IF NOT EXISTS "author_name" text;
--> statement-breakpoint
-- The conversation a live chat was opened from (AG-3726): set when an end user
-- taps the Chat with a rep card, so the calling app can find that person's
-- chats from that conversation (GET /api/v1/live-chats?callerId=&conversationId=)
-- instead of storing the chat id itself. Null for a chat started over
-- POST /api/v1/live-chats, which has no conversation, and for every chat made
-- before this. Nullable, no default: no rewrite, only the brief ALTER's lock.
-- No foreign key, so the ALTER never locks "conversation"; an id left behind by
-- a deleted conversation matches nothing new, since serial ids are not reused.
-- No index: the lookup is also scoped by (org_id, caller_id), which
-- "live_chat_idempotency_uq" leads with, and one person has few chats.
-- To reverse: DROP COLUMN "conversation_id".
ALTER TABLE "live_chat" ADD COLUMN IF NOT EXISTS "conversation_id" integer;
