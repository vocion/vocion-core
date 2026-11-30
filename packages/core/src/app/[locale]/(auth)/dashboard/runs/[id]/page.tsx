import { setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { RunDetail } from '@/features/dashboard/runs/RunDetail';
import { clerkAuth as auth } from '@/libs/Auth';
import { readRunLog } from '@/services/runs/RunLogService';

/**
 * A run's own page, read like a runner page: its steps, each opening onto its
 * log, live while the run is (backlog 036). `<id>` is a worker run;
 * `agent-<id>` is an agent run (mission_run) in the same log.
 * @param props
 * @param props.params
 */
export default async function RunPage(props: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await props.params;
  setRequestLocale(locale);
  const { orgId } = await auth();
  if (!orgId) {
    redirect('/api/auth/signout?callbackUrl=/sign-in');
  }
  const data = await readRunLog(orgId, id);
  if (!data) {
    return notFound();
  }
  // No title bar above it: the run is the page's title.
  return <RunDetail initial={data} />;
}
