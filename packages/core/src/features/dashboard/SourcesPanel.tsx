'use client';

import type { Ref } from 'react';
import type { ConnectInfo } from './ConnectByLogin';
import type { ConnectorTile, ScopeProject, Source } from './connectors/connectorRows';
import type { ConnectOutcome } from './connectOutcome';
import type { FirstSyncWatch, SavedSource, SyncOutcome } from './firstSyncWatch';
import type { EditableCredentialField } from '@/features/api-tokens/StoredCredentialEdit';
import type { StoredValuesLoad } from '@/features/api-tokens/storedCredentialValues';
import type { ConfigField, ConfigFieldOption, ConfigFieldValue } from '@/libs/sources/configFields';
import type { ConnectionsOverview } from '@/services/connect/connectionsOverview';
import {
  CheckCircle2,
  CircleAlert,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Pencil,
  Plug,
  RefreshCw,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { firstSentence, IntegrationLogo } from '@/components/patterns';
import { buttonVariants } from '@/components/ui/buttonVariants';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { HowItsAuthored } from '@/components/ui/how-its-authored';
import { Notice } from '@/components/ui/notice';
import { toast } from '@/components/ui/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { StoredCredentialShow } from '@/features/api-tokens/CredentialReveal';
import { StoredCredentialEditFields, StoredValuesStatus } from '@/features/api-tokens/StoredCredentialEdit';
import { changedCredentialFields, useStoredCredentialValues } from '@/features/api-tokens/storedCredentialValues';
import { keptSignInSpecFor } from '@/libs/browser/keptSignIn';
import { connectStartHref, returnUrl, safeReturnPath } from '@/libs/connect/returnTo';
import {
  buildConfigFromFields,
  configFieldsFor,
  describeMissingFields,
  fieldValuesFromConfig,
  initialFieldValues,
  splitListInput,
} from '@/libs/sources/configFields';
import { withArticle } from '@/utils/withArticle';
import { addConnectorWithCredential, ConnectCredential, credentialInputsFor, failedAttempts, initialCredentialDraft, invalidCredentialLabels, missingCredentialLabels } from './ConnectByLogin';
import { connectorIcon } from './connectors/connectorIcon';
import { ConnectorList } from './connectors/ConnectorList';
import { buildConnections, catalogEntries, connectorSlugFor } from './connectors/connectorRows';
import { ConnectScopeContext, ConnectScopePicker, keepConnectProject, keptConnectProject, useConnectScope } from './connectors/connectScope';
import { GoogleAdsAccountPicker } from './connectors/GoogleAdsAccountPicker';
import { KeptSignInSection, SignInAgainDialog, uploadSessionFile } from './connectors/KeptSignIn';
import { connectOutcomeMessage, readConnectOutcome } from './connectOutcome';
import { firstSyncNotice, firstSyncRunOf, firstSyncWatchAfter, firstSyncWatchAfterSave, withoutStartedNotice, withStartedNoticeExpired } from './firstSyncWatch';

/** How often to re-read the list while a sync is running somewhere. */
const RUNNING_SYNC_POLL_MS = 5000;
/** How long the list keeps checking for a just-saved source's first run to show up. */
const FIRST_SYNC_WAIT_MS = 2 * 60 * 1000;

/** The counts a sync run returns. Mirrors SyncResult on the server. */
type SyncResult = {
  created: number;
  updated: number;
  unchanged: number;
  tombstoned: number;
  errors: number;
  firstError: string | null;
};

/**
 * Turn a sync run's counts into one plain sentence.
 *
 * The counts are the only thing that says a run did nothing useful — a sync
 * that fetched 43 documents and failed to save all 43 still answers 200, and
 * the panel would otherwise show an unchanged document count and no reason.
 * @param result - Counts the sync route returned, if it returned any.
 */
export function describeSyncResult(result: SyncResult | undefined): SyncOutcome {
  if (!result) {
    return { message: 'Sync finished, but the server did not say what it did.', hadErrors: true };
  }
  const saved = result.created + result.updated;
  const parts: string[] = [];
  if (result.created > 0) {
    parts.push(`${result.created} added`);
  }
  if (result.updated > 0) {
    parts.push(`${result.updated} updated`);
  }
  if (result.unchanged > 0) {
    parts.push(`${result.unchanged} unchanged`);
  }
  if (result.tombstoned > 0) {
    parts.push(`${result.tombstoned} removed`);
  }
  const summary = parts.length > 0 ? parts.join(', ') : 'nothing changed';
  if (result.errors === 0) {
    return { message: `Sync finished: ${summary}.`, hadErrors: false };
  }
  const reason = result.firstError ? ` First failure: ${result.firstError}` : '';
  return {
    message: `Sync finished with ${result.errors} document(s) it could not save (${saved} saved, ${summary}).${reason}`,
    hadErrors: true,
  };
}

/** How long a disconnected connection waits for Undo before it is deleted. */
const UNDO_MS = 8000;

/** What the page renders with before the server has said anything more. */
const NO_OVERVIEW: Pick<ConnectionsOverview, 'recommended' | 'usedBy' | 'unavailable'> = { recommended: [], usedBy: {}, unavailable: [] };

export function SourcesPanel({ connectInfo = {}, timeZone, overview = NO_OVERVIEW, isAdmin = true }: {
  /** Per connector: the login in this workspace and the last failed attempt, from the server. */
  connectInfo?: Record<string, ConnectInfo>;
  /** IANA zone for dates; the browser's by default. */
  timeZone?: string;
  /** Recommendations, who uses what, and what this server cannot connect (`connectionsOverview`). */
  overview?: Pick<ConnectionsOverview, 'recommended' | 'usedBy' | 'unavailable'>;
  /** Only an admin is offered anything to connect or change. */
  isAdmin?: boolean;
}) {
  const t = useTranslations('Connectors');
  const [sources, setSources] = useState<Source[]>([]);
  const [connectors, setConnectors] = useState<ConnectorTile[]>([]);
  const [loading, setLoading] = useState(true);
  const [addingKind, setAddingKind] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [connectingSource, setConnectingSource] = useState<Source | null>(null);
  const [signingInSource, setSigningInSource] = useState<Source | null>(null);
  const [testingSource, setTestingSource] = useState<Source | null>(null);
  const [editingSource, setEditingSource] = useState<Source | null>(null);
  // Connections disconnected in this tab whose delete waits out its Undo.
  const [disconnecting, setDisconnecting] = useState<Set<number>>(() => new Set());
  const pendingDeletes = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const [error, setError] = useState<string | null>(null);
  const [syncOutcome, setSyncOutcome] = useState<SyncOutcome | null>(null);
  // What a vendor connect came back with, read once off the URL the callback
  // sent the person to (`?connect=ok|error&reason=…&source=…`) and then
  // cleared from the address bar so a reload does not repeat it.
  const [connectOutcome, setConnectOutcome] = useState<ConnectOutcome | null>(null);
  // Where a chat connect card started (`?returnTo=`), so connecting lands back
  // in the conversation instead of staying here (#1080).
  const [returnTo, setReturnTo] = useState<string | null>(null);
  // `?paste=1` opens the add form with the first credential input focused.
  const [pasteFirst, setPasteFirst] = useState(false);
  // Whose a new connection is: the whole workspace's, or one Project's
  // (`connectScope.tsx`). `?project=<id>` ("Connect for this project") sets
  // it, and it is kept in the tab so a vendor's login round trip keeps it.
  const [projects, setProjects] = useState<ScopeProject[]>([]);
  const [connectProject, setConnectProjectState] = useState<number | null>(null);
  const setConnectProject = useCallback((projectId: number | null) => {
    setConnectProjectState(projectId);
    keepConnectProject(projectId);
  }, []);
  const connectScope = useMemo(() => ({ projects, projectId: connectProject, setProjectId: setConnectProject }), [projects, connectProject, setConnectProject]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // Named by the link, else kept from before a vendor's login this visit is the return of.
    const askedProject = Number(params.get('project') ?? '');
    const returning = params.has('connect') || params.has('add');
    const forProject = Number.isInteger(askedProject) && askedProject > 0 ? askedProject : returning ? keptConnectProject() : null;
    setConnectProject(forProject);
    const back = safeReturnPath(params.get('returnTo'));
    if (back) {
      setReturnTo(back);
    }
    const add = params.get('add');
    if (add) {
      setAddingKind(add);
    }
    const pasteRequested = params.get('paste') === '1';
    if (pasteRequested) {
      setPasteFirst(true);
    }
    const outcome = readConnectOutcome(window.location.search);
    if (!outcome && !add && !back && !pasteRequested && !params.has('project')) {
      return;
    }
    if (outcome) {
      setConnectOutcome(outcome);
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('add');
    url.searchParams.delete('returnTo');
    url.searchParams.delete('connect');
    url.searchParams.delete('reason');
    url.searchParams.delete('source');
    url.searchParams.delete('connector');
    url.searchParams.delete('paste');
    url.searchParams.delete('project');
    window.history.replaceState(null, '', url.toString());
  }, [setConnectProject]);

  const refresh = useCallback(async (): Promise<Source[]> => {
    setLoading(true);
    try {
      const res = await fetch('/rpc/sources');
      const data = await res.json();
      setSources(data.sources ?? []);
      setConnectors(data.connectors ?? []);
      setProjects(data.projects ?? []);
      return data.sources ?? [];
    } finally {
      setLoading(false);
    }
  }, []);

  /** Re-read the list without blanking the page — used by the while-syncing poll. */
  const refreshQuietly = useCallback(async () => {
    const res = await fetch('/rpc/sources');
    const data = await res.json();
    setSources(data.sources ?? []);
    setConnectors(data.connectors ?? []);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A run in another tab (or one still going after a reload) finishes without
  // this tab doing anything, so poll while one is in flight — and only while,
  // since an idle Sources page has nothing to watch for.
  const someoneIsSyncing = sources.some(source => source.sync?.status === 'running');
  // A just-saved source's first sync starts in the background, so its run may
  // not exist yet when the list reloads after the save. Keep checking until it
  // shows up (then the running poll above takes over) or for two minutes, and
  // take the "started" notice down once the run ends (`firstSyncWatch.ts`).
  const [firstSyncWatch, setFirstSyncWatch] = useState<FirstSyncWatch>('off');
  const [firstSyncSourceId, setFirstSyncSourceId] = useState<number | null>(null);
  const firstSyncRunStatus = firstSyncRunOf(sources, firstSyncSourceId);
  const keepPolling = someoneIsSyncing || firstSyncWatch === 'waiting';
  useEffect(() => {
    if (!keepPolling) {
      return;
    }
    const timer = setInterval(() => {
      void refreshQuietly();
    }, RUNNING_SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [keepPolling, refreshQuietly]);
  useEffect(() => {
    const next = firstSyncWatchAfter(firstSyncWatch, firstSyncRunStatus);
    if (next === firstSyncWatch) {
      return;
    }
    setFirstSyncWatch(next);
    if (next === 'off') {
      setSyncOutcome(withoutStartedNotice);
    }
  }, [firstSyncWatch, firstSyncRunStatus]);
  useEffect(() => {
    if (firstSyncWatch !== 'waiting') {
      return;
    }
    const timer = setTimeout(stopWaitingForFirstSync, FIRST_SYNC_WAIT_MS, setFirstSyncWatch, setSyncOutcome);
    return () => clearTimeout(timer);
  }, [firstSyncWatch]);

  const visibleSources = useMemo(() => sources.filter(s => !disconnecting.has(s.id)), [sources, disconnecting]);
  const connections = useMemo(() => buildConnections(connectors, visibleSources), [connectors, visibleSources]);
  const catalog = useMemo(() => catalogEntries(connectors, visibleSources, { unavailable: overview.unavailable, isAdmin }), [connectors, visibleSources, overview.unavailable, isAdmin]);

  // A disconnect deletes for real once its Undo has lapsed, or when the page
  // goes away first (keepalive, so the request outlives the tab).
  useEffect(() => {
    const pending = pendingDeletes.current;
    const flush = () => {
      for (const [id, timer] of pending) {
        clearTimeout(timer);
        void fetch(`/rpc/sources/${id}`, { method: 'DELETE', keepalive: true });
      }
      pending.clear();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  const handleDisconnect = useCallback((source: Source) => {
    const name = connectors.find(c => c.slug === connectorSlugFor(source))?.name ?? source.slug;
    setDisconnecting(current => new Set(current).add(source.id));
    const restore = () => setDisconnecting((current) => {
      const next = new Set(current);
      next.delete(source.id);
      return next;
    });
    const timer = setTimeout(async () => {
      pendingDeletes.current.delete(source.id);
      const failure = await deleteSourceById(source.id).catch((err: Error) => err.message);
      if (failure) {
        restore();
        setError(failure);
        return;
      }
      await refreshQuietly();
      restore();
    }, UNDO_MS);
    pendingDeletes.current.set(source.id, timer);
    toast.success(t('disconnected', { name }), {
      duration: UNDO_MS,
      action: {
        label: t('undo'),
        onClick: () => {
          clearTimeout(pendingDeletes.current.get(source.id));
          pendingDeletes.current.delete(source.id);
          restore();
        },
      },
    });
  }, [connectors, refreshQuietly, t]);

  const handlePause = useCallback(async (source: Source, paused: boolean) => {
    const name = connectors.find(c => c.slug === connectorSlugFor(source))?.name ?? source.slug;
    setError(null);
    try {
      const res = await fetch(`/rpc/sources/${source.id}/pause`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused }) });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? t('action_failed', { name }));
        return;
      }
      await refreshQuietly();
      toast.success(paused ? t('paused_toast', { name }) : t('resumed_toast', { name }));
    } catch {
      setError(t('action_failed', { name }));
    }
  }, [connectors, refreshQuietly, t]);

  const handleScope = useCallback(async (source: Source, projectId: number | null) => {
    const name = connectors.find(c => c.slug === connectorSlugFor(source))?.name ?? source.slug;
    setError(null);
    try {
      const res = await fetch(`/rpc/sources/${source.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? t('action_failed', { name }));
        return;
      }
      await refreshQuietly();
      toast.success(data.projectTitle ? t('scoped_toast', { name, project: data.projectTitle }) : t('scoped_workspace_toast', { name }));
    } catch {
      setError(t('action_failed', { name }));
    }
  }, [connectors, refreshQuietly, t]);

  const handleSync = useCallback(async (id: number) => {
    setSyncingId(id);
    setError(null);
    setSyncOutcome(null);
    try {
      const res = await fetch(`/rpc/sources/${id}/sync`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Sync failed');
      } else {
        // A sync that saved some documents and dropped others returns 200, so
        // without this the dropped ones are invisible and the source just looks
        // short. Always report what the run actually did.
        setSyncOutcome(describeSyncResult(data.result as SyncResult | undefined));
        await refresh();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSyncingId(null);
    }
  }, [refresh]);

  const connectProjectTitle = connectProject === null ? null : (projects.find(p => p.id === connectProject)?.title ?? null);
  return (
    <ConnectScopeContext value={connectScope}>
      <div className="flex flex-col gap-4">
        {connectProjectTitle
          ? (
              <Notice
                role="status"
                tone="info"
                action={(
                  <button type="button" onClick={() => setConnectProject(null)} className="text-xs underline-offset-2 hover:underline" data-testid="connect-for-workspace">
                    {t('connecting_for_workspace_instead')}
                  </button>
                )}
              >
                {t('connecting_for', { name: connectProjectTitle })}
              </Notice>
            )
          : null}
        {connectOutcome
          ? (
              <Notice
                role="status"
                tone={connectOutcome.ok ? 'pass' : 'fail'}
                action={(
                  <button type="button" onClick={() => setConnectOutcome(null)} className="text-xs underline-offset-2 hover:underline">
                    Dismiss
                  </button>
                )}
              >
                {connectOutcomeMessage({ ...connectOutcome, source: connectorNameFor(connectors, connectOutcome.source) })}
              </Notice>
            )
          : null}
        {error
          ? (
              <Notice tone="fail">{error}</Notice>
            )
          : null}

        {syncOutcome
          ? (
              <Notice tone={syncOutcome.hadErrors ? 'warn' : 'info'}>
                {syncOutcome.message}
              </Notice>
            )
          : null}

        {loading
          ? (
              <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading connectors…
              </div>
            )
          : (
              <ConnectorList
                connections={connections}
                catalog={catalog}
                recommended={overview.recommended}
                usedBy={overview.usedBy}
                isAdmin={isAdmin}
                syncingId={syncingId}
                lastAttempts={failedAttempts(connectInfo)}
                timeZone={timeZone}
                onConnectNew={slug => setAddingKind(slug)}
                onSync={s => void handleSync(s.id)}
                onTest={setTestingSource}
                onEdit={setEditingSource}
                onConnect={setConnectingSource}
                onSignIn={setSigningInSource}
                onPause={(s, paused) => void handlePause(s, paused)}
                onDisconnect={handleDisconnect}
                projects={projects}
                onScope={(s, projectId) => void handleScope(s, projectId)}
              />
            )}

        {addingKind
          ? (
              <AddSourceDialog
                kind={addingKind}
                connector={connectors.find(c => c.slug === addingKind) ?? null}
                connectInfo={connectInfo[addingKind]}
                pasteFirst={pasteFirst}
                onClose={() => setAddingKind(null)}
                onAdded={async (saved) => {
                  setAddingKind(null);
                  await refresh();
                  setSyncOutcome(firstSyncNotice(saved?.firstSync));
                  setFirstSyncSourceId(saved?.sourceId ?? null);
                  setFirstSyncWatch(firstSyncWatchAfterSave(saved?.firstSync));
                }}
              />
            )
          : null}
        {editingSource
          ? (
              <AddSourceDialog
                kind={connectorSlugFor(editingSource)}
                connector={connectors.find(c => c.slug === connectorSlugFor(editingSource)) ?? null}
                existing={editingSource}
                onClose={() => setEditingSource(null)}
                onAdded={async () => {
                  const editedId = editingSource.id;
                  setEditingSource(null);
                  await refresh();
                  // New settings, new picture: the saved edit already stopped any
                  // run reading the old config, so read the source again now
                  // rather than leaving stale documents until someone notices.
                  await handleSync(editedId);
                }}
              />
            )
          : null}
        {signingInSource && keptSignInSpecFor(connectorSlugFor(signingInSource))
          ? (
              <SignInAgainDialog
                source={signingInSource}
                spec={keptSignInSpecFor(connectorSlugFor(signingInSource))!}
                name={connectorNameFor(connectors, connectorSlugFor(signingInSource)) ?? signingInSource.slug}
                onClose={() => setSigningInSource(null)}
                onUploaded={() => void refresh()}
              />
            )
          : null}
        {testingSource
          ? <TestSourceDialog source={testingSource} onClose={() => setTestingSource(null)} />
          : null}
        {connectingSource
          ? (
              <ConnectCredentialDialog
                source={connectingSource}
                name={connectorNameFor(connectors, connectorSlugFor(connectingSource)) ?? connectingSource.slug}
                returnTo={returnTo}
                onClose={() => setConnectingSource(null)}
                onConnected={async () => {
                  setConnectingSource(null);
                  if (returnTo) {
                    window.location.assign(returnUrl('', { ok: true }, { source: connectingSource.slug, returnTo }));
                    return;
                  }
                  await refresh();
                }}
              />
            )
          : null}
      </div>
    </ConnectScopeContext>
  );
}

/* ------------------------------------------------------------------ */
/* Test connection — one affordance, every connector that can inspect. */
/* ------------------------------------------------------------------ */

/** One thing a test established. Mirrors `ConnectorCheck` on the server. */
type ConnectorCheck = {
  key: string;
  label: string;
  ok: boolean;
  detail: string | null;
};

/** The generic checklist a connector returns when it has no bespoke renderer. */
type ConnectorInspection = {
  reachable: boolean;
  authorized: boolean;
  checks: ConnectorCheck[];
  note: string | null;
  error: string | null;
};

/**
 * Whether a payload is the generic checklist shape. Strapi's richer inspection
 * flows through the same route and keeps its own renderer, so the page asks
 * rather than assumes.
 * @param value - Whatever the inspect route returned.
 */
function isConnectorInspection(value: unknown): value is ConnectorInspection {
  const candidate = value as ConnectorInspection | null;
  return typeof candidate === 'object'
    && candidate !== null
    && typeof candidate.reachable === 'boolean'
    && Array.isArray(candidate.checks);
}

/**
 * Run one connector's inspection. Returns the checklist, or the server's own
 * message — a refused input and an unreachable host both say something the
 * operator can act on, so neither is flattened into "test failed".
 * @param slug - Connector to inspect.
 * @param body - What to inspect with: typed values, or `{ sourceId }` to use
 *   the credential already in the vault.
 */
async function runInspection(
  slug: string,
  body: Record<string, unknown>,
): Promise<{ inspection: ConnectorInspection | null; error: string | null }> {
  try {
    const res = await fetch(`/rpc/connectors/${slug}/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      return { inspection: null, error: data.error ?? 'The test could not be run.' };
    }
    if (!isConnectorInspection(data.inspection)) {
      return { inspection: null, error: 'This connector reported something the page cannot show.' };
    }
    return { inspection: data.inspection, error: null };
  } catch (err) {
    return { inspection: null, error: (err as Error).message };
  }
}

/**
 * The checklist a test produced: one row per check, with what was observed.
 * @param props - Component props.
 * @param props.inspection - What the connector reported.
 */
function InspectionChecklist({ inspection }: { inspection: ConnectorInspection }) {
  return (
    <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
      <ul className="space-y-2">
        {inspection.checks.map(check => (
          <li key={check.key} className="flex items-start gap-2 text-sm">
            {check.ok
              ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-pass" />
              : <CircleAlert className="mt-0.5 size-4 shrink-0 text-warn" />}
            <span className="min-w-0">
              <span className="font-medium text-foreground/80">{check.label}</span>
              {check.detail
                ? <span className="mt-0.5 block text-xs text-muted-foreground">{check.detail}</span>
                : null}
            </span>
          </li>
        ))}
      </ul>
      {inspection.error
        ? <p className="text-xs text-destructive">{inspection.error}</p>
        : null}
      {inspection.note
        ? <p className="text-[11px] text-muted-foreground">{inspection.note}</p>
        : null}
    </div>
  );
}

/**
 * The Test connection button plus whatever it last reported.
 *
 * Generic on purpose: it appears for any connector declaring an `inspect`
 * hook, runs against the values as typed (or the vaulted credential, for a
 * source that is already connected), and saves nothing either way.
 * @param props - Component props.
 * @param props.slug - Connector to test.
 * @param props.note - What the test costs, shown before it is pressed.
 * @param props.disabled - True while the form has nothing to test with.
 * @param props.bodyFor - Builds the request body at press time, so it carries
 *   the values as they are then.
 */
function TestConnectionPanel({ slug, note, disabled, bodyFor }: {
  slug: string;
  note: string | null;
  disabled?: boolean;
  bodyFor: () => Record<string, unknown>;
}) {
  const [testing, setTesting] = useState(false);
  const [inspection, setInspection] = useState<ConnectorInspection | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const test = async () => {
    setTesting(true);
    setFailure(null);
    setInspection(null);
    const result = await runInspection(slug, bodyFor());
    setInspection(result.inspection);
    setFailure(result.error);
    setTesting(false);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={test}
          disabled={testing || disabled}
          className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors hover:bg-muted/50 disabled:opacity-50"
        >
          {testing ? <Loader2 className="size-3 animate-spin" /> : <Plug className="size-3" />}
          {testing ? 'Testing…' : 'Test connection'}
        </button>
        {note
          ? <span className="text-[11px] text-muted-foreground">{note}</span>
          : null}
      </div>
      {failure
        ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {failure}
            </div>
          )
        : null}
      {inspection ? <InspectionChecklist inspection={inspection} /> : null}
    </div>
  );
}

/**
 * One input on the credential form.
 *
 * The server's platform descriptor supplies these for every connector that
 * authenticates with a stored workspace credential. The fallback below covers
 * a connector with no descriptor — a plugin-registered one — where a single
 * token is the only reasonable guess.
 */
type CredField = { key: string; label: string; optional?: boolean };

/** What the form asks for when the server describes no fields for this connector. */
const UNDESCRIBED_CONNECTOR_FIELDS: { help: string; fields: CredField[] } = {
  help: 'Paste the connector access token.',
  fields: [{ key: 'token', label: 'Token' }],
};

/**
 * Whether a form field holds a secret and should therefore be masked.
 *
 * The platform descriptor says so outright when there is one. Without it —
 * every OAuth connector, whose fields come from this file's own table — every
 * value is a token, so masking everything is right.
 * @param platformFields - Field descriptions from the server, or null.
 * @param field - The field being rendered.
 * @param index - Its position, used to line up with the server's list.
 */
function isSecretField(
  platformFields: PlatformField[] | null,
  field: CredField,
  index: number,
): boolean {
  if (!platformFields) {
    return true;
  }
  const described = platformFields[index]?.name === field.key
    ? platformFields[index]
    : platformFields.find(candidate => candidate.name === field.key);
  return described?.secret ?? true;
}

/**
 * The non-empty values for `fields`, keyed by field name. Blank optional fields
 * are left out rather than sent as empty strings.
 * @param fields - The fields the form rendered.
 * @param values - What was typed into them.
 */
function collectCredentialValues(fields: CredField[], values: Record<string, string>): Record<string, string> {
  const collected: Record<string, string> = {};
  for (const field of fields) {
    const value = (values[field.key] ?? '').trim();
    if (value !== '') {
      collected[field.key] = value;
    }
  }
  return collected;
}

/**
 * A credential the workspace already holds for this connector's platform and
 * no other connector is using, as the picker shows it. Name and masked hint
 * only — nothing decrypted.
 */
type StoredCredentialOption = {
  id: string;
  name: string;
  keyHint: string | null;
  expiresAt: string | null;
  /** `login` for a provider login, which has no fields to edit or show. Absent from an older server. */
  obtainedVia?: 'paste' | 'login';
};

/** One input a platform's credential is made of, as the server describes it. */
type PlatformField = {
  name: string;
  label: string;
  shapeHint: string;
  secret: boolean;
  /** Whether the credential is complete without this value. */
  optional?: boolean;
  /** The sentence under the field's label, when the platform gives one. */
  help?: string | null;
};

/**
 * Which credential the dialog opens on.
 *
 * The one the connector already names, when the workspace is still offering
 * it — that is the answer needing no typing. When it is not offered, nothing
 * is preselected: a connector whose credential was revoked still names it, and
 * starting on it would show "nothing to change here" above a form with no
 * fields and a button that fails. Nothing preselected puts the fields on
 * screen, which is the only thing that fixes a revoked key.
 *
 * A connector naming nothing yet starts on the newest credential the
 * workspace holds, or on the empty form when it holds none.
 * @param linkedCredentialId - The credential this connector names, or null.
 * @param offered - The credentials the workspace is offering for this platform.
 */
export function initialCredentialChoice(
  linkedCredentialId: string | null,
  offered: StoredCredentialOption[],
): string | null {
  if (linkedCredentialId !== null) {
    const stillOffered = offered.some(option => option.id === linkedCredentialId);
    return stillOffered ? linkedCredentialId : null;
  }
  return offered[0]?.id ?? null;
}

/**
 * The inputs of a new credential, one per field; a required field must be
 * filled. Editing a stored credential uses `StoredCredentialEditFields`
 * instead, which opens with the stored values filled in.
 * @param props - Component props.
 * @param props.fields - The fields to render.
 * @param props.platformFields - The server's field descriptions, for which ones are secret.
 * @param props.values - What has been typed, by field name.
 * @param props.onChange - Called with a field name and its new text.
 */
function CredentialFieldInputs({ fields, platformFields, values, onChange }: {
  fields: CredField[];
  platformFields: PlatformField[] | null;
  values: Record<string, string>;
  onChange: (fieldName: string, value: string) => void;
}) {
  return (
    <>
      {fields.map((field, index) => (
        <label key={field.key} className="block">
          <span className="text-sm font-medium text-foreground/80">
            {field.label}
            {field.optional
              ? <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
              : null}
          </span>
          <input
          // A non-secret value — an instance URL, an account
          // email — stays readable while it is typed. Masking
          // it would only make a typo harder to see.
            type={isSecretField(platformFields, field, index) ? 'password' : 'text'}
            required={!field.optional}
            autoComplete="off"
            value={values[field.key] ?? ''}
            onChange={e => onChange(field.key, e.target.value)}
            placeholder={isSecretField(platformFields, field, index) ? '••••••••••••••••' : ''}
            className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-sm"
          />
        </label>
      ))}
    </>
  );
}

/**
 * A platform's paste guidance: its first sentence in view, the rest (scopes,
 * permission names) behind Details.
 * @param props
 * @param props.help - The platform's `helpText`.
 */
function HelpLine({ help }: { help: string }) {
  const first = firstSentence(help);
  const rest = help.slice(first.length).trim();
  return (
    <div className="text-xs text-muted-foreground">
      <p>{first}</p>
      {rest && (
        <HowItsAuthored label="Details">{rest}</HowItsAuthored>
      )}
    </div>
  );
}

/**
 * The credential dialog's Save button text, saying everything the click does:
 * saving an edit also connects this source to the credential.
 * @param usingStored - A stored credential is picked.
 * @param savingEdit - A field of the picked credential was changed.
 */
function submitLabelFor(usingStored: boolean, savingEdit: boolean): string {
  if (!usingStored) {
    return 'Save credential';
  }
  return savingEdit ? 'Save changes and connect' : 'Use this credential';
}

/**
 * The server's field descriptions as the shared edit inputs take them.
 * @param platformFields - The fields the server described.
 */
function editableFieldsOf(platformFields: PlatformField[]): EditableCredentialField[] {
  return platformFields.map(field => ({
    name: field.name,
    label: field.label,
    secret: field.secret,
    optional: field.optional === true,
    help: field.help ?? undefined,
  }));
}

/**
 * What the credential dialog shows under a picked stored credential: Show
 * values and Edit this credential, the edit form once Edit is clicked, or why
 * there is nothing to change.
 * @param props - Component props.
 * @param props.tokenId - The picked credential.
 * @param props.isLogin - The credential is a provider login, whose tokens are the provider's.
 * @param props.platformFields - The platform's fields, or null when they did not load, which offers neither Show nor Edit.
 * @param props.editing - The edit form is open.
 * @param props.storedLoad - Where loading the stored values for the edit has got to.
 * @param props.edits - The fields the admin touched, with their current text.
 * @param props.onEditChange - Called with a field name and its new text.
 * @param props.onStartEdit - Open the edit form.
 * @param props.onCancelEdit - Close the edit form, dropping its changes.
 * @param props.editButtonRef - Edit this credential, for the dialog to focus after Cancel edit.
 * @param props.cancelEditRef - Cancel edit, for the dialog to focus when the edit opens.
 */
function PickedCredentialSection({
  tokenId,
  isLogin,
  platformFields,
  editing,
  storedLoad,
  edits,
  onEditChange,
  onStartEdit,
  onCancelEdit,
  editButtonRef,
  cancelEditRef,
}: {
  tokenId: string | null;
  isLogin: boolean;
  platformFields: PlatformField[] | null;
  editing: boolean;
  storedLoad: StoredValuesLoad;
  edits: Record<string, string>;
  onEditChange: (fieldName: string, value: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  editButtonRef: Ref<HTMLButtonElement>;
  cancelEditRef: Ref<HTMLButtonElement>;
}) {
  if (tokenId === null) {
    return null;
  }
  if (isLogin) {
    return (
      <p className="text-xs text-muted-foreground">
        This credential is a login. It renews by logging in again, so there is nothing to change here.
      </p>
    );
  }
  if (platformFields === null) {
    return (
      <p className="text-xs text-muted-foreground">
        This connector uses the credential as it is.
      </p>
    );
  }
  if (!editing) {
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          This connector uses the credential as it is. Edit it to change or add a value.
        </p>
        <StoredCredentialShow
          key={tokenId}
          tokenId={tokenId}
          fields={platformFields.map(field => ({ name: field.name, label: field.label }))}
        />
        <button
          // Keyed apart from Cancel edit, which sits in the same place: React
          // would otherwise turn one button into the other under the
          // keyboard user's focus, renaming it silently. Focus moves to this
          // one on purpose instead, from the dialog's effect.
          key="start-edit"
          ref={editButtonRef}
          type="button"
          onClick={onStartEdit}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          <Pencil className="size-3" />
          Edit this credential
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-3" data-testid="stored-credential-edit">
      <StoredValuesStatus load={storedLoad} />
      {storedLoad.status === 'ready'
        ? (
            <StoredCredentialEditFields
              idPrefix={`stored-credential-${tokenId}`}
              fields={editableFieldsOf(platformFields)}
              loaded={storedLoad.values}
              edits={edits}
              onChange={onEditChange}
            />
          )
        : null}
      <button
        key="cancel-edit"
        ref={cancelEditRef}
        data-stored-edit-focus-holder=""
        type="button"
        onClick={onCancelEdit}
        className={buttonVariants({ variant: 'ghost', size: 'sm' })}
      >
        Cancel edit
      </button>
    </div>
  );
}

/**
 * The credential dialog: pick a credential the workspace already holds, or
 * supply one.
 *
 * The picker is the point. A workspace that saved its Jira key under API
 * credentials should not be asked for it a second time — and a key supplied
 * here becomes a workspace credential too, listed and rotatable alongside the
 * rest.
 *
 * Only credentials no other connector is using are offered. One credential
 * belongs to one connector, because a key is issued for the single instance or
 * account its connector talks to.
 *
 * The form's fields come from the server's platform descriptor when the
 * connector has one (that is how Strapi's instance URL and Jira's email get
 * asked for), and from this file's own table for the OAuth connectors, whose
 * grants are still per-install.
 *
 * A picked credential can be edited here too (Edit this credential): its
 * fields open with the stored values, read through the same logged reveal API
 * credentials uses (`StoredCredentialEdit.tsx`), and only the fields changed
 * are sent, so adding Zendesk's third-party live chat fields never asks for the OAuth
 * client secret again. Show values reads it through that reveal too. Neither
 * is offered when the field list did not load, since the fallback field names
 * are not the platform's and the server would refuse them. Only admins reach
 * this dialog (`ConnectorList` offers Connect to admins only), and the reveal
 * route refuses anyone else.
 * @param props - Component props.
 * @param props.source - The source being connected.
 * @param props.name
 * @param props.returnTo - Where the connect started in chat, when it did; the vendor flow lands there.
 * @param props.onClose - Called when the dialog is dismissed.
 * @param props.onConnected - Called after a credential is stored or picked.
 */
function ConnectCredentialDialog({ source, name, returnTo, onClose, onConnected }: {
  source: Source;
  /** The connector's name, for the title. */
  name: string;
  returnTo: string | null;
  onClose: () => void;
  onConnected: () => Promise<void> | void;
}) {
  const fallbackSpec = UNDESCRIBED_CONNECTOR_FIELDS;
  const [values, setValues] = useState<Record<string, string>>({});
  // The fields of the picked credential the admin touched while editing it.
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Save, and whether a refused save owes it focus: it was disabled while the
  // save ran, which dropped focus to the page, so the effect below puts it
  // back once Save is enabled again.
  const submitRef = useRef<HTMLButtonElement>(null);
  const returnFocusToSubmitRef = useRef(false);
  // Whether the error on screen came from a save that carried edits, refused
  // or failed on the way, which Cancel edit drops along with the edits.
  const refusedSaveCarriedEditsRef = useRef(false);
  useEffect(() => {
    if (!submitting && error !== null && returnFocusToSubmitRef.current) {
      returnFocusToSubmitRef.current = false;
      submitRef.current?.focus();
    }
  }, [submitting, error]);
  const [stored, setStored] = useState<StoredCredentialOption[]>([]);
  const [platformFields, setPlatformFields] = useState<PlatformField[] | null>(null);
  const [platformHelp, setPlatformHelp] = useState<string | null>(null);
  const [credentialName, setCredentialName] = useState('');
  // Null means "supply a new credential". An id means "use that stored one".
  const [pickedCredentialId, setPickedCredentialId] = useState<string | null>(null);
  // True while the picked credential's fields are open for editing.
  const [editingStored, setEditingStored] = useState(false);
  // "Edit this credential", and whether Cancel edit owes it focus: the button
  // comes back only on the render after the cancel, so the effect below
  // focuses it then.
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusToEditRef = useRef(false);
  // Cancel edit. Opening the edit removes the Edit button that had focus, and
  // the fields come only once the stored values load (the first then takes
  // focus), so until then Cancel edit holds it: a refused load leaves a
  // keyboard user on the one way out instead of at the top of the dialog.
  const cancelEditRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editingStored) {
      cancelEditRef.current?.focus();
      return;
    }
    if (returnFocusToEditRef.current) {
      returnFocusToEditRef.current = false;
      editButtonRef.current?.focus();
    }
  }, [editingStored]);
  // The vendor this connector can be authorized at with a click, when the
  // server says it has the app configured. Null means paste a key.
  const [connect, setConnect] = useState<ConnectOption | null>(null);
  // False for a platform with nothing to paste (QuickBooks logs in only):
  // the dialog then shows no inputs and no Save, never a form that can only fail.
  const [pasteable, setPasteable] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const loadStoredCredentials = async () => {
      try {
        const res = await fetch(`/rpc/sources/${source.id}/credentials`);
        const data = await res.json();
        if (cancelled || !res.ok) {
          return;
        }
        setStored(data.available ?? []);
        setPlatformFields(Array.isArray(data.fields) && data.fields.length > 0 ? data.fields : null);
        setPlatformHelp(data.helpText ?? null);
        setPasteable(!(typeof data.platform === 'string' && Array.isArray(data.fields) && data.fields.length === 0));
        setConnect(isConnectOption(data.connect) ? data.connect : null);
        setPickedCredentialId(initialCredentialChoice(
          typeof data.linkedCredentialId === 'string' ? data.linkedCredentialId : null,
          data.available ?? [],
        ));
      } catch (err) {
        // Not fatal: the form still works by supplying a credential, which is
        // exactly what it did before there was anything to pick.
        console.error('[ConnectCredentialDialog] could not load stored credentials', err);
      }
    };
    loadStoredCredentials();
    return () => {
      cancelled = true;
    };
  }, [source.id]);

  const fields: CredField[] = platformFields
    ? platformFields.map(field => ({ key: field.name, label: field.label, optional: field.optional === true }))
    : fallbackSpec.fields;
  const help = platformHelp ?? fallbackSpec.help;
  const usingStored = pickedCredentialId !== null;
  const complete = usingStored || fields.every(f => f.optional || (values[f.key] ?? '').trim() !== '');
  const pickedOption = stored.find(option => option.id === pickedCredentialId);
  // A login's tokens are the provider's: nothing to type over and nothing the
  // reveal route will show, so it gets neither button.
  const pickedIsPasted = pickedOption !== undefined && pickedOption.obtainedVia !== 'login';
  // Edit and Show need the platform's real field names: without them the
  // form's fallback names are not the platform's, and the server refuses them.
  const editable = pickedIsPasted && platformFields !== null;
  const storedLoad = useStoredCredentialValues(editingStored && editable ? pickedCredentialId : null);
  const editedValues = usingStored && editingStored && storedLoad.status === 'ready'
    ? changedCredentialFields(storedLoad.values, edits)
    : {};
  const savingEdit = Object.keys(editedValues).length > 0;

  /**
   * Pick another credential, or "add a new one". Starts the form over: values
   * typed against one credential must never be sent as an edit of another.
   * @param credentialId - The credential picked, or null for a new one.
   */
  const pick = (credentialId: string | null) => {
    setPickedCredentialId(credentialId);
    setEditingStored(false);
    setValues({});
    setEdits({});
    // A refusal named the last pick's save, not this one's.
    setError(null);
  };

  /**
   * Close the edit without saving, dropping every change made in it, and hand
   * focus back to the Edit button once it is on the page again.
   */
  const cancelEdit = () => {
    setEditingStored(false);
    setEdits({});
    // A refusal of the edit just dropped would name a save that no longer
    // exists. A refused link stays: the next Save links the same credential.
    if (refusedSaveCarriedEditsRef.current) {
      setError(null);
    }
    returnFocusToEditRef.current = true;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    returnFocusToSubmitRef.current = true;
    // Set before the request, so any error this save leaves on screen, a
    // refusal or a failed request alike, is marked for what it carried.
    refusedSaveCarriedEditsRef.current = usingStored && savingEdit;
    try {
      // Editing sends only the fields that changed (empty means clear); the
      // server keeps every other field.
      const body = usingStored
        ? (savingEdit ? { apiTokenId: pickedCredentialId, credentials: editedValues } : { apiTokenId: pickedCredentialId })
        : { credentials: collectCredentialValues(fields, values), credentialName: credentialName.trim() || undefined };
      const res = await fetch(`/rpc/sources/${source.id}/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Failed to store credential');
        return;
      }
      if (usingStored && savingEdit) {
        // The dialog closes on success; a changed credential says so, as the
        // API credentials screen's edit does.
        toast.success('Credential updated');
      }
      await onConnected();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl gap-0 overflow-y-auto p-0 sm:max-w-xl" showCloseButton={false}>
        <form onSubmit={submit}>
          <div className="flex items-center gap-2 border-b px-4 py-3">
            <KeyRound className="size-4 text-muted-foreground" />
            <DialogTitle className="font-display text-lg">
              {`Connect ${name}`}
            </DialogTitle>
          </div>
          <div className="space-y-4 p-4">
            {connect?.configured
              ? (
                  <div className="space-y-3">
                    <p className="text-sm text-muted-foreground">
                      Authorize Vocion at
                      {' '}
                      {connect.label}
                      {' '}
                      and the credential is stored for this source. Nothing to paste.
                    </p>
                    <a
                      href={connectStartHref({ provider: connect.provider, source: source.slug, returnTo })}
                      className={buttonVariants({ size: 'sm' })}
                    >
                      <KeyRound className="size-3" />
                      Connect with
                      {' '}
                      {connect.label}
                    </a>
                  </div>
                )
              : null}
            {connect && !connect.configured
              ? (
                  <div className="space-y-1 text-xs text-muted-foreground" data-testid="login-unavailable">
                    <p>
                      {`Signing in with ${connect.label} isn't set up on this server.`}
                      {pasteable ? ' Paste a key below instead.' : ''}
                    </p>
                    <HowItsAuthored label="Details">
                      {'It needs '}
                      <code>{connect.requiredEnv.join(', ')}</code>
                      {' on the server'}
                      {connect.bringYourOwnApp ? `, or ${withArticle(`${connect.label} login app`)} an admin saves on the Developers page` : ''}
                      .
                    </HowItsAuthored>
                  </div>
                )
              : null}
            {!connect?.configured && stored.length > 0
              ? (
                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium text-foreground/80">Credential</legend>
                    <p className="text-xs text-muted-foreground">
                      This workspace already stores credentials for this platform. Pick one, or add another.
                    </p>
                    {stored.map(option => (
                      <label key={option.id} className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
                        <input
                          type="radio"
                          name="credential-choice"
                          checked={pickedCredentialId === option.id}
                          onChange={() => pick(option.id)}
                        />
                        <span className="truncate font-medium">{option.name}</span>
                        {option.keyHint
                          ? <span className="font-mono text-xs text-muted-foreground">{option.keyHint}</span>
                          : null}
                      </label>
                    ))}
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
                      <input
                        type="radio"
                        name="credential-choice"
                        checked={pickedCredentialId === null}
                        onChange={() => pick(null)}
                      />
                      <span className="font-medium">Add a new credential</span>
                    </label>
                  </fieldset>
                )
              : null}
            {connect?.configured || !pasteable
              ? null
              : usingStored
                ? (
                    <PickedCredentialSection
                      tokenId={pickedCredentialId}
                      isLogin={!pickedIsPasted}
                      platformFields={editable ? platformFields : null}
                      editing={editingStored}
                      storedLoad={storedLoad}
                      edits={edits}
                      onEditChange={(fieldName, value) => setEdits(prev => ({ ...prev, [fieldName]: value }))}
                      onStartEdit={() => setEditingStored(true)}
                      onCancelEdit={cancelEdit}
                      editButtonRef={editButtonRef}
                      cancelEditRef={cancelEditRef}
                    />
                  )
                : (
                    <>
                      <HelpLine help={help} />
                      {platformFields
                        ? (
                            <label className="block">
                              <span className="text-sm font-medium text-foreground/80">Credential name</span>
                              <input
                                type="text"
                                value={credentialName}
                                onChange={e => setCredentialName(e.target.value)}
                                placeholder="e.g. Production"
                                className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                              />
                            </label>
                          )
                        : null}
                      <CredentialFieldInputs
                        fields={fields}
                        platformFields={platformFields}
                        values={values}
                        onChange={(fieldName, value) => setValues(prev => ({ ...prev, [fieldName]: value }))}
                      />
                      {/* Test before Save, deliberately: the values as typed are
                        checked against the real service and nothing is stored,
                        so a bad key never becomes a connected-looking source. */}
                      {source.inspectable
                        ? (
                            <TestConnectionPanel
                              slug={connectorSlugFor(source)}
                              note={source.inspectNote}
                              disabled={!complete}
                              bodyFor={() => ({
                                config: source.config ?? {},
                                credentials: collectCredentialValues(fields, values),
                              })}
                            />
                          )
                        : null}
                    </>
                  )}
            {error
              ? (
                  <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                    {error}
                  </div>
                )
              : null}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
            <button type="button" onClick={onClose} className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              Cancel
            </button>
            {connect?.configured || (!pasteable && !usingStored)
              ? null
              : (
                  <button
                    ref={submitRef}
                    type="submit"
                    disabled={submitting || !complete}
                    className={buttonVariants({ size: 'sm' })}
                  >
                    {submitting ? <Loader2 className="size-3 animate-spin" /> : <KeyRound className="size-3" />}
                    {submitLabelFor(usingStored, savingEdit)}
                  </button>
                )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Sentence for a credential that exists but cannot be used.
 * @param reason - Why it cannot be used.
 */
/**
 * Re-test a source that is already connected, on the credential in the vault.
 *
 * The point is that nothing is re-pasted: after a key rotation or a plan
 * change, prod is verified again from the source's own row.
 * @param props - Component props.
 * @param props.source - The source to test.
 * @param props.onClose - Called when the dialog is dismissed.
 */
function TestSourceDialog({ source, onClose }: { source: Source; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      <DialogContent className="max-w-xl gap-0 p-0 sm:max-w-xl" showCloseButton={false}>
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <Plug className="size-4 text-muted-foreground" />
          <DialogTitle className="font-display text-lg">
            Test
            {' '}
            {source.slug}
          </DialogTitle>
        </div>
        <div className="space-y-3 p-4">
          <p className="text-xs text-muted-foreground">
            Runs against the credential already stored for this source — nothing to paste, and nothing is saved.
          </p>
          <TestConnectionPanel
            slug={connectorSlugFor(source)}
            note={source.inspectNote}
            bodyFor={() => ({ sourceId: source.id })}
          />
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
          <button type="button" onClick={onClose} className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
            Close
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Split a typed collection list into the array the Strapi connector's config
 * schema wants. Commas and newlines both separate, so a pasted list works, and
 * blanks from a trailing comma are dropped rather than failing validation.
 * @param raw
 */
export function parseStrapiCollections(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);
}

/**
 * The first sync's watch ran out with no run in sight: stop polling, and turn
 * the "started" notice into a nudge to press Sync now.
 * @param setWatch - The panel's watch setter.
 * @param setOutcome - The panel's notice setter.
 */
function stopWaitingForFirstSync(
  setWatch: (watch: FirstSyncWatch) => void,
  setOutcome: (update: (outcome: SyncOutcome | null) => SyncOutcome | null) => void,
): void {
  setWatch('off');
  setOutcome(withStartedNoticeExpired);
}

/**
 * POST a new source row, reporting the new id so a caller can keep working with
 * it — storing a token, say. `error` carries the server's message on failure.
 * @param kind - Connector slug.
 * @param configJson - The connector's own config blob.
 * @param startSyncing - False when a credential is stored next, so the first sync waits for it.
 * @param projectId - The Project the connection is for, or null for the whole workspace.
 */
async function createSourceReturningId(
  kind: string,
  configJson: Record<string, unknown>,
  startSyncing = true,
  projectId: number | null = null,
): Promise<{ id: number | null; error: string | null; firstSync: string | null }> {
  const res = await fetch('/rpc/sources', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, configJson, startSyncing, ...(projectId === null ? {} : { projectId }) }),
  });
  const data = await res.json();
  if (!res.ok) {
    return { id: null, error: data.error ?? 'Failed to create connector', firstSync: null };
  }
  const newId = data.source?.id;
  return { id: typeof newId === 'number' ? newId : null, error: null, firstSync: typeof data.firstSync === 'string' ? data.firstSync : null };
}

/**
 * Start a new source's first sync once its credential is stored.
 * @param sourceId - The source.
 * @returns What the server reported, or `failed` when the request itself failed.
 */
async function startSyncingAfterCredential(sourceId: number): Promise<string> {
  // The source and its credential are saved by now, so a failure here only
  // means the page says to press Sync now: it must not throw the save away.
  try {
    const res = await fetch(`/rpc/sources/${sourceId}/start-syncing`, { method: 'POST' });
    const data = await res.json();
    return res.ok && typeof data.firstSync === 'string' ? data.firstSync : 'failed';
  } catch (error) {
    console.error('[SourcesPanel] could not start the new source syncing', { sourceId, error });
    return 'failed';
  }
}

/**
 * Save a connector that has no credential in its add form: an edit patches the
 * source, an add creates one.
 * @param input - What to save.
 * @param input.existing - The source being edited, or null when adding.
 * @param input.kind - Connector slug.
 * @param input.config - The connector's config blob.
 * @param input.projectId - The Project a new connection is for, or null for the whole workspace.
 * @returns The server's message on failure (null on success), the source, and a new one's `firstSync`.
 */
async function savePastedOrEdited(input: { existing: Source | null; kind: string; config: Record<string, unknown>; projectId: number | null }): Promise<{ error: string | null } & SavedSource> {
  if (input.existing) {
    return { error: await updateSourceConfig(input.existing.id, input.config), sourceId: input.existing.id, firstSync: null };
  }
  return createSource(input.kind, input.config, input.projectId);
}

/**
 * The name a person knows a connector by, for the line after a login.
 * @param connectors - The tiles the page loaded.
 * @param slug - The connector slug from the URL.
 */
function connectorNameFor(connectors: ConnectorTile[], slug: string | null): string | null {
  return slug === null ? null : (connectors.find(tile => tile.slug === slug)?.name ?? slug);
}

/**
 * PATCH one source's config. Returns the server's message on failure, null on success.
 * @param sourceId - Source to update.
 * @param configJson - The connector's own config blob, replacing the stored one.
 */
async function updateSourceConfig(sourceId: number, configJson: Record<string, unknown>): Promise<string | null> {
  const res = await fetch(`/rpc/sources/${sourceId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configJson }),
  });
  const data = await res.json();
  return res.ok ? null : (data.error ?? 'Failed to save the connector');
}

/**
 * DELETE one source, along with everything ingested from it.
 * @param sourceId - Source to remove.
 */
async function deleteSourceById(sourceId: number): Promise<string | null> {
  const res = await fetch(`/rpc/sources/${sourceId}`, { method: 'DELETE' });
  const data = await res.json();
  return res.ok ? null : (data.error ?? 'Failed to delete the connector');
}

/**
 * POST a new source row. Returns the server's message on failure (null on
 * success) and whether its first sync started.
 * @param kind - Connector slug.
 * @param configJson - The connector's own config blob.
 * @param projectId - The Project the connection is for, or null for the whole workspace.
 */
async function createSource(kind: string, configJson: Record<string, unknown>, projectId: number | null): Promise<{ error: string | null } & SavedSource> {
  const { id, error, firstSync } = await createSourceReturningId(kind, configJson, true, projectId);
  return { error, sourceId: id, firstSync };
}

/**
 * The chrome every add-source form shares: title, error strip, Cancel and the
 * submit button's pending state. The fields themselves differ per connector —
 * a web crawl needs a start URL, Strapi needs an instance and its collections —
 * so each form owns its own state and hands its config to `onSubmit`.
 * @param root0
 * @param root0.title
 * @param root0.lead
 * @param root0.error
 * @param root0.requirement
 * @param root0.notice
 * @param root0.submitLabel
 * @param root0.submitting
 * @param root0.canSubmit
 * @param root0.onClose
 * @param root0.onSubmit
 * @param root0.showScope
 * @param root0.children
 */
function AddSourceDialogFrame({
  title,
  lead,
  error,
  requirement,
  notice,
  submitLabel,
  submitting,
  canSubmit,
  onClose,
  onSubmit,
  showScope = false,
  children,
}: {
  /** Offer "Scope: Whole workspace / Project" — on a new connection; Manage moves an existing one. */
  showScope?: boolean;
  title: string;
  /** A small mark before the title: the connector's tile. */
  lead?: React.ReactNode;
  error: string | null;
  requirement: string | null;
  /** A standing note about what saving will do, shown above the fields. */
  notice: string | null;
  /** Wording for the submit button — "Connect" when adding, "Save changes" when editing. */
  submitLabel: string;
  submitting: boolean;
  canSubmit: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog open onOpenChange={next => !next && onClose()}>
      {/* Header and footer are pinned and only the fields scroll, so a validation
          error — which lands in the footer, next to the button that triggered it —
          is visible wherever the operator has scrolled to. */}
      <DialogContent className="flex max-h-[85vh] max-w-xl flex-col gap-0 p-0 sm:max-w-xl" showCloseButton={false}>
        <form onSubmit={onSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center gap-3 border-b px-4 py-3">
            {lead}
            <DialogTitle className="font-display text-lg">{title}</DialogTitle>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            <ConnectScopePicker show={showScope} />
            {notice
              ? (
                  <p className="rounded-lg border border-dashed bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {notice}
                  </p>
                )
              : null}
            {children}
          </div>
          <div className="border-t px-4 py-3">
            {error
              ? (
                  <div
                    role="alert"
                    className="mb-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
                  >
                    {error}
                  </div>
                )
              : null}
            <div className="flex items-center justify-between gap-3">
              {/* What is still missing, said out loud rather than left for the
                  operator to infer from a greyed-out button. */}
              {requirement
                ? (
                    // Announced, because a screen-reader user gets no other
                    // signal that the submit button is refusing and why.
                    <p role="status" aria-live="polite" className="flex items-start gap-1.5 text-sm text-destructive">
                      <CircleAlert className="mt-0.5 size-4 shrink-0" />
                      {`Still needed: ${requirement}`}
                    </p>
                  )
                : <span />}
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                >
                  Cancel
                </button>
                {/* The title rides the wrapper, not the button: a disabled button
                    swallows its own hover events, so its tooltip never opens. */}
                <span title={canSubmit ? undefined : (requirement ?? undefined)}>
                  <button
                    type="submit"
                    disabled={submitting || !canSubmit}
                    className={buttonVariants({ size: 'sm' })}
                  >
                    {submitting
                      ? (
                          <>
                            <Loader2 className="size-3 animate-spin" />
                            Saving…
                          </>
                        )
                      : submitLabel}
                  </button>
                </span>
              </div>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const FIELD_CLASS = 'mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm';

/** Ties the Strapi token label to its input without nesting the eye button inside the label. */
const TOKEN_INPUT_ID = 'strapi-api-token';

/** How long the URL and token must sit unchanged before collections load on their own. */
const AUTO_LOAD_DEBOUNCE_MS = 700;

/**
 * One key for a URL plus token, so an instance already read is not read again.
 * The separator is a NUL because it cannot appear in either value.
 * @param baseUrl - Instance URL as typed, trimmed.
 * @param token - API token as typed, trimmed.
 */
function credentialPairKey(baseUrl: string, token: string): string {
  return `${baseUrl}\u0000${token}`;
}

/**
 * True when a check ran and the instance would not hand over the collection.
 * An absent check means nothing was verified yet, which is not a failure.
 * @param check - Verdict for one collection, or undefined when unchecked.
 */
function isUnreadable(check: CollectionCheck | undefined): check is CollectionCheck {
  return check !== undefined && check.status !== 'ok';
}

/** Row-sized wording for a failed collection check; the full message goes in the title. */
const COLLECTION_STATUS_LABELS: Record<CollectionCheck['status'], string> = {
  'ok': 'reads',
  'not-found': 'No such collection',
  'unauthorized': 'Token rejected',
  'forbidden': 'No read permission',
  'error': 'Check failed',
};

/**
 * Plain-English name for whatever is still missing before a Strapi source can be
 * added, in the order the form is filled. Null once nothing is missing.
 *
 * This is the disabled Add connector button's explanation — both as a line in the
 * footer and as its hover tooltip — so it has to read like an instruction, not
 * like a validation code.
 * @param state - What the form holds right now.
 * @param state.baseUrl - Instance URL as typed.
 * @param state.token - API token as typed.
 * @param state.chosenCount - How many collections are ticked or typed.
 * @param state.hasCatalogue - Whether the instance listed its collections, so they are ticked rather than typed.
 * @param state.failedChecks - Chosen collections this instance would not read.
 */
function describeMissingPiece(state: {
  baseUrl: string;
  token: string;
  chosenCount: number;
  hasCatalogue: boolean;
  failedChecks: CollectionCheck[];
}): string | null {
  if (state.baseUrl.trim() === '') {
    return 'the Strapi instance URL';
  }
  if (state.token.trim() === '') {
    return 'an API token';
  }
  if (state.chosenCount === 0) {
    return state.hasCatalogue
      ? 'at least one collection ticked in the list above'
      : 'at least one collection — type its plural api id above';
  }
  if (state.failedChecks.length > 0) {
    const named = state.failedChecks
      .map(check => `${check.collection} (${COLLECTION_STATUS_LABELS[check.status].toLowerCase()})`)
      .join(', ');
    return `a fix for ${named} — this instance won't read it, so syncing it would store nothing`;
  }
  return null;
}

function AddWebSourceDialog({ kind, title, lead, existing, onClose, onAdded }: {
  kind: string;
  title: string;
  /** The connector's tile, drawn before the title. */
  lead?: React.ReactNode;
  /** The source being edited, or null when adding a new one. */
  existing: Source | null;
  onClose: () => void;
  onAdded: (saved?: SavedSource) => Promise<void> | void;
}) {
  const connectScope = useConnectScope();
  const existingConfig = (existing?.config ?? {}) as {
    urls?: string[];
    crawl?: { startUrl?: string; maxPages?: number };
  };
  const [url, setUrl] = useState(existingConfig.crawl?.startUrl ?? existingConfig.urls?.[0] ?? '');
  const [crawl, setCrawl] = useState(existing ? existingConfig.crawl !== undefined : true);
  const [maxPages, setMaxPages] = useState(existingConfig.crawl?.maxPages ?? 20);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const configJson = crawl
        ? { crawl: { startUrl: url, maxDepth: 1, maxPages } }
        : { urls: [url] };
      const saved = existing
        ? { error: await updateSourceConfig(existing.id, configJson), sourceId: existing.id, firstSync: null }
        : await createSource(kind, configJson, connectScope.projectId);
      if (saved.error) {
        setError(saved.error);
        return;
      }
      await onAdded({ sourceId: saved.sourceId, firstSync: saved.firstSync });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AddSourceDialogFrame
      title={title}
      lead={lead}
      error={error}
      requirement={url.trim().length > 0 ? null : 'a URL to read'}
      submitLabel={existing ? 'Save changes' : 'Connect'}
      showScope={!existing}
      notice={existing ? 'Saving restarts this connector\'s sync: a run in progress stops, and a fresh one reads it with the new settings.' : null}
      submitting={submitting}
      canSubmit={url.trim().length > 0}
      onClose={onClose}
      onSubmit={submit}
    >
      <label className="block">
        <span className="text-sm font-medium text-foreground/80">URL</span>
        <input
          type="url"
          required
          value={url}
          onChange={e => setUrl(e.target.value)}
          placeholder="https://example.com/docs"
          className={FIELD_CLASS}
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={crawl} onChange={e => setCrawl(e.target.checked)} />
        Crawl linked pages on the same origin
      </label>
      {crawl
        ? (
            <label className="block">
              <span className="text-sm font-medium text-foreground/80">Max pages</span>
              <input
                type="number"
                min={1}
                max={200}
                value={maxPages}
                onChange={e => setMaxPages(Math.max(1, Math.min(200, Number.parseInt(e.target.value, 10) || 1)))}
                className={FIELD_CLASS}
              />
            </label>
          )
        : null}
    </AddSourceDialogFrame>
  );
}

