import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the five services (and the notification service) are reached through /svc/<name>/,
// the same prefixes nginx.conf uses in production, so the app has one way of addressing them.
const target = (port: number) => ({
  target: `http://localhost:${port}`,
  changeOrigin: true,
  rewrite: (path: string) => path.replace(/^\/svc\/[a-z]+/, ''),
});

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/svc/registration': target(3001),
      '/svc/exam': target(3002),
      '/svc/evaluation': target(3003),
      '/svc/cards': target(3004),
      '/svc/public': target(3005),
      '/svc/notifications': target(3006),
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
