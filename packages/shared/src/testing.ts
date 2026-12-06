import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Db } from './db';

export { createMemoryBroker } from './broker-memory';

/**
 * A throwaway in-process PostgreSQL (PGlite) with real migrations applied.
 * Tests never touch any PostgreSQL server installed on the machine.
 */
export async function createTestDb(migrationsFolder: string) {
  const client = new PGlite();
  const database = drizzle(client);
  await migrate(database, { migrationsFolder });
  return { db: database as unknown as Db, close: () => client.close() };
}
