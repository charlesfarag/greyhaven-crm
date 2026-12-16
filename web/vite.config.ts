import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  // The UI imports the server's dependency-free domain rules so board moves and API calls use the same code.
  resolve: { alias: { '@domain': fileURLToPath(new URL('../server/src/domain', import.meta.url)) } },
  server: { port: 5173, proxy: { '/api': 'http://localhost:3000', '/auth': 'http://localhost:3000' } },
});
