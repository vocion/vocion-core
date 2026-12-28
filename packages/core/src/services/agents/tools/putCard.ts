import type { RuntimeContext } from '../types';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

export const MAX_CARD_DATA_CHARS = 4000;

export function putCardTool(ctx: RuntimeContext) {
  return tool(
    async ({ card, data }) => {
      if (JSON.stringify(data).length > MAX_CARD_DATA_CHARS) {
        return 'Too much data, so no card was added. Send ids, not full records.';
      }
      ctx.emit({ type: 'data_card', card, data });
      return 'Card added. Now write the reply once.';
    },
    {
      name: 'put_card',
      description: 'Show a data card under your reply, drawn by the app the person is using (an invoice, say: card "invoice", data { "id": "inv_1" }). Use only card names your instructions give, with the data they say. Call it before you write the reply, and write no text before the call. It shows something and runs nothing: for a button the person taps, use recommend_action.',
      schema: z.object({
        card: z.string().min(1).max(64).describe('The card\'s name, exactly as your instructions give it.'),
        data: z.record(z.string(), z.unknown()).default({}).describe('What the card shows, in the shape your instructions give for it. Ids, not full records.'),
      }),
      metadata: { alwaysLoaded: true },
    },
  );
}
