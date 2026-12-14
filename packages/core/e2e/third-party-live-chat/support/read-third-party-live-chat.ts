#!/usr/bin/env tsx
/**
 * Print what the database stored for one third-party live chat, as one JSON line on
 * stdout: its state, why it ended, and how its close on the provider went.
 * The e2e reads it to check the stored row, not only the API's answer.
 *
 * Run by e2e/third-party-live-chat/third-party-live-chat-api.spec.ts:
 *   npx dotenv -c -- npx tsx e2e/third-party-live-chat/support/read-third-party-live-chat.ts <chatId>
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import 'dotenv/config';

async function main(): Promise<void> {
  const chatId = Number(process.argv[2]);
  if (!Number.isSafeInteger(chatId)) {
    throw new TypeError('Give the chat id as the first argument.');
  }
  const [chat] = await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.id, chatId));
  if (!chat) {
    throw new Error(`No third-party live chat ${chatId}.`);
  }
  const messages = await db.select({ direction: thirdPartyLiveChatMessageSchema.direction, status: thirdPartyLiveChatMessageSchema.status }).from(thirdPartyLiveChatMessageSchema).where(eq(thirdPartyLiveChatMessageSchema.chatId, chatId)).orderBy(thirdPartyLiveChatMessageSchema.id);
  process.stdout.write(`${JSON.stringify({
    state: chat.state,
    conversationId: chat.conversationId,
    endedReason: chat.endedReason,
    provider: chat.provider,
    providerConversationId: chat.providerConversationId,
    firstRepReplyAt: chat.firstRepReplyAt,
    providerCloseOutcome: chat.providerCloseOutcome,
    messages,
  })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[read-third-party-live-chat] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
