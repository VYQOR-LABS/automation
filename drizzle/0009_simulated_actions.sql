CREATE TABLE "simulated_actions" (
  "id" uuid PRIMARY KEY NOT NULL,
  "action_type" varchar(64) NOT NULL,
  "resource_id" varchar(255),
  "conversation_key" varchar(255),
  "payload" jsonb NOT NULL,
  "simulated_result" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
