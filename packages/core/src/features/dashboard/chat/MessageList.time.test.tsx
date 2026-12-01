import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import messages from '@/locales/fr.json';

/**
 * Message times read in the page's language (AG-3651): a person on a French
 * page sees "9:04" or "14:04" beside each message, never the English
 * "2:04 PM" their browser would pick. Fixtures are fictional: Northwind.
 */

vi.mock('@/libs/I18nNavigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/fr/dashboard/chat',
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('@/libs/Orpc', () => ({ client: { preview: { status: async () => ({}) } } }));

const { MessageList } = await import('./MessageList');

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response));
  // The clock reads noon on Dec 1, 2026, on the viewer's own clock, so "a minute
  // ago" is today whenever the suite runs, even in the first second after midnight.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(2026, 11, 1, 12, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('message times on a French page', () => {
  it('writes both the person\'s and the agent\'s time in French', async () => {
    const sent = Date.now() - 60_000;
    const { container } = await render(
      <NextIntlClientProvider locale="fr" messages={messages}>
        <MessageList
          messages={[
            { role: 'user', content: 'Qui gère Northwind ?', createdAt: sent },
            { role: 'assistant', content: 'Pat Reyes gère Northwind.', createdAt: sent },
          ]}
          agentName="Northwind lead"
          conversationId={null}
        />
      </NextIntlClientProvider>,
    );

    const french = new Intl.DateTimeFormat('fr', { hour: 'numeric', minute: '2-digit' }).format(sent);
    const shown = Array.from(container.querySelectorAll('[data-testid="message-time"]'), node => node.textContent);

    expect(shown).toEqual([french, french]);
  });
});
