CREATE TABLE IF NOT EXISTS "execution_traces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"flow_id" varchar(255) NOT NULL,
	"request_text" text NOT NULL,
	"status" varchar(16) DEFAULT 'running' NOT NULL,
	"intent" varchar(128),
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" varchar(128),
	"fallback_used" boolean DEFAULT false NOT NULL,
	"final_response" text,
	"duration_ms" numeric(20, 0),
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "execution_trace_events" (
	"sequence" bigserial PRIMARY KEY NOT NULL,
	"execution_id" uuid NOT NULL REFERENCES "execution_traces"("id") ON DELETE CASCADE,
	"stage" varchar(128) NOT NULL,
	"status" varchar(16) NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_ms" numeric(20, 0),
	"input" jsonb,
	"output" jsonb,
	"error" text,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_trace_events_execution_sequence_idx"
	ON "execution_trace_events" ("execution_id", "sequence");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_traces_started_at_idx"
	ON "execution_traces" ("started_at");
