/**
 * The Configure page's reads, on PGlite, against the growth-loop plugin as
 * it ships in this repo: a seat's last run, an override that fell behind the
 * plugin, an automation whose newest fire could not start, the trust ladder
 * read off the plugin's own `trust.yaml`, and the changes a person made.
 * Every seeded name and id is fictional.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { agentSchema, automationRunSchema, automationSchema, autonomyPolicySchema, missionSchema, playbookSchema, toolCallSchema, userSchema, workspaceVersionSchema } = await import('@/models/Schema');
const { loadConfigure } = await import('./configureData');

const ORG = 'org_configure_fixture';
const NOW = new Date('2026-09-30T12:00:00Z');
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

async function seed() {
  const [person] = await db.insert(userSchema).values({ id: 'user_configure_mara', email: 'mara@kestrel.example', name: 'Mara Okafor' }).returning({ id: userSchema.id });
  await db.insert(agentSchema).values([
    { orgId: ORG, slug: 'growth-lead', name: 'Growth lead', systemPrompt: 'x', eyebrow: 'Growth loop · Lead', role: 'lead', model: 'model-large' },
    { orgId: ORG, slug: 'standards-editor', name: 'Standards editor', systemPrompt: 'x', eyebrow: 'Growth loop · Quality', model: 'model-small' },
  ]);
  await db.insert(missionSchema).values({ orgId: ORG, slug: 'what-gets-briefed', name: 'What gets briefed is decided by what worked', goal: 'x', agentSlug: 'growth-lead' });
  await db.insert(toolCallSchema).values([
    { orgId: ORG, agentSlug: 'growth-lead', tool: 'update_object', createdAt: ago(30) },
    { orgId: ORG, agentSlug: 'growth-lead', tool: 'update_object', createdAt: ago(2) },
  ]);
  await db.insert(playbookSchema).values([
    { orgId: ORG, slug: 'write-a-growth-brief', name: 'Writing a growth brief', description: 'x', kind: 'skill', origin: 'override', contentSha: 'ours', frontmatter: { baseSha: 'a-plugin-body-long-gone' } },
    { orgId: ORG, slug: 'rank-the-demand', name: 'Ranking the demand', description: 'x', kind: 'skill', origin: 'core', contentSha: 'theirs' },
  ]);
  await db.insert(automationSchema).values([
    { orgId: ORG, slug: 'growth-debrief', name: 'Write what happened on the brief', description: 'Writes what happened on a brief once it is read. More words.', whenConfig: { event: 'object.updated' }, doConfig: { job: 'x' } },
    { orgId: ORG, slug: 'growth-weekly-plan', name: 'Monday growth plan', whenConfig: { schedule: '0 14 * * 1' }, doConfig: { checkMission: 'what-gets-briefed' }, pausedAt: ago(5), pausedBy: person!.id, pausedNote: 'quiet week' },
  ]);
  await db.insert(automationRunSchema).values([
    { orgId: ORG, slug: 'growth-debrief', kind: 'job', status: 'ok', startedAt: ago(10) },
    // The newest fire matched and could not start: an error on a skipped row.
    { orgId: ORG, slug: 'growth-debrief', kind: 'skipped', status: 'error', error: 'matched object.updated and could not start: no such job', startedAt: ago(1) },
    // A refusal on purpose is not a fire.
    { orgId: ORG, slug: 'growth-debrief', kind: 'skipped', status: 'ok', startedAt: ago(0.5) },
    { orgId: ORG, slug: 'growth-weekly-plan', kind: 'mission_check', status: 'ok', startedAt: ago(26) },
    { orgId: ORG, slug: 'growth-weekly-plan', kind: 'control', status: 'ok', result: { kind: 'control', action: 'pause', by: { id: person!.id, name: 'Mara Okafor' } }, startedAt: ago(5) },
  ]);
  await db.insert(autonomyPolicySchema).values([
    // The apply wrote this rung from the plugin's own file: part of that
    // apply, not a change of its own.
    { orgId: ORG, actionId: 'team.hire_agent', rung: 'execute-with-approval', riskTier: 'medium', source: 'trust.yaml', promotedAt: ago(3), promotedBy: 'trust.yaml' },
    // A hiring class the workspace let run on its own.
    { orgId: ORG, actionId: 'team.hire_agent.producer', rung: 'execute-within-bounds', riskTier: 'low', minConfidence: 0.9, promotedAt: ago(48), promotedBy: person!.id, source: 'app' },
  ]);
  await db.insert(workspaceVersionSchema).values({ orgId: ORG, sha: 'abc123', status: 'applied', summary: { skills: { created: 0, updated: 2, unchanged: 11 } }, appliedBy: person!.id, appliedAt: ago(3) });
}

describe('loadConfigure', async () => {
  await seed();
  const input = await loadConfigure(ORG, 'growth-loop', NOW);

  it('reads every seat the plugin ships, with what it owns and when it last ran', () => {
    const lead = input.seats.find(s => s.slug === 'growth-lead');

    expect(input.seats.map(s => s.slug).sort()).toEqual(['content-producer', 'demand-strategist', 'growth-analyst', 'growth-lead', 'standards-editor']);
    expect(lead).toMatchObject({ name: 'Growth lead', seat: 'Growth loop · Lead', role: 'lead', model: 'model-large', owns: ['What gets briefed is decided by what worked'] });
    expect(lead?.lastRunAt?.toISOString()).toBe(ago(2).toISOString());
    expect(input.seats.find(s => s.slug === 'standards-editor')?.lastRunAt).toBeNull();
  });

  it('marks an override apart from the plugin, and knows when the plugin moved on underneath it', () => {
    const brief = input.skills.find(s => s.slug === 'write-a-growth-brief');

    expect(brief).toMatchObject({ source: 'override', drifted: true });
    expect(input.skills.find(s => s.slug === 'rank-the-demand')).toMatchObject({ source: 'plugin', drifted: false });
    // A plugin skill the apply never wrote says so rather than passing as shipped.
    expect(input.skills.find(s => s.slug === 'take-the-reading')?.source).toBe('missing');
    expect(input.skills.some(s => s.kind === 'playbook')).toBe(true);
  });

  it('reads each automation\'s newest fire, including one that could not start', () => {
    const debrief = input.automations.find(a => a.slug === 'growth-debrief');
    const weekly = input.automations.find(a => a.slug === 'growth-weekly-plan');

    expect(debrief?.last).toMatchObject({ status: 'error', failedToStart: true, error: 'matched object.updated and could not start: no such job' });
    expect(debrief?.trigger).toBe('On object.updated');
    expect(debrief?.does).toBe('Writes what happened on a brief once it is read.');
    expect(weekly?.paused).toMatchObject({ by: 'Mara Okafor', note: 'quiet week' });
    expect(weekly?.last?.status).toBe('ok');
  });

  it('reads the trust ladder off the plugin\'s rules, with the classes the workspace wrote beside them', () => {
    const hire = input.trust.find(t => t.key === 'team.hire_agent');
    const producer = input.trust.find(t => t.key === 'team.hire_agent.producer');
    const brief = input.trust.find(t => t.key === 'objects.update_meta.growth_brief');

    expect(hire?.runsOnItsOwn).toBe(false);
    expect(producer).toMatchObject({ parent: 'team.hire_agent', runsOnItsOwn: true, minConfidence: 0.9, risk: 'low' });
    // The class reads as its own rung, not as a second "Hire a teammate".
    expect(producer?.name).toBe(`${hire?.name} · producer`);
    // Right after the rule it refines.
    expect(input.trust.indexOf(producer!)).toBe(input.trust.indexOf(hire!) + 1);
    // No row yet: the plugin's own rule says what the apply will write.
    expect(brief?.runsOnItsOwn).toBe(true);
  });

  it('lists what people changed, and who', () => {
    const byAt = [...input.changes].sort((a, b) => b.at.getTime() - a.at.getTime());

    expect(byAt.map(c => [c.what, c.who, c.href])).toEqual([
      ['Workspace applied · 2 changes', 'Mara Okafor', '/dashboard/workspace'],
      ['Paused Monday growth plan', 'Mara Okafor', '/dashboard/schedules/growth-weekly-plan'],
      ['Hire a teammate from the catalog · producer → Execute within bounds', 'Mara Okafor', '/dashboard/autonomy'],
    ]);
  });

  it('reads the plugin\'s team measures', () => {
    expect(input.measures.map(m => m.id)).toEqual(expect.arrayContaining(['growth-loop/briefs_that_worked']));
    expect(input.measures.every(m => m.window && m.direction)).toBe(true);
  });
});
