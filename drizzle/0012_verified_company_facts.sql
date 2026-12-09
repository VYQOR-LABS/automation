CREATE TABLE IF NOT EXISTS "verified_company_facts" (
  "id" varchar(32) PRIMARY KEY,
  "facts" jsonb NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO "verified_company_facts" ("id", "facts")
VALUES (
  'default',
  '{"companyName":"VYQOR LABS","website":"https://vyqor.co.ke","businessHours":"","timeZone":"Africa/Nairobi","contactRoutes":[]}'::jsonb
)
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "urgent_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "execution_id" uuid NOT NULL UNIQUE REFERENCES "execution_traces"("id") ON DELETE CASCADE,
  "conversation_key" varchar(255) NOT NULL,
  "status" varchar(16) NOT NULL DEFAULT 'open',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "urgent_conversations_status_created_idx"
  ON "urgent_conversations" ("status", "created_at");
