CREATE TABLE IF NOT EXISTS "whatsapp_booking_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "sender_phone" varchar(32) NOT NULL,
  "state" jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_booking_conversations_owner_sender_uidx"
  ON "whatsapp_booking_conversations" ("owner_user_id", "sender_phone");

CREATE TABLE IF NOT EXISTS "whatsapp_processed_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "sender_phone" varchar(32) NOT NULL,
  "external_message_id" varchar(255) NOT NULL,
  "response" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_processed_messages_owner_sender_external_uidx"
  ON "whatsapp_processed_messages" ("owner_user_id", "sender_phone", "external_message_id");
