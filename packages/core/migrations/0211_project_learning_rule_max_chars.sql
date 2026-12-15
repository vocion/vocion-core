-- 0211 — how long one learning rule may be, per workspace.
--
-- Authored as `defaults.learningRuleMaxChars` in workspace.yaml and replaced
-- on every apply, the same declarative rule as learning_eagerness (0127).
-- Read through `libs/learnings/ruleLimit.ts`.
--
-- Nullable with NO default, on purpose: NULL is "this workspace authored
-- nothing" and reads as the shipped 600, while a stored 600 is a workspace
-- that chose it. The CHECK matches the manifest schema: the setting can only
-- raise the limit (600) and stops at 5000.
--
-- Adding a nullable column with no default is a metadata-only change in
-- Postgres; no row is rewritten.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "learning_rule_max_chars" integer;
--> statement-breakpoint
ALTER TABLE "project" DROP CONSTRAINT IF EXISTS "project_learning_rule_max_chars_ck";
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_learning_rule_max_chars_ck" CHECK ("learning_rule_max_chars" IS NULL OR ("learning_rule_max_chars" >= 600 AND "learning_rule_max_chars" <= 5000));
