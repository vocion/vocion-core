-- The old Software Factory plugin is removed from core, with no backwards
-- compatibility (a product decision: a separate system replaced it). This
-- removes what it left in the database.
--
-- Its plugin slug is `software-factory`. The workspaces it touched are the ones
-- whose `project.enabled_plugins` still holds it, and the ones an app install
-- recorded it for (`workspace_version.source_path` `app:<slug>,…`). Everything
-- below that reads that scope runs before the slug is taken off those lists.
--
-- 1. `engine_run` (migration 0213, the engine scoreboard) is dropped.
--
-- 2. Records of the object types only the plugin shipped — `request`,
--    `engineering_task`, `architecture_plan`, `environment`, `release`,
--    `product`, `repo`; no plugin core still ships declares any of them — are
--    deleted in the workspaces it touched, with what hangs off them alone:
--    the record artifacts kept under them (record bodies, screenshots,
--    recordings: `artifact.record_type = 'object'` with their id), the
--    notifications about them, and their duplicate checks. Deleting a type
--    deletes its records and their `object_document_link` rows by the existing
--    cascades. A type of the same slug in a workspace the plugin never touched
--    is that workspace's own and is left alone. Asks still open about those
--    records, or filed by the plugin itself (`source_ref` `factory:…`), are
--    closed as superseded with the reason, rather than left on Needs you.
--
-- 3. Proposals still pending for an action this core no longer registers are
--    closed with the reason (`closed`, the review sweep's own status), in every
--    workspace: the actions are gone everywhere.
--
-- 4. The plugin's notification rules (`factory.stopped`, `release.linked`)
--    are deleted: nothing raises those events any more.
--
-- 5. Its agents, missions and automations are retired the way turning a
--    plugin off retires them (`disableBundleItems`): agents inactive, missions
--    and automations disabled, rows kept. A workspace it led goes back to the
--    generic lead when that agent exists. The names are the ones the plugin
--    last shipped, plus any an app install recorded for it.
--
-- 6. The `app-login` credential platform is removed: its stored sign-ins
--    (`api_token.platform = 'app-login'`) are deleted, and the partial unique
--    index is rebuilt without it (the list must match
--    `MANY_CREDENTIAL_PLATFORM_IDS` and `Schema.ts`; see 0154).
--
-- 7. The slug comes off `project.enabled_plugins`, and off the app history the
--    plugin machinery reads (`workspace_version.source_path` and
--    `workspace_version.bundle` → `hashes`, `contents`, `from`).

DROP TABLE IF EXISTS "engine_run";
--> statement-breakpoint

DELETE FROM "artifact" a
USING "business_object" bo, "business_object_type" t
WHERE a."record_type" = 'object'
  AND a."record_id" = bo."id"::text
  AND a."org_id" = bo."org_id"
  AND bo."type_id" = t."id"
  AND t."slug" IN ('request', 'engineering_task', 'architecture_plan', 'environment', 'release', 'product', 'repo')
  AND t."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

DELETE FROM "notification" n
WHERE n."record_type" IN ('request', 'engineering_task', 'architecture_plan', 'environment', 'release', 'product', 'repo')
  AND n."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

DELETE FROM "record_duplicate_check" d
WHERE d."object_type" IN ('request', 'engineering_task', 'architecture_plan', 'environment', 'release', 'product', 'repo')
  AND d."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

UPDATE "ask" k
SET "status" = 'superseded',
    "decision_note" = 'Closed when the old engineering plugin was removed: the record this asked about no longer exists.',
    "decided_at" = now(),
    "updated_at" = now()
WHERE k."status" = 'open'
  AND k."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  )
  AND (
    k."source_ref" LIKE 'factory:%'
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(k."object_refs") r
      WHERE r ->> 'type' IN ('request', 'engineering_task', 'architecture_plan', 'environment', 'release', 'product', 'repo')
    )
  );
--> statement-breakpoint

DELETE FROM "business_object_type" t
WHERE t."slug" IN ('request', 'engineering_task', 'architecture_plan', 'environment', 'release', 'product', 'repo')
  AND t."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

UPDATE "action_run"
SET "status" = 'closed',
    "error" = 'Closed: this action was removed from Vocion with the old engineering plugin.'
WHERE "status" = 'pending'
  AND "action_id" IN (
    'factory.dispatch_task', 'factory.approve_plan', 'factory.check_live_again', 'factory.read_attempt',
    'factory.stop_request', 'factory.read_release_live', 'git.push_branch', 'git.merge', 'deploy.release',
    'deploy.provision', 'aws.mutate', 'credentials.write', 'release.announce', 'notify.requester'
  );
--> statement-breakpoint

DELETE FROM "notification_rule"
WHERE "event" IN ('factory.stopped', 'release.linked');
--> statement-breakpoint

UPDATE "agent" ag
SET "active" = 'false'
WHERE ag."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  )
  AND (
    ag."slug" IN ('change-reviewer', 'designer', 'product-manager', 'release-engineer', 'task-engineer')
    OR ag."slug" IN (
      SELECT jsonb_array_elements_text(wv."bundle" -> 'contents' -> 'software-factory' -> 'agents')
      FROM "workspace_version" wv WHERE wv."org_id" = ag."org_id" AND wv."bundle" IS NOT NULL
    )
  );
