/**
 * TestFlight, the App Store's beta testing: who tests which build.
 *
 *   app_store.testflight_add_build  put a build in front of a TestFlight group.
 *   app_store.testflight_invite     invite a person to a group by email.
 *
 * App Store only: Google Play's testers belong to a track and are managed in
 * Play Console. The ladder decides who approves each; Undo takes the build or
 * the person back out of the group. An external group may also need the
 * build through Apple's beta review, and Apple says so when it does.
 */

import type { Action, ReviewCard } from './types';
import type { AscBetaGroup } from '@/libs/appStoreConnect/client';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { z } from 'zod';
import { appHandle } from '@/libs/appStores/apps';

export const TESTFLIGHT_ADD_BUILD_ACTION_ID = 'app_store.testflight_add_build';
export const TESTFLIGHT_INVITE_ACTION_ID = 'app_store.testflight_invite';

const groupArg = z.string().trim().min(1).max(200).describe('The TestFlight group, by its id or its name, from app_builds.');
const sourceArg = z.string().optional().describe('The app, by its bundle ID, when the workspace has more than one app.');

type TestFlight = NonNullable<AppStoreProvider['testflight']>;

/**
 * The provider, its TestFlight and the group named, or why not.
 * @param orgId - The workspace.
 * @param source - The source named, if any.
 * @param group - The group's id or name.
 */
async function testflightFor(orgId: string, source: string | undefined, group: string): Promise<{ provider: AppStoreProvider; testflight: TestFlight; group: AscBetaGroup }> {
  const { appStoreProviderFor } = await import('@/services/appStores/provider');
  const provider = await appStoreProviderFor(orgId, { sourceSlug: source ?? null });
  if (!provider.testflight || !provider.testGroups) {
    throw new Error(`${provider.vendor} has no TestFlight; its testers belong to a track and are managed in its console.`);
  }
  const groups = await provider.testGroups();
  const wanted = group.trim().toLowerCase();
  const found = groups.find(g => g.id === group.trim()) ?? groups.find(g => g.name.toLowerCase() === wanted);
  if (!found) {
    throw new Error(`No TestFlight group ${group} for ${provider.app.identifier}. Groups: ${groups.map(g => g.name).join(', ') || 'none'}.`);
  }
  return { provider, testflight: provider.testflight, group: found };
}

function groupWord(group: AscBetaGroup): string {
  return `${group.name} (${group.internal ? 'internal' : 'external'})`;
}

const addBuildInput = z.object({
  build: z.string().trim().min(1).max(200).describe('The build\'s id, from app_builds.'),
  group: groupArg,
  source: sourceArg,
});

