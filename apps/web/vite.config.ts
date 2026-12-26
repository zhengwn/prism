import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = 'http://127.0.0.1:' + (process.env.PRISM_SERVER_PORT || '8787');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    // Do not expose the service data directory via Vite's workspace file server.
    fs: {
      allow: ['./', '../../node_modules/', '../../packages/contracts/dist/', '../../packages/markdown/dist/']
        .map(path => fileURLToPath(new URL(path, import.meta.url))),
      deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.git/**', '**/*.db*', '**/*.sqlite*'],
    },
    // Keep the browser-facing Host so Fastify can compare it with Origin.
    proxy: { '/health': api, '/api': { target: api, changeOrigin: false } },
  },
});
