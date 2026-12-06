import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/cards/src/schema.ts',
  out: './services/cards/migrations',
});