export const testflightAddBuildAction: Action<typeof addBuildInput> = {
  id: TESTFLIGHT_ADD_BUILD_ACTION_ID,
  name: 'Add a build to a TestFlight group',
  description: 'App Store only: put a build (id from app_builds) in front of a TestFlight group (by id or name), so its testers can install it. An external group may also need the build through Apple\'s beta review. Undo takes the build back out of the group.',
  inputSchema: addBuildInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: ['app-store-connect'],
  dedupKeyFor: input => `${TESTFLIGHT_ADD_BUILD_ACTION_ID}:${input.source ?? ''}:${input.build.trim()}:${input.group.trim().toLowerCase()}`,
  async precheck(ctx, input) {
    try {
      const { provider } = await testflightFor(ctx.orgId, input.source, input.group);
      const builds = await provider.builds();
      return builds.some(b => b.id === input.build.trim()) ? undefined : `No build ${input.build} among ${provider.app.identifier}'s recent builds. Read app_builds for the ids.`;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, input): Promise<ReviewCard> {
    let group: AscBetaGroup | null = null;
    let label = input.build;
    let appName: string | null = null;
    try {
      const found = await testflightFor(ctx.orgId, input.source, input.group);
      group = found.group;
      appName = found.provider.app.name ?? found.provider.app.identifier;
      const build = (await found.provider.builds()).find(b => b.id === input.build.trim());
      if (build) {
        label = `${build.version ?? ''} (${build.build})`.trim();
      }
    } catch {
      // The card still reads with the ids alone.
    }
    return {
      title: `Give TestFlight group ${group?.name ?? input.group} build ${label}`,
      system: 'TestFlight',
      headline: `Approving lets ${group ? groupWord(group) : input.group} install ${appName ?? 'the app'} build ${label} from TestFlight. Undo takes it back out of the group.`,
      badges: [{ label: 'TestFlight' }, { label: 'Undo takes it back' }],
      fields: [
        ...(appName ? [{ label: 'App', value: appName }] : []),
        { label: 'Build', value: label },
        { label: 'Group', value: group ? groupWord(group) : input.group },
      ],
      nextAction: 'Approving adds the build to the group now.',
      verbs: { approve: 'Add build', reject: 'Decline' },
    };
  },
  async execute(ctx, input) {
    const { provider, testflight, group } = await testflightFor(ctx.orgId, input.source, input.group);
    await testflight.groupBuild(group.id, input.build.trim(), true);
    return { added: true, source: appHandle(provider.store, provider.app.identifier), build: input.build.trim(), groupId: group.id, line: `Added build ${input.build.trim()} to TestFlight group ${group.name}.` };
  },
  async undo(ctx, input, result) {
    const groupId = typeof result?.groupId === 'string' ? result.groupId : input.group;
    const { testflight, group } = await testflightFor(ctx.orgId, typeof result?.source === 'string' ? result.source : input.source, groupId);
    await testflight.groupBuild(group.id, input.build.trim(), false);
    return { restored: true, line: `Took build ${input.build.trim()} out of TestFlight group ${group.name}.` };
  },
};

const inviteInput = z.object({
  email: z.string().trim().email().max(320).describe('The tester\'s email address; TestFlight\'s invitation goes there.'),
  first_name: z.string().trim().max(100).optional(),
  last_name: z.string().trim().max(100).optional(),
  group: groupArg,
  source: sourceArg,
});

export const testflightInviteAction: Action<typeof inviteInput> = {
  id: TESTFLIGHT_INVITE_ACTION_ID,
  name: 'Invite a TestFlight tester',
  description: 'App Store only: invite a person by email to a TestFlight group (by id or name). Apple emails a new tester an invitation; someone who already tests another app of the account is added to the group. Undo takes them back out of the group.',
  inputSchema: inviteInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: ['app-store-connect'],
  dedupKeyFor: input => `${TESTFLIGHT_INVITE_ACTION_ID}:${input.source ?? ''}:${input.email.trim().toLowerCase()}:${input.group.trim().toLowerCase()}`,
  async precheck(ctx, input) {
    try {
      await testflightFor(ctx.orgId, input.source, input.group);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, input): Promise<ReviewCard> {
    let group: AscBetaGroup | null = null;
    let appName: string | null = null;
    try {
      const found = await testflightFor(ctx.orgId, input.source, input.group);
      group = found.group;
      appName = found.provider.app.name ?? found.provider.app.identifier;
    } catch {
      // The card still reads with the group's name as typed.
    }
    const who = [input.first_name, input.last_name].filter(Boolean).join(' ');
    return {
      title: `Invite ${who || input.email} to TestFlight`,
      system: 'TestFlight',
      headline: `Approving invites ${input.email} to test ${appName ?? 'the app'} in ${group ? groupWord(group) : input.group}; Apple emails them. Undo takes them back out of the group.`,
      badges: [{ label: 'TestFlight' }, { label: 'Emails them' }],
      fields: [
        ...(appName ? [{ label: 'App', value: appName }] : []),
        { label: 'Tester', value: who ? `${who} <${input.email}>` : input.email },
        { label: 'Group', value: group ? groupWord(group) : input.group },
      ],
      nextAction: 'Approving sends the invitation now.',
      verbs: { approve: 'Invite', reject: 'Decline' },
    };
  },
  async execute(ctx, input) {
    const { provider, testflight, group } = await testflightFor(ctx.orgId, input.source, input.group);
    const { testerId, existing } = await testflight.invite(group.id, { email: input.email.trim(), firstName: input.first_name, lastName: input.last_name });
    return { invited: true, source: appHandle(provider.store, provider.app.identifier), testerId, groupId: group.id, existing, line: existing ? `Added ${input.email.trim()}, already a tester, to TestFlight group ${group.name}.` : `Invited ${input.email.trim()} to TestFlight group ${group.name}.` };
  },
  async undo(ctx, input, result) {
    const testerId = typeof result?.testerId === 'string' ? result.testerId : null;
    if (!testerId) {
      return { restored: false, note: 'This run recorded no tester to take back out.' };
    }
    const groupId = typeof result?.groupId === 'string' ? result.groupId : input.group;
    const { testflight, group } = await testflightFor(ctx.orgId, typeof result?.source === 'string' ? result.source : input.source, groupId);
    await testflight.removeTester(group.id, testerId);
    return { restored: true, line: `Took ${input.email.trim()} out of TestFlight group ${group.name}. An invitation already emailed cannot be unsent; it no longer lets them in.` };
  },
};
