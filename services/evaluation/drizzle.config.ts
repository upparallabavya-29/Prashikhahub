import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/evaluation/src/schema.ts',
  out: './services/evaluation/migrations',
});
