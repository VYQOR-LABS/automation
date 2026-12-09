CREATE TABLE IF NOT EXISTS "business_knowledge_bases" (
  "id" varchar(32) PRIMARY KEY,
  "content" text NOT NULL DEFAULT '',
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "business_knowledge_gaps" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "question" text NOT NULL,
  "normalized_question" varchar(512) NOT NULL UNIQUE,
  "occurrences" integer NOT NULL DEFAULT 1,
  "first_seen_at" timestamptz NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "business_knowledge_gaps_open_frequency_idx"
  ON "business_knowledge_gaps" ("resolved_at", "occurrences", "last_seen_at");