/**
 * A select field's choices, with the value currently held added to the end when
 * the connector no longer offers it.
 *
 * Without this the browser shows the first choice while the form state still
 * holds the old value, so the dropdown says one thing and saving does another.
 * @param field - The select field being rendered.
 * @param value - What the form currently holds for it.
 */
function optionsIncludingCurrent(field: ConfigField, value: ConfigFieldValue | undefined): ConfigFieldOption[] {
  const declared = field.options ?? [];
  const current = String(value ?? '');
  if (current === '' || declared.some(option => option.value === current)) {
    return [...declared];
  }
  return [...declared, { value: current, label: `${current} (no longer offered)` }];
}

/**
 * One input on a schema-driven add-source form.
 *
 * The shape of the input follows the field's declared type: a checkbox for a
 * yes/no setting, a dropdown for a fixed set of choices, a bounded number box,
 * and a comma-separated text box for a list. Required fields carry a marker,
 * because before this the only sign a field was needed was a submit button
 * that stayed disabled without saying why.
 * @param props - Component props.
 * @param props.field - What to ask for.
 * @param props.value - What the input currently holds.
 * @param props.onChange - Called with the new value as it is typed.
 * @param props.onChangeKey - Sets another field of the same form (a picked Ads account also names its manager).
 * @param props.loginChoices - What a stored login reaches, for a `choicesFromLogin` field: a dropdown instead of a typed id.
 */
