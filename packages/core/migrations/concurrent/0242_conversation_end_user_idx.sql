-- Applied outside a transaction by infra/aws/apply-migrations.sh, straight
-- after the numbered 0242 that adds `end_user_id`.
--
-- An app lists one end user's conversations, newest first
-- (`GET /api/v1/conversations?endUserId=`, services/chat/endUserHistory.ts):
-- equal on `org_id` and `end_user_id`, ordered by `updated_at` then `id`, both
-- descending, and paged by a keyset on (`updated_at`, `id`). This index answers
-- the filter, the order and the keyset in one backward scan, with no sort.
-- `id` is in it because two conversations can share an `updated_at`, and the
-- keyset needs the tie broken the same way on every page. The listing filters
-- on the workspace and the end user only, never on `created_by` (the token),
-- so the token is not in it either.
--
-- `conversation` already exists, so a plain CREATE INDEX would block every
-- write to it for the length of the build. Numbered 0242 because that is the
-- migration introducing `end_user_id`; a build placed ahead of its column
-- stops the deploy.
--
-- The DROP clears an INVALID index left behind by a build that died partway:
-- `IF NOT EXISTS` alone would then skip the retry forever.
DROP INDEX IF EXISTS "conversation_org_end_user_updated_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "conversation_org_end_user_updated_idx"
  ON "conversation" USING btree ("org_id", "end_user_id", "updated_at", "id");
