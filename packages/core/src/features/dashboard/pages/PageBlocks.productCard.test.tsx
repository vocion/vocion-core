import type { PageField, PageRow } from '@/libs/workspace/pages';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import '@/styles/global.css';

/**
 * A block card whose facts are places, in a real browser (the products red
 * team, 2026-09-28): name and a small mark, what it is for, the one thing
 * that needs you, what is underway, what last shipped, then stage and health,
 * each fact that declares an `href` a place you can go from the card, not
 * from ⋯. Fictional products; the lines are on the rows as a page's derive
 * step would leave them.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {} }),
}));
vi.mock('@/libs/I18nNavigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));

const { PageBlocks } = await import('./PageBlocks');

function field(over: Partial<PageField> & Pick<PageField, 'key'>): PageField {
  return { label: over.key, format: 'text', total: false, priority: 1, hideWhenConstant: false, hideWhenEmpty: true, detail: false, ...over } as PageField;
}

const FIELDS: PageField[] = [
  field({ key: 'title' }),
  field({ key: 'icon', from: 'meta.icon', format: 'icon' }),
  field({ key: 'tagline', from: 'meta.tagline' }),
  field({ key: 'attention', from: 'meta.attentionLine', emphasis: 'strong', toneFrom: 'meta.attentionTone', breakBefore: true, href: ['/dashboard/p/roadmap?product={meta.slug}#{meta.attentionTab}', '/dashboard/objects/{id}'] }),
  field({ key: 'inProgress', from: 'meta.inProgressLine', breakBefore: true, href: '/dashboard/p/roadmap?product={meta.slug}#in-progress' }),
  field({ key: 'backlog', from: 'meta.backlogLine', href: '/dashboard/p/roadmap?product={meta.slug}#proposed' }),
  field({ key: 'workNone', from: 'meta.workNoneLine' }),
  field({ key: 'latest', from: 'meta.latestReleaseLine', breakBefore: true, href: '/dashboard/objects/{meta.latestReleaseId}' }),
  field({ key: 'latestWhen', from: 'meta.latestReleaseAt', format: 'relative' }),
  field({ key: 'stage', from: 'meta.lifecycle', breakBefore: true }),
  field({ key: 'health', from: 'meta.healthLabel', toneFrom: 'meta.healthTone' }),
  field({ key: 'owner', from: 'meta.accountableUser', detail: true }),
];
const PRIMARY = { field: 'title', thumb: 'icon', subtitle: ['tagline', 'attention', 'inProgress', 'backlog', 'workNone', 'latest', 'latestWhen', 'stage', 'health'] };

const NOW = new Date('2026-09-24T12:00:00Z');

const PRODUCTS: PageRow[] = [
  {
    id: 7,
    title: 'Ledger',
    status: null,
    createdAt: null,
    meta: {
      slug: 'ledger',
      icon: 'send',
      tagline: 'Close the month without the spreadsheet',
      attentionLine: 'Review 2 decisions',
      attentionTone: 'warn',
      attentionTab: 'proposed',
      inProgressLine: '1 change in progress',
      backlogLine: '3 open requests',
      latestReleaseLine: 'Latest: CSV export for the trial balance',
      latestReleaseId: 20,
      latestReleaseAt: '2026-09-24T04:00:00Z',
      lifecycle: 'Internal testing',
      healthLabel: 'Health check outdated',
      healthTone: 'warn',
      accountableUser: 'owner@northwind.example',
    },
  },
  {
    id: 8,
    title: 'Dispatch',
    status: null,
    createdAt: null,
    meta: {
      slug: 'dispatch',
      icon: 'layers',
      tagline: 'Route field jobs to the nearest crew',
      // A decision with no tab to land on: the card falls back to the record.
      attentionLine: 'Review 1 decision',
      workNoneLine: 'No work tracked here',
      lifecycle: 'Live',
      healthLabel: 'Health unavailable · Connect monitoring',
    },
  },
];

async function board() {
  render(
    <div className="mx-auto max-w-[1200px] p-6">
      <PageBlocks rows={PRODUCTS} fields={FIELDS} primary={PRIMARY} rowLink="/dashboard/objects/{id}" rowActions={[{ label: 'Wiki', href: '/dashboard/p/wiki' }]} rowActionsAs="menu" now={NOW.getTime()} />
    </div>,
  );

  await expect.element(page.getByText('Ledger', { exact: true })).toBeInTheDocument();
}

function card(name: string): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="block-card"]')].find(el => el.textContent?.includes(name))!;
}

describe('the card is several destinations, not one big link', () => {
  it('is not itself a link, and never nests one link in another', async () => {
    await board();

    expect(card('Ledger').tagName).not.toBe('A');
    expect(document.querySelectorAll('a a')).toHaveLength(0);
  });

  it('opens the record from its name', async () => {
    await board();
    const title = card('Ledger').querySelector('[data-testid="block-title-link"]');

    expect(title?.getAttribute('href')).toBe('/dashboard/objects/7');
  });

  it('opens each linked fact where its field says, filled from the row', async () => {
    await board();
    const ledger = card('Ledger');
    const href = (key: string) => ledger.querySelector(`[data-testid="fact-link-${key}"]`)?.getAttribute('href');

    expect(href('attention')).toBe('/dashboard/p/roadmap?product=ledger#proposed');
    expect(href('inProgress')).toBe('/dashboard/p/roadmap?product=ledger#in-progress');
    expect(href('backlog')).toBe('/dashboard/p/roadmap?product=ledger#proposed');
    expect(href('latest')).toBe('/dashboard/objects/20');
  });

  it('falls back to the next href when the row cannot fill the first', async () => {
    await board();

    expect(card('Dispatch').querySelector('[data-testid="fact-link-attention"]')?.getAttribute('href')).toBe('/dashboard/objects/8');
  });
});

describe('what the card says, in order', () => {
  it('reads purpose, attention, work, latest release, then stage and health, one line each', async () => {
    await board();
    const lines = [...card('Ledger').querySelectorAll('[data-testid="block-line"]')].map(l => l.textContent?.replace(/\s*·\s*/g, ' · ').replace(/\s+/g, ' ').trim());

    expect(lines).toEqual([
      'Close the month without the spreadsheet',
      'Review 2 decisions',
      '1 change in progress · 3 open requests',
      'Latest: CSV export for the trial balance · 8h ago',
      'Internal testing · Health check outdated',
    ]);
  });

  it('drops a line the row has nothing for, rather than drawing it empty', async () => {
    await board();
    const text = card('Dispatch').textContent ?? '';

    expect(text).toContain('No work tracked here');
    expect(text).toContain('Health unavailable · Connect monitoring');
    expect(text).not.toContain('Latest');
    expect(text).not.toContain('—');
  });

  it('draws the mark small beside the name, not as a full-height strip', async () => {
    await board();
    const mark = card('Ledger').querySelector<HTMLElement>('[data-testid="block-mark"]')!;

    expect(mark.getBoundingClientRect().width).toBeLessThanOrEqual(32);
    expect(card('Ledger').querySelector('[data-testid="block-thumb"]')).toBeNull();
  });

  it('never scrolls sideways on a phone', async () => {
    await page.viewport(390, 844);
    await board();

    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);
  });
});
