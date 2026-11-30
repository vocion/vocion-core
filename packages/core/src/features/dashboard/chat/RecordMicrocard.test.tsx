import type { TurnRecord } from '@/libs/chat/turnRecord';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { RecordMicrocard } from './RecordMicrocard';

/**
 * The chat's microcard: one line per record a turn filed or changed. Fixtures
 * are fictional.
 */

const filed: TurnRecord = { id: 265, title: 'Fix the header overflow', href: '/dashboard/objects/265', filed: true, change: null };

beforeEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
});

afterEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
});

describe('the record microcard under a chat turn', () => {
  it('is one line, the number and the title, and opens the record in the pane', async () => {
    await render(<RecordMicrocard record={filed} />);

    const card = page.getByTestId('record-microcard');

    await expect.element(card).toHaveTextContent('#265');
    await expect.element(card).toHaveTextContent('Fix the header overflow');

    await page.getByTestId('record-microcard-open').click();

    expect(new URLSearchParams(window.location.search).get('preview')).toBe('object:265');
  });

  it('says what a change wrote, from the version it made, and opens that version', async () => {
    await render(<RecordMicrocard record={{ ...filed, filed: false, change: { fields: ['acceptance'], version: 3, historyRef: '265@3' } }} />);

    const change = page.getByTestId('record-microcard-change');

    await expect.element(change).toHaveTextContent('Changed acceptance · v3');

    await change.click();

    expect(new URLSearchParams(window.location.search).get('preview')).toBe('record_history:265@3');
  });
});
