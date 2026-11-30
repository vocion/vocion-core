import { setRequestLocale } from 'next-intl/server';
import { notFound, redirect } from 'next/navigation';
import { TitleBar } from '@/features/dashboard/TitleBar';
import { WikiView } from '@/features/dashboard/wiki/WikiView';
import { clerkAuth as auth } from '@/libs/Auth';
import { readPageForOrg } from '@/services/PluginService';

/**
 * One item of a workspace page — `/dashboard/p/<slug>/<id>`: one dashboard of
 * a dashboards page, or one page of a wiki.
 *
 * Sibling of `../page.tsx` rather than a branch inside it: these take an id
 * in the path, and the page itself does not.
 * @param props - Next's route props.
 * @param props.params - `{locale, slug, id}` — the page slug and the item.
 */
export default async function WorkspacePageItem(props: {
  params: Promise<{ locale: string; slug: string; id: string }>;
}) {
  const { locale, slug, id } = await props.params;
  setRequestLocale(locale);
  const { orgId } = await auth();
  if (!orgId) {
    redirect('/api/auth/signout?callbackUrl=/sign-in');
  }

  const manifest = await readPageForOrg(slug, orgId);
  // One dashboard of a dashboards page, by its artifact id.
  if (manifest?.archetype === 'dashboards') {
    if (!/^\d+$/.test(id)) {
      return notFound();
    }
    const { DashboardById } = await import('@/features/dashboard/dashboards/DashboardsPage');
    return (await DashboardById({ orgId, manifest, id: Number(id) })) ?? notFound();
  }
  // A wiki page by slug: the same rail, this page open.
  if (manifest?.archetype === 'wiki' && manifest.source?.kind === 'artifacts' && manifest.source.folder) {
    const { loadWikiReadingPages } = await import('@/services/wiki/wikiReading');
    const { wikiSlug } = await import('@/services/wiki/WikiService');
    const pageSlug = wikiSlug(id);
    const pages = await loadWikiReadingPages(orgId, manifest.source.folder, { withBodyFor: pageSlug });
    const current = pages.find(p => p.slug === pageSlug) ?? null;
    if (!current) {
      return notFound();
    }
    const guide = await readPageForOrg(`${manifest.slug}-guide`, orgId);
    return (
      <>
        <TitleBar title={manifest.title} description={manifest.description} />
        <WikiView
          base={`/dashboard/p/${manifest.slug}`}
          pages={pages}
          current={current}
          guideHref={guide ? `/dashboard/p/${guide.slug}` : null}
          askAgentSlug="wiki-researcher"
          editBase="/dashboard/artifacts"
        />
      </>
    );
  }
  return notFound();
}
