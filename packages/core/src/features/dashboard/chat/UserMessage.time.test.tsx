import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { UserMessage } from './UserMessage';

/**
 * The person's message says when it was sent, quietly under its bubble
 * (AG-3651). Fixtures are fictional.
 */
describe('the time under the person\'s message', () => {
  // The clock reads noon on Dec 1, 2026, on the viewer's own clock, so "a minute
  // ago" is today whenever the suite runs, even in the first second after midnight.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 1, 12, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows when it was sent, the time alone for today', async () => {
    const sent = Date.now() - 60_000;
    await render(<UserMessage content="Who owns Northwind?" timestamp={sent} />);

    // The whole text, so a date drawn in front of today's time fails here.
    await expect.element(page.getByTestId('user-message').getByTestId('message-time')).toHaveTextContent(new RegExp(`^${new Date(sent).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}$`));
  });

  it('draws no time when the message has none, rather than a made-up one', async () => {
    await render(<UserMessage content="Who owns Northwind?" />);

    await expect.element(page.getByText('Who owns Northwind?')).toBeInTheDocument();
    expect(page.getByTestId('message-time').query()).toBeNull();
  });
});
