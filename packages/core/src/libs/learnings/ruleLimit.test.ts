import { describe, expect, it } from 'vitest';
import { WorkspaceManifestSchema } from '@/libs/workspace/schemas';
import { DEFAULT_LEARNING_RULE_MAX_CHARS, resolveRuleMaxChars, ruleLimitOf, ruleTooLongMessage } from './ruleLimit';

const manifest = (defaults: Record<string, unknown>) => ({ version: 1, orgId: 'proj-rule-limit', name: 'Bellwater Events', defaults });

describe('resolveRuleMaxChars', () => {
  it('reads nothing authored as the shipped 600', () => {
    expect(resolveRuleMaxChars(null)).toBe(600);
    expect(resolveRuleMaxChars(undefined)).toBe(DEFAULT_LEARNING_RULE_MAX_CHARS);
  });

  it('keeps a value inside 600–5000 as authored, both ends included', () => {
    expect(resolveRuleMaxChars(600)).toBe(600);
    expect(resolveRuleMaxChars(2400)).toBe(2400);
    expect(resolveRuleMaxChars(5000)).toBe(5000);
  });

  it('falls back to 600 for a stored value that could lower the limit or lift the ceiling', () => {
    expect(resolveRuleMaxChars(599)).toBe(600);
    expect(resolveRuleMaxChars(5001)).toBe(600);
    expect(resolveRuleMaxChars(0)).toBe(600);
    expect(resolveRuleMaxChars(1200.5)).toBe(600);
  });

  it('says a limit was set only when a valid value is stored, so surfaces without one keep their old behaviour', () => {
    expect(ruleLimitOf(null)).toEqual({ maxChars: 600, authored: false });
    expect(ruleLimitOf(undefined)).toEqual({ maxChars: 600, authored: false });
    expect(ruleLimitOf(600)).toEqual({ maxChars: 600, authored: true });
    expect(ruleLimitOf(5000)).toEqual({ maxChars: 5000, authored: true });
    expect(ruleLimitOf(5001)).toEqual({ maxChars: 600, authored: false });
  });

  it('names the limit in the refusal a client shows', () => {
    expect(ruleTooLongMessage(5000)).toBe('ruleText must be 1–5000 characters');
    expect(ruleTooLongMessage(600, 'editedRuleText')).toBe('editedRuleText must be 1–600 characters');
  });
});

describe('defaults.learningRuleMaxChars in workspace.yaml', () => {
  it('is optional, so a workspace that never heard of it still parses', () => {
    expect(WorkspaceManifestSchema.parse(manifest({})).defaults?.learningRuleMaxChars).toBeUndefined();
  });

  it('accepts whole numbers from 600 to 5000', () => {
    expect(WorkspaceManifestSchema.parse(manifest({ learningRuleMaxChars: 600 })).defaults?.learningRuleMaxChars).toBe(600);
    expect(WorkspaceManifestSchema.parse(manifest({ learningRuleMaxChars: 5000 })).defaults?.learningRuleMaxChars).toBe(5000);
  });

  it('refuses a value that would lower the limit, pass the ceiling, or is not a whole number', () => {
    for (const value of [599, 5001, 1200.5, '5000']) {
      expect(WorkspaceManifestSchema.safeParse(manifest({ learningRuleMaxChars: value })).success, String(value)).toBe(false);
    }
  });
});
