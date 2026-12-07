CREATE TABLE IF NOT EXISTS "ai_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "conversation_key" varchar(255) NOT NULL,
  "summary" text NOT NULL DEFAULT '',
  "booking_state" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_conversations_owner_key_uidx"
  ON "ai_conversations" ("owner_user_id", "conversation_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ai_conversation_messages" (
  "id" bigserial PRIMARY KEY,
  "conversation_id" uuid NOT NULL REFERENCES "ai_conversations"("id") ON DELETE CASCADE,
  "role" varchar(16) NOT NULL,
  "content" text NOT NULL,
  "sent_by_ai" boolean NOT NULL DEFAULT false,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_conversation_messages_conversation_id_id_idx"
  ON "ai_conversation_messages" ("conversation_id", "id");
