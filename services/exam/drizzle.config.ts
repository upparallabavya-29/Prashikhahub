import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/exam/src/schema.ts',
  out: './services/exam/migrations',
});