function SourceConfigInput({ field, value, onChange, onChangeKey, loginChoices }: {
  field: ConfigField;
  value: ConfigFieldValue | undefined;
  onChange: (value: ConfigFieldValue) => void;
  onChangeKey?: (key: string, value: ConfigFieldValue) => void;
  loginChoices?: ConfigFieldOption[];
}) {
  // The asterisk is decoration; `required` on the input is what a screen
  // reader announces, so both are set from the same flag.
  const isRequired = field.required === true;
  const labelText = (
    <span className="text-sm font-medium text-foreground/80">
      {field.label}
      {isRequired ? <span className="ml-0.5 text-destructive" aria-hidden="true">*</span> : null}
    </span>
  );
  const helpText = field.help ? <span className="mt-1 block text-xs text-muted-foreground">{field.help}</span> : null;

  if (field.optionsFrom === 'google-ads-accounts') {
    return (
      <div>
        <GoogleAdsAccountPicker
          value={String(value ?? '')}
          onChange={onChange}
          onManager={managerId => onChangeKey?.('loginCustomerId', managerId)}
          label={labelText}
          required={isRequired}
          inputClass={FIELD_CLASS}
        />
        {helpText}
      </div>
    );
  }

  if (field.type === 'boolean') {
    return (
      <label className="block">
        <span className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value === true}
            required={isRequired}
            onChange={e => onChange(e.target.checked)}
          />
          {labelText}
        </span>
        {helpText}
      </label>
    );
  }

  if (loginChoices && loginChoices.length > 0 && field.type === 'stringArray') {
    // Several things the key reaches (an app and its dev build): ticked, not typed.
    const picked = splitListInput(value);
    const choices = [...loginChoices, ...picked.filter(v => !loginChoices.some(choice => choice.value === v)).map(v => ({ value: v, label: v }))];
    return (
      <fieldset className="block" data-testid={`login-choices-${field.key}`}>
        <legend>{labelText}</legend>
        <div className="mt-1.5 space-y-1.5">
          {choices.map(choice => (
            <label key={choice.value} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={picked.includes(choice.value)}
                onChange={e => onChange(e.target.checked ? [...picked, choice.value] : picked.filter(v => v !== choice.value))}
              />
              {choice.label}
            </label>
          ))}
        </div>
        <span className="mt-1 block text-xs text-muted-foreground">Everything the saved key sees. Tick each one this connection reads.</span>
      </fieldset>
    );
  }

  if (loginChoices && loginChoices.length > 0) {
    const current = String(value ?? '');
    const choices = current === '' || loginChoices.some(choice => choice.value === current) ? loginChoices : [...loginChoices, { value: current, label: current }];
    return (
      <label className="block">
        {labelText}
        <select
          value={current}
          required={isRequired}
          onChange={e => onChange(e.target.value)}
          className={FIELD_CLASS}
          data-testid={`login-choice-${field.key}`}
        >
          <option value="" disabled>Pick one</option>
          {choices.map(choice => (
            <option key={choice.value} value={choice.value}>{choice.label}</option>
          ))}
        </select>
        {helpText}
      </label>
    );
  }

  if (field.type === 'select') {
    return (
      <label className="block">
        {labelText}
        <select
          value={String(value ?? '')}
          required={isRequired}
          onChange={e => onChange(e.target.value)}
          className={FIELD_CLASS}
        >
          {/* A saved value the connector no longer offers is listed rather than
              dropped. Dropping it would leave the box showing the first choice
              while the form still held — and would save — the old one. */}
          {optionsIncludingCurrent(field, value).map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        {helpText}
      </label>
    );
  }

  if (field.type === 'number') {
    return (
      <label className="block">
        {labelText}
        {/* min/step keep the obvious mistakes — 0, a negative, a decimal — from
            reaching a schema that only accepts whole numbers above zero. */}
        <input
          type="number"
          step={1}
          required={isRequired}
          min={field.min}
          max={field.max}
          value={value === undefined ? '' : String(value)}
          onChange={e => onChange(e.target.value)}
          className={FIELD_CLASS}
        />
        {helpText}
      </label>
    );
  }

  if (field.type === 'stringArray') {
    return (
      <label className="block">
        {labelText}
        <input
          type="text"
          required={isRequired}
          value={Array.isArray(value) ? value.join(', ') : String(value ?? '')}
          placeholder={field.placeholder}
          onChange={e => onChange(e.target.value)}
          className={FIELD_CLASS}
        />
        {helpText}
      </label>
    );
  }

  return (
    <label className="block">
      {labelText}
      <input
        type={field.type === 'url' ? 'url' : 'text'}
        required={isRequired}
        value={String(value ?? '')}
        placeholder={field.placeholder}
        onChange={e => onChange(e.target.value)}
        className={FIELD_CLASS}
      />
      {helpText}
    </label>
  );
}

