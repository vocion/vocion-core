-- Applied outside a transaction by infra/aws/apply-migrations.sh, straight
-- after the numbered 0210 that adds `continues_message_id`.
--
-- The turn read-back (services/chat/turnReadback.ts) looks up the row that
-- ends a cut turn by `continues_message_id` on every poll, which without an
-- index is a scan of every message. `conversation_message` already exists and
-- is large, so a plain CREATE INDEX would block writes for the build. Partial
-- on NOT NULL: the column is set only on the row that ends a cut turn, a small
-- slice of rows, and the lookup's `= <id>` implies it.
--
-- The DROP clears an INVALID index left behind by a build that died partway:
-- `IF NOT EXISTS` alone would then skip the retry forever.
DROP INDEX IF EXISTS "conversation_message_continues_message_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "conversation_message_continues_message_idx"
  ON "conversation_message" USING btree ("continues_message_id") WHERE "continues_message_id" IS NOT NULL;
