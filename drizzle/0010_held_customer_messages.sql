CREATE TABLE IF NOT EXISTS "held_customer_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "conversation_key" varchar(255) NOT NULL,
  "customer_message" text NOT NULL,
  "reason" text NOT NULL,
  "execution_id" uuid NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'held_for_human_reply',
  "retry_count" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "held_customer_messages_owner_status_created_idx"
  ON "held_customer_messages" ("owner_user_id", "status", "created_at");
