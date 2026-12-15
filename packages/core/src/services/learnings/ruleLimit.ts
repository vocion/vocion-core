import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { DEFAULT_LEARNING_RULE_MAX_CHARS, resolveRuleMaxChars } from '@/libs/learnings/ruleLimit';
import { projectSchema } from '@/models/Schema';

/**
 * This workspace's learning rule limit (`defaults.learningRuleMaxChars`),
 * resolved: the default when it authored none, when the project row is
 * missing, or when the read fails. A rule write must not fail because the
 * setting could not be read, and falling back to the default can only refuse
 * text, never let through more than the workspace allowed.
 * @param orgId - The project.
 */
export async function learningRuleMaxCharsFor(orgId: string): Promise<number> {
  try {
    const [row] = await db
      .select({ learningRuleMaxChars: projectSchema.learningRuleMaxChars })
      .from(projectSchema)
      .where(eq(projectSchema.id, orgId))
      .limit(1);
    return resolveRuleMaxChars(row?.learningRuleMaxChars);
  } catch (error) {
    console.error('[learnings] could not read the workspace rule limit; using the default', { orgId, error: error instanceof Error ? error.message : String(error) });
    return DEFAULT_LEARNING_RULE_MAX_CHARS;
  }
}
