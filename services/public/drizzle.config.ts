import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/public/src/schema.ts',
  out: './services/public/migrations',
});