--> statement-breakpoint

UPDATE "mission" m
SET "status" = 'disabled', "updated_at" = now()
WHERE m."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  )
  AND (
    m."slug" IN ('close-the-gap', 'keep-the-pipeline-answered', 'map-the-codebase', 'prove-the-contract', 'set-up-the-factory', 'show-it-first', 'tell-the-requester')
    OR m."slug" IN (
      SELECT jsonb_array_elements_text(wv."bundle" -> 'contents' -> 'software-factory' -> 'missions')
      FROM "workspace_version" wv WHERE wv."org_id" = m."org_id" AND wv."bundle" IS NOT NULL
    )
  );
--> statement-breakpoint

UPDATE "automation" au
SET "status" = 'disabled', "updated_at" = now()
WHERE au."org_id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  )
  AND (
    au."slug" IN (
      'close-the-gap-check', 'contract-red-team-evidence', 'contract-red-team-proposal', 'deploy-run-failed',
      'design-mockup', 'design-mockup-default', 'design-mockup-ended', 'design-mockup-sweep', 'environment-deployed',
      'environment-health', 'factory-ci-failure', 'factory-contract-changed', 'factory-decision-landed',
      'factory-plan-approved', 'factory-plan-filed', 'factory-plan-request', 'factory-planning-ended',
      'factory-reconcile', 'factory-recover-stuck', 'factory-recovery-answered', 'factory-repo-approved',
      'factory-repo-changed', 'factory-request-filed', 'factory-request-intake', 'factory-run-failed',
      'incident-deploy-caused', 'map-codebase', 'map-codebase-sweep', 'narrate-recording', 'pipeline-fix',
      'pipeline-fix-ended', 'release-announcement-draft', 'release-feature-demo', 'release-live-check',
      'release-live-check-ended', 'slack-thread-recording', 'tell-the-asker-in-chat', 'tell-the-requester-check'
    )
    OR au."slug" IN (
      SELECT jsonb_array_elements_text(wv."bundle" -> 'contents' -> 'software-factory' -> 'automations')
      FROM "workspace_version" wv WHERE wv."org_id" = au."org_id" AND wv."bundle" IS NOT NULL
    )
  );
--> statement-breakpoint

UPDATE "agent" a
SET "active" = 'true'
FROM "project" p
WHERE a."org_id" = p."id"
  AND a."slug" = 'workspace-lead'
  AND a."paused_at" IS NULL
  AND p."lead_agent_slug" IN ('change-reviewer', 'designer', 'product-manager', 'release-engineer', 'task-engineer')
  AND p."id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

UPDATE "project" p
SET "lead_agent_slug" = CASE
    WHEN EXISTS (SELECT 1 FROM "agent" a WHERE a."org_id" = p."id" AND a."slug" = 'workspace-lead') THEN 'workspace-lead'
    ELSE NULL
  END
WHERE p."lead_agent_slug" IN ('change-reviewer', 'designer', 'product-manager', 'release-engineer', 'task-engineer')
  AND p."id" IN (
    SELECT "id" FROM "project" WHERE "enabled_plugins" @> '["software-factory"]'::jsonb
    UNION
    SELECT "org_id" FROM "workspace_version" WHERE "source_path" LIKE 'app:%' AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','))
  );
--> statement-breakpoint

DELETE FROM "api_token" WHERE "platform" = 'app-login';
--> statement-breakpoint

-- migration-safety: allow blocking-index on "api_token" because a partial UNIQUE
-- index has no concurrent route (see 0153). api_token holds a handful of rows
-- per workspace, written only when a person saves, rotates or revokes a key.
DROP INDEX IF EXISTS "api_token_org_platform_live_idx";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "api_token_org_platform_live_idx"
  ON "api_token" ("org_id", "platform")
  WHERE "revoked_at" IS NULL
    AND "platform" NOT IN ('vocion', 'granola', 'hubspot', 'jira', 'strapi', 'google', 'slack', 'zoom', 'rest');
--> statement-breakpoint

UPDATE "project"
SET "enabled_plugins" = "enabled_plugins" - 'software-factory'
WHERE "enabled_plugins" @> '["software-factory"]'::jsonb;
--> statement-breakpoint

UPDATE "workspace_version"
SET "bundle" = "bundle" #- '{hashes,software-factory}' #- '{contents,software-factory}' #- '{from,software-factory}'
WHERE "bundle" IS NOT NULL
  AND ("bundle" #> '{hashes,software-factory}' IS NOT NULL
    OR "bundle" #> '{contents,software-factory}' IS NOT NULL
    OR "bundle" #> '{from,software-factory}' IS NOT NULL);
--> statement-breakpoint

UPDATE "workspace_version"
SET "source_path" = 'app:' || coalesce((
    SELECT string_agg(s, ',' ORDER BY ord)
    FROM unnest(string_to_array(substr("source_path", 5), ',')) WITH ORDINALITY AS u(s, ord)
    WHERE s <> 'software-factory'
  ), '')
WHERE "source_path" LIKE 'app:%'
  AND 'software-factory' = ANY (string_to_array(substr("source_path", 5), ','));
