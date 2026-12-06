import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/notifications/src/schema.ts',
  out: './services/notifications/migrations',
});
