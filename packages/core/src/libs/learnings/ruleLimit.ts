/**
 * How long one learning rule may be, per workspace.
 *
 * A rule is a standing instruction an agent reads before every piece of work,
 * so it is short by default: 600 characters, the limit every rule-writing
 * surface has always used. A workspace whose rules have to carry more — a
 * moderation policy with its exceptions spelled out — raises it with
 * `defaults.learningRuleMaxChars` in workspace.yaml (stored on
 * `project.learning_rule_max_chars`).
 *
 * The setting can only raise the limit, never lower it: the floor is the
 * default, so a workspace cannot strand the rules it already holds by
 * shrinking the limit under them. The ceiling keeps one rule from crowding
 * the others out of a prompt (`RULES_CHAR_CAP` in the extractor is 20,000).
 *
 * Applied where a person or an agent writes rule text. A rule seeded from
 * workspace YAML and a machine-proposed rule approved unedited are not
 * checked: the first is authored in the repo, the second was never typed by
 * anyone who could shorten it.
 */

/** The limit a workspace gets when it authored no `defaults.learningRuleMaxChars`. */
export const DEFAULT_LEARNING_RULE_MAX_CHARS = 600;

/** The lowest value the setting accepts: it raises the limit, never lowers it. */
export const LEARNING_RULE_MAX_CHARS_FLOOR = 600;

/** The highest value the setting accepts. */
export const LEARNING_RULE_MAX_CHARS_CEILING = 5000;

/**
 * The limit a stored setting resolves to. NULL (nothing authored) and any
 * value outside the accepted range read as the default, so a bad row can never
 * make every rule too long or lift the ceiling.
 * @param stored - `project.learning_rule_max_chars`, or null.
 */
export function resolveRuleMaxChars(stored: number | null | undefined): number {
  if (typeof stored !== 'number' || !Number.isInteger(stored)) {
    return DEFAULT_LEARNING_RULE_MAX_CHARS;
  }
  if (stored < LEARNING_RULE_MAX_CHARS_FLOOR || stored > LEARNING_RULE_MAX_CHARS_CEILING) {
    return DEFAULT_LEARNING_RULE_MAX_CHARS;
  }
  return stored;
}

/**
 * The one sentence every refusal uses, so a client can show it as it is.
 * @param maxChars - The workspace's resolved limit.
 * @param field - The field the text arrived in.
 */
export function ruleTooLongMessage(maxChars: number, field = 'ruleText'): string {
  return `${field} must be 1–${maxChars} characters`;
}
