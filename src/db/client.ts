import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { config } from '../config.js';
import * as schema from './schema.js';

const sql = postgres(config.databaseUrl, {
  max: 10,
  ssl: config.nodeEnv === 'production' ? 'require' : false,
});

export const db = drizzle(sql, {
  schema,
  logger: false,
});

export const closeDatabase = () => sql.end();

export type Database = typeof db;
