import type { RuleLimit } from '@/libs/learnings/ruleLimit';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { DEFAULT_LEARNING_RULE_MAX_CHARS, ruleLimitOf } from '@/libs/learnings/ruleLimit';
import { projectSchema } from '@/models/Schema';

/**
 * This workspace's learning rule limit (`defaults.learningRuleMaxChars`),
 * resolved, and whether the workspace authored it. The default, not
 * authored, when it set none, when the project row is missing, or when the
 * read fails: a rule write must not fail because the setting could not be
 * read, and a surface that never had a limit keeps behaving as it always did.
 * @param orgId - The project.
 */
export async function learningRuleLimitFor(orgId: string): Promise<RuleLimit> {
  try {
    const [row] = await db
      .select({ learningRuleMaxChars: projectSchema.learningRuleMaxChars })
      .from(projectSchema)
      .where(eq(projectSchema.id, orgId))
      .limit(1);
    return ruleLimitOf(row?.learningRuleMaxChars);
  } catch (error) {
    console.error('[learnings] could not read the workspace rule limit; using the default', { orgId, error: error instanceof Error ? error.message : String(error) });
    return { maxChars: DEFAULT_LEARNING_RULE_MAX_CHARS, authored: false };
  }
}

/**
 * This workspace's resolved limit: 600 unless it raised it.
 * @param orgId - The project.
 */
export async function learningRuleMaxCharsFor(orgId: string): Promise<number> {
  return (await learningRuleLimitFor(orgId)).maxChars;
}
