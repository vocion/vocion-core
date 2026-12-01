/**
 * The app store family's live reads: an app on the App Store or Google Play,
 * in one shape whichever store answers.
 *
 *   app_releases  where each version or track release stands: in review,
 *                 waiting to be released, rolling out (and how far), halted,
 *                 live, with its builds and "What's New".
 *   app_builds    the uploaded builds, newest first, with their TestFlight
 *                 states and groups (App Store) or the tracks each is on
 *                 (Google Play).
 *   app_sales     downloads, re-downloads, updates and uninstalls by day,
 *                 proceeds by currency, and star ratings.
 *   app_stability crashes and stability: Play's daily crash and ANR rates,
 *                 error issues and anomalies; the App Store's diagnostics for
 *                 the latest build and the crashes TestFlight testers sent.
 *
 * Reviews are not here: the sync files them, and `search_knowledge` /
 * `query_state` read them with their rating and reply as filters. Present for
 * any agent whose `connectorSources` include an app store source, and only
 * over those sources. With no source named, a read answers for each app the
 * agent holds, so "is 1.4 out on both stores" is one call.
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import type { RuntimeContext } from '../types';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { familyInScope, familySourceSlugs } from '@/libs/connectors/families';

export const APP_RELEASES_TOOL = 'app_releases';
export const APP_BUILDS_TOOL = 'app_builds';
export const APP_STABILITY_TOOL = 'app_stability';
export const APP_SALES_TOOL = 'app_sales';

export function appStoreTools(ctx: RuntimeContext): StructuredToolInterface[] {
  if (!familyInScope(ctx, 'apps')) {
    return [];
  }
  return [releasesTool(ctx), buildsTool(ctx), stabilityTool(ctx), salesTool(ctx)];
}

const sourceArg = z.string().optional().describe('One app, by its bundle ID or package name (the identifier each result carries); leave out to read every app this agent holds.');

/**
 * Each app in reach (a source can read several: an app and its dev build),
 * read with `read`; an app that cannot be read says why in its own entry, and
 * the others still answer.
 * @param ctx - The turn.
 * @param source - The one app asked for (bundle ID, package name or source), if any.
 * @param read - What to read from each.
 */
async function eachApp(ctx: RuntimeContext, source: string | undefined, read: (p: AppStoreProvider) => Promise<Record<string, unknown>>): Promise<string> {
  try {
    const { appStoreProvidersFor } = await import('@/services/appStores/provider');
    const reached = await appStoreProvidersFor(ctx.orgId, { sourceSlug: source ?? null, slugs: familySourceSlugs(ctx, 'apps') });
    const apps = await Promise.all(reached.map(async (entry) => {
      if ('error' in entry) {
        return { source: entry.slug, identifier: entry.app, ok: false, error: entry.error };
      }
      const p = entry.provider;
      try {
        return { source: p.source.slug, ok: true, store: p.vendor, app: p.app.name ?? p.app.identifier, identifier: p.app.identifier, ...await read(p) };
      } catch (err) {
        return { source: p.source.slug, ok: false, store: p.vendor, app: p.app.name ?? p.app.identifier, error: err instanceof Error ? err.message : String(err) };
      }
    }));
    return JSON.stringify({ ok: apps.some(a => a.ok), apps });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function releasesTool(ctx: RuntimeContext): StructuredToolInterface {
  return tool(
    async args => eachApp(ctx, args.source, async p => ({ releases: (await p.releases()).slice(0, args.limit ?? 10) })),
    {
      name: APP_RELEASES_TOOL,
      description: 'Where each release of the connected apps stands, live from App Store Connect and Google Play. state is the same word on both stores: live, rolling_out (rollout.fraction on Google Play, rollout.day of 7 on the App Store), paused, halted, pending_release (approved, waiting to be released), in_review, waiting_for_review, preparing, rejected, draft or replaced; storeState is the store\'s own word. Each release lists its builds and its "What\'s New" by language. App Store: one entry per version, newest first. Google Play: one entry per release on each track (internal, alpha, beta, production or custom).',
      schema: z.object({
        source: sourceArg,
        limit: z.number().int().min(1).max(50).optional().describe('Most releases per app (default 10).'),
      }),
    },
  );
}

function buildsTool(ctx: RuntimeContext): StructuredToolInterface {
  return tool(
    async args => eachApp(ctx, args.source, async (p) => {
      const [builds, groups] = await Promise.all([p.builds(), p.testGroups ? p.testGroups() : Promise.resolve(null)]);
      return { builds: builds.slice(0, args.limit ?? 20), ...(groups ? { testflightGroups: groups } : {}) };
    }),
    {
      name: APP_BUILDS_TOOL,
      description: 'The uploaded builds of the connected apps, newest first, live. App Store: each build\'s version and build number, upload date, processing state (VALID once usable), whether it expired, and its TestFlight internal and external states, plus the TestFlight groups. Google Play: each app bundle\'s version code and the tracks it is on.',
      schema: z.object({
        source: sourceArg,
        limit: z.number().int().min(1).max(100).optional().describe('Most builds per app (default 20).'),
      }),
    },
  );
}

function stabilityTool(ctx: RuntimeContext): StructuredToolInterface {
  return tool(
    async args => eachApp(ctx, args.source, async p => ({ ...await p.stability({ days: args.days ?? 28, byVersion: args.by_version ?? false }) })),
    {
      name: APP_STABILITY_TOOL,
      description: 'How stable the connected apps are, live. Google Play (Android vitals): daily crash and ANR rates as shares of daily users (rate, and userPerceivedRate, which Play\'s bad-behaviour thresholds use), per version when by_version, plus the top error issues (cause, location, reports, users, first and last version, a Play Console link) and the anomalies Play detected. App Store: Xcode\'s diagnostics for the latest processed build (hangs, disk writes, slow launches, each a signature with its share of reports) and the crashes TestFlight testers sent with their comments. A part a store would not give says why in unread.',
      schema: z.object({
        source: sourceArg,
        days: z.number().int().min(1).max(90).optional().describe('Google Play: how many days of rates, ending at the latest Play has (default 28).'),
        by_version: z.boolean().optional().describe('Google Play: one rate row per version code per day (default the whole app).'),
      }),
    },
  );
}

function salesTool(ctx: RuntimeContext): StructuredToolInterface {
  return tool(
    async args => eachApp(ctx, args.source, async p => ({ ...await p.sales({ days: args.days ?? 30, storefront: args.storefront ?? 'us' }) })),
    {
      name: APP_SALES_TOOL,
      description: 'Downloads, revenue and ratings of the connected apps, by day, ending yesterday. App Store (from Apple\'s daily sales reports, needing the credential\'s vendor number; at most the last 31 days): first-time downloads, re-downloads, updates, in-app purchase units and proceeds by currency; ratings from Apple\'s public lookup for one storefront, all-time and for the current version. Google Play (from the reports bucket on the credential; a few days behind): user installs, uninstalls, updates and active devices by day, the average rating by day, and earnings by currency for closed months. A count the store does not give is null, never 0, and a part a store would not give says why in unread.',
      schema: z.object({
        source: sourceArg,
        days: z.number().int().min(1).max(90).optional().describe('How many days, ending yesterday (default 30; the App Store reads at most 31).'),
        storefront: z.string().regex(/^[a-z]{2}$/i).optional().describe('App Store: the storefront\'s ratings to read, a two-letter country code (default us).'),
      }),
    },
  );
}
