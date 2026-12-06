import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/registration/src/schema.ts',
  out: './services/registration/migrations',
});
