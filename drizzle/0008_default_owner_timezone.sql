ALTER TABLE "users" ALTER COLUMN "timezone" SET DEFAULT 'Africa/Nairobi';
UPDATE "users" SET "timezone" = 'Africa/Nairobi' WHERE "timezone" IS NULL OR "timezone" = 'UTC';
