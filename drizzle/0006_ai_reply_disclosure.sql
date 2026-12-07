ALTER TABLE "messages"
  ADD COLUMN IF NOT EXISTS "sent_by_ai" boolean NOT NULL DEFAULT false;
--> statement-breakpoint

ALTER TABLE "whatsapp_processed_messages"
  ADD COLUMN IF NOT EXISTS "sent_by_ai" boolean NOT NULL DEFAULT false;