/**
 * The add-source form for every connector whose settings are a plain list of
 * inputs — which is all of them but `web` and `strapi`.
 *
 * What to ask for comes from `configFields.ts`, keyed by connector slug, so
 * each connector gets the fields its own config schema actually reads. Before
 * this, every connector but Strapi was handed the web crawler's form, and a
 * Jira or S3 source was created from a URL the connector never looked at.
 *
 * Overrides almost nobody touches — API base URLs pointed at a sandbox or an
 * EU region — sit behind "Advanced settings" so the form opens on the handful
 * of settings that matter.
 * @param props - Component props.
 * @param props.kind - Connector slug.
 * @param props.title - Dialog heading.
 * @param props.lead
 * @param props.fields - The fields this connector asks for.
 * @param props.existing - The source being edited, or null when adding a new one.
 * @param props.connectInfo
 * @param props.pasteFirst
 * @param props.onClose - Called when the dialog is dismissed.
 * @param props.onAdded - Called after the source is saved.
 */
function AddConfigurableSourceDialog({ kind, title, lead, fields, existing, connectInfo, pasteFirst, onClose, onAdded }: {
  kind: string;
  title: string;
  /** The connector's tile, drawn before the title. */
  lead?: React.ReactNode;
  fields: ConfigField[];
  existing: Source | null;
  connectInfo?: ConnectInfo;
  pasteFirst?: boolean;
  onClose: () => void;
  onAdded: (saved?: SavedSource) => Promise<void> | void;
}) {
  const connectScope = useConnectScope();
  const [values, setValues] = useState<Record<string, ConfigFieldValue>>(() => (
    existing
      ? fieldValuesFromConfig(fields, (existing.config ?? {}) as Record<string, unknown>)
      : initialFieldValues(fields)
  ));

  const [advancedShown, setAdvancedShown] = useState(false);
  // A connector that keeps a sign-in (Squarespace) takes a session file behind Advanced.
  const signInSpec = keptSignInSpecFor(kind);
  const [sessionFile, setSessionFile] = useState<unknown | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only a NEW source asks for a credential here; an edit keeps the one it has.
  const choosing = !existing;
  const [credential, setCredential] = useState(() => initialCredentialDraft(connectInfo));
  const credentialInputs = choosing ? credentialInputsFor(kind) : [];
  // A value of the wrong shape (a password manager's email in a key ID) holds Connect like a blank one.
  const credentialMissing = [
    ...missingCredentialLabels(credentialInputs, credential),
    ...invalidCredentialLabels(credentialInputs, credential).map(label => `valid ${label}`),
  ];

  // The saved config goes in so an edit carries through settings this form has
  // no input for, instead of deleting them.
  const savedConfig = (existing?.config ?? {}) as Record<string, unknown>;
  const { config, missingLabels } = buildConfigFromFields(fields, values, savedConfig);
  const everydayFields = fields.filter(field => field.advanced !== true);
  const advancedFields = fields.filter(field => field.advanced === true);

  // A login that reaches accounts offers them as a dropdown, so nobody types
  // an id (`/rpc/sources/login-choices`). Read once per dialog.
  const wantsLoginChoices = fields.some(field => field.choicesFromLogin === true);
  const [loginChoices, setLoginChoices] = useState<ConfigFieldOption[]>([]);
  useEffect(() => {
    if (!wantsLoginChoices) {
      return;
    }
    let cancelled = false;
    void fetch(`/rpc/sources/login-choices?connector=${encodeURIComponent(kind)}`)
      .then(response => (response.ok ? response.json() as Promise<{ choices?: ConfigFieldOption[] }> : { choices: [] }))
      .then((body) => {
        if (!cancelled) {
          setLoginChoices(body.choices ?? []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [wantsLoginChoices, kind]);

  const setFieldValue = (key: string, value: ConfigFieldValue) => {
    setValues(current => ({ ...current, [key]: value }));
  };

  // A session file picked before the connection existed is kept once it does. A refusal is said,
  // and the connection stays saved: the file can be uploaded again from its row.
  const keepPickedSession = async (sourceId: number | null | undefined) => {
    if (sessionFile === null || !sourceId) {
      return;
    }
    const up = await uploadSessionFile(sourceId, sessionFile);
    if (!up.ok) {
      toast.error(`Connected, but the session file was not kept: ${up.why}`);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (missingLabels.length > 0 || credentialMissing.length > 0) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      // The connector and its credential are one request and one transaction; a
      // refusal throws with the sentence the server wrote and is shown as it is.
      if (credentialInputs.length > 0) {
        const added = await addConnectorWithCredential(kind, config, credential, connectScope.projectId);
        await keepPickedSession(added?.sourceId);
        await onAdded(added);
        return;
      }
      const saved = await savePastedOrEdited({ existing, kind, config, projectId: connectScope.projectId });
      if (saved.error) {
        setError(saved.error);
        return;
      }
      await keepPickedSession(saved.sourceId);
      await onAdded({ sourceId: saved.sourceId, firstSync: saved.firstSync });
    } catch (err) {
      // A network failure throws rather than returning a message. Without this
      // the dialog sat on a spinner that never resolved and said nothing.
      console.error('[AddConfigurableSourceDialog] could not save the connector', err);
      setError(err instanceof Error ? err.message : 'Could not reach the server. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AddSourceDialogFrame
      title={title}
      lead={lead}
      error={error}
      requirement={describeMissingFields([...credentialMissing, ...missingLabels])}
      submitLabel={existing ? 'Save changes' : 'Connect'}
      showScope={!existing}
      notice={existing ? 'Saving restarts this connector\'s sync: a run in progress stops, and a fresh one reads it with the new settings.' : null}
      submitting={submitting}
      canSubmit={missingLabels.length === 0 && credentialMissing.length === 0}
      onClose={onClose}
      onSubmit={submit}
    >
      {choosing ? <ConnectCredential connector={kind} info={connectInfo} draft={credential} setDraft={setCredential} focusFirst={pasteFirst === true} /> : null}
      {everydayFields.map(field => (
        <SourceConfigInput
          key={field.key}
          field={field}
          value={values[field.key]}
          loginChoices={field.choicesFromLogin ? loginChoices : undefined}
          onChange={value => setFieldValue(field.key, value)}
          onChangeKey={setFieldValue}
        />
      ))}

      {advancedFields.length > 0 || signInSpec
        ? (
            <div className="rounded-lg border border-dashed">
              <button
                type="button"
                onClick={() => setAdvancedShown(shown => !shown)}
                aria-expanded={advancedShown}
                className="flex w-full items-center justify-between px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
              >
                Advanced settings
                <span aria-hidden="true">{advancedShown ? '−' : '+'}</span>
              </button>
              {advancedShown
                ? (
                    <div className="space-y-4 border-t px-3 py-3">
                      {advancedFields.map(field => (
                        <SourceConfigInput
                          key={field.key}
                          field={field}
                          value={values[field.key]}
                          onChange={value => setFieldValue(field.key, value)}
                        />
                      ))}
                      {signInSpec
                        ? (
                            <KeptSignInSection
                              spec={signInSpec}
                              site={typeof values.siteUrl === 'string' && values.siteUrl ? values.siteUrl : null}
                              source={existing}
                              onPicked={setSessionFile}
                            />
                          )
                        : null}
                    </div>
                  )
                : null}
            </div>
          )
        : null}
    </AddSourceDialogFrame>
  );
}

/** One collection's verdict from the inspect call. Mirrors `StrapiCollectionCheck`. */
type CollectionCheck = {
  collection: string;
  status: 'ok' | 'not-found' | 'forbidden' | 'unauthorized' | 'error';
  entryCount: number | null;
  message: string | null;
  /** True when the collection reads without any credential, so the read proves nothing about the token. */
  publiclyReadable?: boolean;
};

/** What the inspect route reported about an instance. */
type StrapiInspection = {
  reachable: boolean;
  authorized: boolean;
  detectedVersion: 4 | 5 | null;
  collections: string[] | null;
  enumerationNote: string | null;
  checks: CollectionCheck[];
  error: string | null;
};

/**
 * Ask the server to look at a Strapi instance with these details. The call goes
 * through our own API rather than the browser because a partner's Strapi will
 * not allow a cross-origin request, and the token should not leave our origin.
 * @param baseUrl - Instance root as typed.
 * @param token - The API token as typed.
 * @param collections - Names to verify; empty asks only for the catalogue.
 */
async function inspectStrapi(
  baseUrl: string,
  token: string,
  collections: string[],
): Promise<{ inspection: StrapiInspection | null; error: string | null }> {
  const res = await fetch('/rpc/connectors/strapi/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { baseUrl }, credentials: { token }, collections }),
  });
  const data = await res.json();
  if (!res.ok) {
    return { inspection: null, error: data.error ?? 'Could not reach that Strapi instance' };
  }
  return { inspection: data.inspection as StrapiInspection, error: null };
}

/**
 * Store the API token against a freshly created source, so adding a Strapi
 * source is one pass instead of add-then-Connect.
 * @param sourceId - The id returned by the create call.
 * @param token - The API token to store in the vault.
 */
/** A source's stored credential, as an Edit form needs to see it. */
type LoadedSourceCredential = {
  token: string | null;
  /** Instance URL, for a platform that keeps one with its token (Strapi). */
  baseUrl: string | null;
  /** The stored credential the install points at, when it points at one. */
  apiTokenId: string | null;
  error: string | null;
};

/**
 * Read back a source's stored credential so an Edit form can load it.
 *
 * Returns nulls when there is nothing stored, and the server's message when the
 * read failed — a credential that will not decrypt must not look like an empty
 * field, or the operator would save an edit believing the old token still works.
 * @param sourceId - Source whose credential to read.
 */
async function loadSourceCredential(sourceId: number): Promise<LoadedSourceCredential> {
  const res = await fetch(`/rpc/sources/${sourceId}/credentials`);
  const data = await res.json();
  if (!res.ok) {
    return { token: null, baseUrl: null, apiTokenId: null, error: data.error ?? 'Could not read the stored token' };
  }
  const stored = data.credentials as { token?: string; baseUrl?: string } | null;
  return {
    token: stored?.token ?? null,
    baseUrl: stored?.baseUrl ?? null,
    apiTokenId: (data.linkedCredentialId as string | null) ?? null,
    // A credential the install names but cannot use comes back with its own
    // reason, and the form has to show it rather than an empty token field.
    error: (data.error as string | undefined) ?? null,
  };
}

/**
 * Store or rotate the credential a source authenticates with.
 *
 * With `apiTokenId` this rotates that credential in place, so every install
 * pointing at it picks the new value up. Without one it stores a new
 * workspace credential and points this install at it.
 * @param sourceId - The source the credential is for.
 * @param credentials - The values, keyed by the platform's field names.
 * @param apiTokenId - The credential to rotate, or null to store a new one.
 */
async function storeSourceCredential(
  sourceId: number,
  credentials: Record<string, string>,
  apiTokenId: string | null,
): Promise<string | null> {
  const res = await fetch(`/rpc/sources/${sourceId}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(apiTokenId ? { apiTokenId, credentials } : { credentials }),
  });
  const data = await res.json();
  if (!res.ok) {
    return data.error ?? 'The connector was created but its credential could not be stored';
  }
  return null;
}

/**
 * What one collection's check says, rendered beside the collection's own name:
 * an entry count when it reads, the reason when it doesn't.
 * @param root0 - Component props.
 * @param root0.check - The verdict for this collection, or undefined before any check ran.
 */
function CollectionVerdict({ check }: { check: CollectionCheck | undefined }) {
  if (!check) {
    return null;
  }
  if (check.status === 'ok') {
    return (
      <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
        <CheckCircle2 className="size-3.5 text-pass" />
        {check.entryCount ?? 0}
        {check.entryCount === 1 ? ' entry' : ' entries'}
      </span>
    );
  }
  // Short label on the row, full sentence on hover — the panel's own note above
  // carries the long version, so a row does not need to wrap to three lines.
  return (
    <span
      title={check.message ?? check.status}
      className="ml-auto flex items-center gap-1 text-right text-xs text-destructive"
    >
      <CircleAlert className="size-3.5 shrink-0" />
      {COLLECTION_STATUS_LABELS[check.status]}
    </span>
  );
}

/**
 * Strapi's own fields. The operator gives the instance URL and an API token
 * first; the server then looks the instance up and, where the instance allows
 * it, hands back a list of collections to tick rather than plural api ids to
 * type from memory. Instances that keep their content-type list behind the admin
 * API cannot be enumerated with an API token, so the typed list stays available
 * and each name typed there is verified against the instance.
 *
 * One source covers every collection on one instance — `ensureSource` keys a row
 * on (org, connector slug), so a second Strapi source would resolve back to the
 * first (see `libs/sources/strapi.ts`). That is why collections are a list here
 * rather than a source each.
 * @param root0 - Component props.
 * @param root0.kind - Connector slug, always `strapi` here.
 * @param root0.title - Dialog heading.
 * @param root0.lead
 * @param root0.existing
 * @param root0.onClose - Dismiss without creating anything.
 * @param root0.onAdded - Called after the source and its token are stored.
 */
function AddStrapiSourceDialog({ kind, title, lead, existing, onClose, onAdded }: {
  kind: string;
  title: string;
  /** The connector's tile, drawn before the title. */
  lead?: React.ReactNode;
  /** The source being edited, or null when adding a new one. */
  existing: Source | null;
  onClose: () => void;
  onAdded: (saved?: SavedSource) => Promise<void> | void;
}) {
  const connectScope = useConnectScope();
  const existingConfig = (existing?.config ?? {}) as {
    baseUrl?: string;
    collections?: string[];
    populate?: string;
    pageSize?: number;
  };
  // The token is never sent back to the browser, so an edit starts with the
  // field empty and keeps whatever is stored unless something is typed.
  const tokenAlreadyStored = existing?.credentialConnected ?? false;
  const [baseUrl, setBaseUrl] = useState(existingConfig.baseUrl ?? '');
  const [token, setToken] = useState('');
  /** The token as stored, so saving an untouched field writes no new credential. */
  const [storedToken, setStoredToken] = useState<string | null>(null);
  /** The instance URL as stored, for the same reason — it rotates with the token. */
  const [storedBaseUrl, setStoredBaseUrl] = useState<string | null>(null);
  /**
   * The stored credential this install points at, when it has one. Rotating
   * that row rather than storing another is what keeps a second Strapi
   * credential from appearing every time somebody edits the token.
   */
  const [linkedCredentialId, setLinkedCredentialId] = useState<string | null>(null);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [collectionsText, setCollectionsText] = useState((existingConfig.collections ?? []).join(', '));
  const [selected, setSelected] = useState<string[]>(existingConfig.collections ?? []);
  const [inspection, setInspection] = useState<StrapiInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [populate, setPopulate] = useState(existingConfig.populate ?? '*');
  const [pageSize, setPageSize] = useState(existingConfig.pageSize ?? 100);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inspectRequestRef = useRef(0);
  const lastLoadedPairRef = useRef<string | null>(null);

  // Load the stored token when editing, so the field shows what will be used
  // rather than an empty box that reads as if the token had been dropped. Once
  // it lands, the URL and token are both present and the collections re-check
  // themselves, which is exactly what an operator opening Edit wants to see.
  const editingSourceId = existing?.id ?? null;
  useEffect(() => {
    if (editingSourceId === null) {
      return;
    }
    let stillOpen = true;
    const load = async () => {
      const loaded = await loadSourceCredential(editingSourceId);
      if (!stillOpen) {
        return;
      }
      setLinkedCredentialId(loaded.apiTokenId);
      if (loaded.error) {
        setError(loaded.error);
        return;
      }
      if (loaded.token) {
        setStoredToken(loaded.token);
        setToken(loaded.token);
      }
      // The instance URL now travels with the token. An install migrated off
      // its config copy has it here and nowhere else, so this is what fills the
      // field the operator is about to edit.
      if (loaded.baseUrl) {
        setStoredBaseUrl(loaded.baseUrl);
        setBaseUrl(loaded.baseUrl);
      }
    };
    void load();
    return () => {
      stillOpen = false;
    };
  }, [editingSourceId]);

  const typedCollections = parseStrapiCollections(collectionsText);
  const catalogue = inspection?.collections ?? null;
  const hasCatalogue = catalogue !== null;
  const chosen = catalogue ? selected : typedCollections;
  const connectionReady = baseUrl.trim().length > 0 && (token.trim().length > 0 || tokenAlreadyStored);

  /**
   * This collection's verdict from the last check, so a count can sit beside the
   * collection's own name instead of in a list of its own.
   * @param collection - Plural api id to look up.
   */
  function checkFor(collection: string): CollectionCheck | undefined {
    return inspection?.checks.find(check => check.collection === collection);
  }

  // A collection the instance could not read is not worth saving: the sync would
  // hit the same 404 or 403 on every run. Only a check that actually ran counts,
  // so typed ids that have never been checked still submit.
  const failedChecks = chosen
    .map(collection => checkFor(collection))
    .filter(isUnreadable);

  const requirement = describeMissingPiece({
    baseUrl,
    token: token.trim() === '' && tokenAlreadyStored ? 'stored' : token,
    chosenCount: chosen.length,
    hasCatalogue,
    failedChecks,
  });

  /**
   * Reads the instance and replaces the catalogue. Safe to call again while an
   * earlier read is still in flight: each call takes the next request number and
   * only the newest one is allowed to write state, so a slow first answer can't
   * land on top of a fresh refresh.
   */
  const runInspect = useCallback(async () => {
    const instanceUrl = baseUrl.trim();
    const apiToken = token.trim();
    // Claim this pair before awaiting, so the auto-load effect does not queue a
    // second identical read behind this one.
    lastLoadedPairRef.current = credentialPairKey(instanceUrl, apiToken);
    const requestNumber = inspectRequestRef.current + 1;
    inspectRequestRef.current = requestNumber;
    setInspecting(true);
    setError(null);
    const { inspection: found, error: message } = await inspectStrapi(
      instanceUrl,
      apiToken,
      hasCatalogue ? [] : parseStrapiCollections(collectionsText),
    );
    if (inspectRequestRef.current !== requestNumber) {
      return;
    }
    setInspecting(false);
    if (message) {
      setError(message);
      setInspection(null);
      return;
    }
    setInspection(found);
    // A reload can turn a collection that read fine into one that no longer
    // does — a revoked permission, a renamed type. Untick those rather than
    // leaving a dead choice ticked and the submit button mysteriously off.
    const rejected = (found?.checks ?? []).filter(isUnreadable).map(check => check.collection);
    if (rejected.length > 0) {
      setSelected(current => current.filter(collection => !rejected.includes(collection)));
    }
    // A reachable instance with a caveat — a rejected token, or collections
    // that are public so the token stays unproven — belongs in the panel's own
    // note, not the dialog's red failure strip.
    setError(found && !found.reachable ? found.error : null);
  }, [baseUrl, token, collectionsText, hasCatalogue]);

  // Pasting a URL and a token is the whole instruction, so read the instance as
  // soon as both are present rather than waiting for a button. Debounced because
  // typing a URL by hand would otherwise fire a read per keystroke, and skipped
  // once a pair has been read so a manual refresh isn't immediately repeated.
  useEffect(() => {
    if (baseUrl.trim() === '' || token.trim() === '') {
      return;
    }
    if (lastLoadedPairRef.current === credentialPairKey(baseUrl.trim(), token.trim())) {
      return;
    }
    const timer = setTimeout(() => {
      void runInspect();
    }, AUTO_LOAD_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [baseUrl, token, runInspect]);

  const toggleCollection = (collection: string) => {
    setSelected(current => (
      current.includes(collection)
        ? current.filter(entry => entry !== collection)
        : [...current, collection]
    ));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const instanceUrl = baseUrl.trim().replace(/\/+$/, '');
      // Write a credential only when something about it actually changed: an
      // empty token field means "keep what is stored", and re-saving the values
      // we just loaded would rotate a credential to itself. The URL counts as a
      // change too, because it is half of the same credential.
      const tokenIsNew = token.trim() !== '' && token.trim() !== storedToken;
      const urlIsNew = storedBaseUrl !== null && instanceUrl !== storedBaseUrl;
      const credentialIsNew = tokenIsNew || urlIsNew || storedBaseUrl === null;
      const willWriteCredential = credentialIsNew && token.trim() !== '';

      // No `baseUrl` in the config: a Strapi token only works against the
      // instance that issued it, so the URL is part of the credential and
      // rotates with it.
      //
      // Except while no credential holds it. A connector set up before the URL
      // moved keeps it in the config, and this save replaces the whole config —
      // so dropping it without putting it anywhere would leave the connector
      // with an instance URL in neither place and every sync refusing. Keeping
      // it is also what lets the backfill migrate the connector later.
      const configJson = {
        collections: chosen,
        populate: populate.trim() === '' ? '*' : populate.trim(),
        pageSize,
        ...(willWriteCredential || instanceUrl === '' ? {} : { baseUrl: instanceUrl }),
      };

      if (existing) {
        // Credential first, config second. The config write is what drops the
        // legacy `baseUrl`, so a credential write failing after it would strand
        // a connector that was working a moment ago.
        if (willWriteCredential) {
          const credentialError = await storeSourceCredential(
            existing.id,
            { baseUrl: instanceUrl, token: token.trim() },
            linkedCredentialId,
          );
          if (credentialError) {
            setError(credentialError);
            return;
          }
        }
        const message = await updateSourceConfig(existing.id, configJson);
        if (message) {
          setError(message);
          return;
        }
      } else {
        // A new connector has to exist before a credential can name it, and
        // its first sync waits for that credential: started any sooner, it
        // would find none and be skipped.
        const created = await createSourceReturningId(kind, configJson, !willWriteCredential, connectScope.projectId);
        if (created.error || created.id === null) {
          setError(created.error ?? 'Failed to create connector');
          return;
        }
        if (!willWriteCredential) {
          await onAdded({ sourceId: created.id, firstSync: created.firstSync });
          return;
        }
        const credentialError = await storeSourceCredential(
          created.id,
          { baseUrl: instanceUrl, token: token.trim() },
          linkedCredentialId,
        );
        if (credentialError) {
          // Take the half-made source back, so trying again makes one source, not a second.
          const removeError = await deleteSourceById(created.id);
          if (removeError) {
            console.error('[AddStrapiSourceDialog] could not remove a source whose token was refused', { sourceId: created.id, removeError });
          }
          setError(credentialError);
          return;
        }
        await onAdded({ sourceId: created.id, firstSync: await startSyncingAfterCredential(created.id) });
        return;
      }
      await onAdded();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AddSourceDialogFrame
      title={title}
      lead={lead}
      error={error}
      requirement={requirement}
      submitLabel={existing ? 'Save changes' : 'Connect'}
      showScope={!existing}
      notice={existing ? 'Saving restarts this connector\'s sync: a run in progress stops, and a fresh one reads it with the new settings.' : null}
      submitting={submitting}
      canSubmit={connectionReady && chosen.length > 0 && failedChecks.length === 0}
      onClose={onClose}
      onSubmit={submit}
    >
      <p className="rounded-lg border border-dashed bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground/80">How this works:</span>
        {' '}
        fill in the instance URL and an API token and this reads the instance on its own — both are needed, the token
        says you're allowed in and the URL says which instance to ask.
        {' '}
        <span className="font-medium">Reload collections</span>
        {' '}
        reads it again whenever you want a fresh look. Most instances won't hand out their list of collections (Strapi
        keeps that behind its admin API), so you'll usually type the plural ids yourself and each one gets checked
        against the instance — that check is the part worth watching.
      </p>

      <label className="block">
        <span className="text-sm font-medium text-foreground/80">Strapi URL</span>
        <input
          type="url"
          required
          value={baseUrl}
          onChange={(e) => {
            setBaseUrl(e.target.value);
            setInspection(null);
          }}
          placeholder="https://cms.partner.org"
          className={FIELD_CLASS}
        />
        <span className="mt-1 block text-xs text-muted-foreground">
          The instance root, not the /api path. Works with Strapi v4 and v5 — the version is detected from the response.
        </span>
      </label>

      {/* The token field is labelled by `htmlFor` rather than by nesting, so the
          eye button and the help text below stay out of the input's accessible
          name — a nested label folds every word inside it into that name. */}
      <div className="block">
        <label htmlFor={TOKEN_INPUT_ID} className="text-sm font-medium text-foreground/80">API token</label>
        <div className="relative mt-1">
          <input
            id={TOKEN_INPUT_ID}
            type={tokenVisible ? 'text' : 'password'}
            // Required only when there is nothing stored: on an edit an empty
            // field means "keep the token you already have", and marking it
            // required would block the form with no visible reason.
            required={!tokenAlreadyStored}
            autoComplete="off"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setInspection(null);
            }}
            placeholder={tokenAlreadyStored
              ? 'Stored — type a new token to replace it'
              : 'Strapi admin → Settings → API Tokens'}
            className="w-full rounded-md border border-input bg-background py-2 pr-10 pl-3 text-sm"
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => setTokenVisible(visible => !visible)}
                aria-label={tokenVisible ? 'Hide token' : 'Show token'}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
              >
                {tokenVisible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{tokenVisible ? 'Hide token' : 'Show token'}</TooltipContent>
          </Tooltip>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Read-only is enough — it only ever reads the collections you pick. A full-access token gets you nothing extra
          here: no API token can list an instance's collections, so scope won't change that. Show it with the eye to
          check a paste. Stored encrypted against this source, so there is no separate Connect step.
          {tokenAlreadyStored ? ' Leave it empty to keep the token already stored.' : ''}
        </p>
      </div>

      <div className="rounded-lg border p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground/80">Collections</span>
          {/* Stays clickable while a read is in flight — it is a refresh, not a
              pending state, and the newest click is the one that wins. */}
          <button
            type="button"
            onClick={runInspect}
            disabled={!connectionReady}
            className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors hover:bg-muted disabled:opacity-50"
          >
            {inspecting
              ? <Loader2 className="size-3 animate-spin" />
              : <RefreshCw className="size-3" />}
            {catalogue ? 'Reload collections' : 'Load collections'}
          </button>
        </div>

        {inspection?.authorized && inspection.detectedVersion
          ? (
              <p className="mt-2 text-xs text-pass">
                Connected — Strapi v
                {inspection.detectedVersion}
                , token accepted.
              </p>
            )
          : null}

        {inspection?.reachable && inspection.error
          ? (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-warn">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                {inspection.error}
              </p>
            )
          : null}

        {!inspection && !connectionReady
          ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Add the instance URL and an API token above and the collections load themselves.
              </p>
            )
          : null}

        {!inspection && connectionReady
          ? (
              <p className="mt-2 text-xs text-muted-foreground">
                {inspecting
                  ? 'Reading this instance…'
                  : 'Ready — reading this instance, or type the plural ids below yourself.'}
              </p>
            )
          : null}

        {catalogue
          ? (
              <>
                <p className="mt-2 text-xs text-muted-foreground">
                  {catalogue.length}
                  {' '}
                  collections on this instance, with how many entries each holds. Tick the ones to sync.
                </p>
                <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                  {catalogue.map(collection => (
                    <li key={collection}>
                      <label className="flex items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-muted/60 has-[input:disabled]:text-muted-foreground">
                        {/* A collection the instance would not read stays listed —
                            that is the answer to "where is my collection?" — but
                            it cannot be ticked, so nothing unreadable is synced. */}
                        <input
                          type="checkbox"
                          checked={selected.includes(collection)}
                          disabled={isUnreadable(checkFor(collection))}
                          onChange={() => toggleCollection(collection)}
                        />
                        {collection}
                        <CollectionVerdict check={checkFor(collection)} />
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )
          : (
              <>
                {/* Skipped when the note above already says the same thing — a
                    rejected token surfaces through both. */}
                {inspection?.enumerationNote && !inspection.error
                  ? <p className="mt-2 text-xs text-muted-foreground">{inspection.enumerationNote}</p>
                  : null}
                <textarea
                  required
                  rows={2}
                  value={collectionsText}
                  onChange={e => setCollectionsText(e.target.value)}
                  placeholder="events, venues"
                  aria-label="Collections"
                  className={FIELD_CLASS}
                />
                <span className="mt-1 block text-xs text-muted-foreground">
                  Plural API ids, comma separated — find them in Strapi under Content-Type Builder. Reload collections
                  checks each name against the instance and shows how many entries it holds.
                </span>
                {typedCollections.length > 0
                  ? (
                      <ul className="mt-2 space-y-1">
                        {typedCollections.map(collection => (
                          <li
                            key={collection}
                            className="flex items-center gap-2 rounded-md px-1 py-1 text-sm"
                          >
                            {collection}
                            <CollectionVerdict check={checkFor(collection)} />
                          </li>
                        ))}
                      </ul>
                    )
                  : null}
              </>
            )}
      </div>

      <label className="block">
        <span className="text-sm font-medium text-foreground/80">Include linked records</span>
        <input
          type="text"
          value={populate}
          onChange={e => setPopulate(e.target.value)}
          placeholder="*"
          className={FIELD_CLASS}
        />
        <span className="mt-1 block text-xs text-muted-foreground">
          Strapi calls this “populate”. An entry's links to other records — an event's venue, its category, its images —
          come back as bare id numbers unless you ask for them. Leave it as
          {' '}
          <span className="font-mono">*</span>
          {' '}
          to pull one level of links, so a synced event reads “at The Marlow” instead of “venue 42”. Name specific
          links instead (
          <span className="font-mono">venue,category</span>
          ) to keep the documents smaller, or clear it to store ids only.
        </span>
      </label>
      <label className="block">
        <span className="text-sm font-medium text-foreground/80">Entries per page</span>
        <input
          type="number"
          min={1}
          max={100}
          value={pageSize}
          onChange={e => setPageSize(Math.max(1, Math.min(100, Number.parseInt(e.target.value, 10) || 1)))}
          className={FIELD_CLASS}
        />
        <span className="mt-1 block text-xs text-muted-foreground">
          Strapi caps a page at 100 by default. The sync walks every page until the collection is exhausted.
        </span>
      </label>
    </AddSourceDialogFrame>
  );
}

/**
 * Route each connector to the form its config schema actually needs.
 * @param root0
 * @param root0.kind
 * @param root0.connector
 * @param root0.existing
 * @param root0.connectInfo
 * @param root0.pasteFirst
 * @param root0.onClose
 * @param root0.onAdded
 */
function AddSourceDialog({
  kind,
  connector,
  existing,
  connectInfo,
  pasteFirst = false,
  onClose,
  onAdded,
}: {
  kind: string;
  connector: ConnectorTile | null;
  /** The source being edited, or null when adding a new one. */
  existing?: Source | null;
  /** What the server says about this connector's login and stored credential, for the add form. */
  connectInfo?: ConnectInfo;
  /** Open with the first credential input focused. */
  pasteFirst?: boolean;
  onClose: () => void;
  /** Called after a save. */
  onAdded: (saved?: SavedSource) => Promise<void> | void;
}) {
  const connectorName = connector?.name ?? kind;
  const source = existing ?? null;
  // One form per connector, used for both jobs: an edit that could not offer the
  // same fields as the add would be a second place for the config to drift.
  const title = source ? `${connectorName} settings` : `Connect ${connectorName}`;
  const lead = <IntegrationLogo brand={connector?.brand} name={connectorName} icon={connectorIcon(connector?.icon ?? '')} size="sm" />;
  if (kind === 'strapi') {
    return <AddStrapiSourceDialog kind={kind} title={title} lead={lead} existing={source} onClose={onClose} onAdded={onAdded} />;
  }
  // Named rather than inferred from an empty field list, so a connector left
  // out of CONFIG_FIELDS by mistake does not quietly get the crawler's form.
  // `web`'s crawl toggle hides and shows a second field, which a flat list of
  // inputs cannot express.
  if (kind === 'web') {
    return <AddWebSourceDialog kind={kind} title={title} lead={lead} existing={source} onClose={onClose} onAdded={onAdded} />;
  }
  // Every other connector describes its own fields, so one form renders them all.
  const fields = configFieldsFor(kind);
  return (
    <AddConfigurableSourceDialog
      kind={kind}
      title={title}
      lead={lead}
      fields={fields}
      existing={source}
      connectInfo={connectInfo}
      pasteFirst={pasteFirst}
      onClose={onClose}
      onAdded={onAdded}
    />
  );
}

/** What `/rpc/sources/:id/credentials` says about connecting at the vendor. */
type ConnectOption = {
  provider: string;
  label: string;
  configured: boolean;
  requiredEnv: string[];
  /** Whether a workspace may save its own login app for this vendor; absent from an older server. */
  bringYourOwnApp?: boolean;
};

/**
 * Whether the server sent a connect option, read defensively: an older
 * server sends nothing here and the paste form stays.
 * @param value - `data.connect` off the credentials read.
 */
function isConnectOption(value: unknown): value is ConnectOption {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const v = value as Record<string, unknown>;
  return typeof v.provider === 'string'
    && typeof v.label === 'string'
    && typeof v.configured === 'boolean'
    && Array.isArray(v.requiredEnv);
}
