import type { RunHeader, RunLogData, RunLogEvent } from '@/libs/worker/runLog';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import '@/styles/global.css';

vi.mock('@/libs/Orpc', () => ({
  client: { runs: { log: vi.fn(async () => ({ header: null, events: [], tasks: [], calls: [], cursor: 0 })) } },
}));

vi.mock('@/libs/I18nNavigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  usePathname: () => '/dashboard/runs/435',
  Link: ({ children, ...props }: React.ComponentProps<'a'>) => <a {...props}>{children}</a>,
}));

const { RunDetail } = await import('./RunDetail');

/**
 * ONE HEADER FOR A RUN (2026-09-30, run #435): titled by what it does, never
 * by the worker's machine id, which moves into the facts; one status line
 * (seat, started, elapsed); and what it is doing now. Fixture run, fictional.
 */

function header(over: Partial<RunHeader> = {}): RunHeader {
  return {
    kind: 'worker',
    ref: '435',
    id: 435,
    title: 'Room PDF export',
    taskId: 'northwind-t275',
    seat: 'Engineer',
    objective: 'Add a PDF export to the room share menu. '.repeat(20),
    status: 'running',
    attempt: 1,
    startedAt: new Date(Date.now() - 125_000).toISOString(),
    endedAt: null,
    cents: 184,
    model: 'claude-sonnet-4-6',
    prUrl: 'https://github.com/example/northwind-portal/pull/27',
    error: null,
    summary: null,
    links: [],
    logLinks: { stream: null, stderr: null, checks: {} },
    attach: null,
    progress: { phase: null, note: null, log: [] },
    checks: [],
    failures: [],
    ...over,
  };
}

function ev(seq: number, phase: string, fields: Record<string, unknown> = {}): RunLogEvent {
  return { seq, ts: new Date(Date.now() - 100_000 + seq * 1000).toISOString(), phase, step: null, level: null, message: null, fields };
}

function data(over: Partial<RunHeader> = {}): RunLogData {
  return {
    header: header(over),
    events: [
      ev(1, 'claim'),
      ev(2, 'claude', { note: 'model=sonnet' }),
      ev(3, 'claude.text', { text: 'Reading the share menu first.' }),
      ev(4, 'claude.tool', { tool: 'Read', target: 'src/features/rooms/ShareMenu.tsx', ok: true }),
      ev(5, 'claude.text', { text: 'Tests written.\nAPI side passes, 7 of 7. Now the web side: theme helpers.' }),
    ],
    tasks: [],
    calls: [],
    cursor: 5,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/dashboard/runs/435');
});

describe('the run\'s header', () => {
  it('is titled by what the run does, with the machine id among the facts', async () => {
    render(<RunDetail initial={data()} pollMs={60_000} />);

    await expect.element(page.getByRole('heading', { level: 1, name: 'Room PDF export' })).toBeVisible();
    await expect.element(page.getByTestId('run-context-task')).toHaveTextContent('RUN-435 · northwind-t275');

    expect(document.querySelector('h1')?.textContent).not.toContain('northwind-t275');
  });

  it('reads one status line: seat, then elapsed', async () => {
    render(<RunDetail initial={data()} pollMs={60_000} />);

    await expect.element(page.getByText('Engineer', { exact: true })).toBeVisible();
    await expect.element(page.getByTestId('run-elapsed')).toHaveTextContent(/^2m \d\ds$/);
  });

  it('pins Now above the steps: the running step and the engineer\'s latest line', async () => {
    render(<RunDetail initial={data()} pollMs={60_000} />);

    await expect.element(page.getByTestId('run-now')).toHaveTextContent('Now · Claude Code');
    await expect.element(page.getByTestId('run-now-say')).toHaveTextContent('API side passes, 7 of 7. Now the web side: theme helpers.');
  });

  it('draws no Now once the run stops', async () => {
    render(<RunDetail initial={data({ status: 'completed', endedAt: new Date().toISOString() })} pollMs={60_000} />);

    await expect.element(page.getByTestId('run-title-block')).toBeVisible();

    expect(document.querySelector('[data-testid="run-now"]')).toBeNull();
  });

  it('keeps the contract to two lines until asked', async () => {
    render(<RunDetail initial={data()} pollMs={60_000} />);

    await expect.element(page.getByTestId('run-contract')).toBeVisible();

    const text = document.querySelector('[data-testid="run-contract"] p') as HTMLElement;

    expect(text.className).toContain('line-clamp-2');

    await userEvent.click(page.getByTestId('run-contract-toggle'));

    expect(text.className).not.toContain('line-clamp-2');
    await expect.element(page.getByTestId('run-contract-toggle')).toHaveTextContent('Hide contract');
  });
});

describe('the pull request, on a fact row', () => {
  it('has no preview: it opens GitHub in a new tab', async () => {
    render(<RunDetail initial={data()} pollMs={60_000} />);

    await expect.element(page.getByRole('link', { name: 'PR #27' })).toHaveAttribute('target', '_blank');

    expect(document.querySelector('[data-fact="related:pr"] [data-testid="open-in-preview"]')).toBeNull();
  });
});
