import type { AgentEvent, RuntimeContext } from '../types';
import { describe, expect, it } from 'vitest';
import { MAX_CARD_DATA_CHARS, putCardTool } from './putCard';

type Invokable = { invoke: (input: Record<string, unknown>) => Promise<string> };

function putCardWith(events: AgentEvent[]): Invokable {
  return putCardTool({ emit: (event: AgentEvent) => events.push(event) } as unknown as RuntimeContext) as unknown as Invokable;
}

describe('put_card', () => {
  it('emits the card with its data untouched', async () => {
    const events: AgentEvent[] = [];

    await putCardWith(events).invoke({ card: 'invoice', data: { lines: [{ id: 'line-1' }], total: 12 } });

    expect(events).toEqual([{ type: 'data_card', card: 'invoice', data: { lines: [{ id: 'line-1' }], total: 12 } }]);
  });

  it('takes a card with no data', async () => {
    const events: AgentEvent[] = [];

    await putCardWith(events).invoke({ card: 'balance' });

    expect(events).toEqual([{ type: 'data_card', card: 'balance', data: {} }]);
  });

  it('adds no card when the data is too large, and says to send ids', async () => {
    const events: AgentEvent[] = [];

    const said = await putCardWith(events).invoke({ card: 'invoice', data: { text: 'x'.repeat(MAX_CARD_DATA_CHARS) } });

    expect(events).toEqual([]);
    expect(said).toContain('Send ids');
  });
});
