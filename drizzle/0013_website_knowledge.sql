CREATE TABLE IF NOT EXISTS "website_knowledge_pages" (
  "url" text PRIMARY KEY,
  "title" text NOT NULL,
  "content_hash" varchar(64) NOT NULL,
  "last_read_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "website_knowledge_facts" (
  "id" varchar(64) PRIMARY KEY,
  "source_type" varchar(32) NOT NULL DEFAULT 'website',
  "source_url" text NOT NULL REFERENCES "website_knowledge_pages"("url") ON DELETE CASCADE,
  "source_title" text NOT NULL,
  "category" varchar(64) NOT NULL,
  "content" text NOT NULL,
  "status" varchar(32) NOT NULL DEFAULT 'shareable',
  "content_hash" varchar(64) NOT NULL UNIQUE,
  "last_read_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "website_knowledge_facts_status_category_idx"
  ON "website_knowledge_facts" ("status", "category");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "website_knowledge_facts_source_url_idx"
  ON "website_knowledge_facts" ("source_url");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "website_knowledge_ignored_content" (
  "id" varchar(64) PRIMARY KEY,
  "source_url" text NOT NULL,
  "reason" varchar(64) NOT NULL,
  "content_hash" varchar(64) NOT NULL,
  "last_seen_at" timestamptz NOT NULL DEFAULT now()
);
