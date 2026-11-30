import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export type AppDb = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  db: AppDb;
  sqlite: Database.Database;
}

export function createDb(databasePath: string): DbHandle {
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  }

  const sqlite = new Database(databasePath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  return { db: drizzle(sqlite, { schema }), sqlite };
}

export function runMigrations(db: AppDb, migrationsPath: string): void {
  migrate(db, { migrationsFolder: resolve(migrationsPath) });
}
