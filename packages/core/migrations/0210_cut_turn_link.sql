-- A turn cut at a surface's time limit (`ask_workspace`,
-- services/chat/workspaceTurn.ts) is stored as two rows: the `truncated` row a
-- caller holds the id of, then the `continued` or `failed` row the run writes
-- when it ends. Nothing tied the two together, so a reader had to guess by
-- order, and a run that ended with nothing more to say wrote no second row at
-- all and read as still running for good (services/chat/turnReadback.ts).
--
-- `continues_message_id`: on the second row, the id of the cut row it ends.
-- `settled_at`: on the cut row, when its run ended with no more text.
-- Both nullable, both read by the turn read-back only: nothing shown in the
-- chat or replayed to the model reads them. No foreign key: both rows belong
-- to one conversation, which already cascades, and a validated constraint
-- would scan the table to add a column every existing row leaves NULL.
ALTER TABLE "conversation_message" ADD COLUMN IF NOT EXISTS "continues_message_id" integer;
--> statement-breakpoint
ALTER TABLE "conversation_message" ADD COLUMN IF NOT EXISTS "settled_at" timestamp;
