import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Relative base: the app works at a domain root and below a path prefix of a reverse proxy.
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:8099' },
  },
  build: {
    chunkSizeWarningLimit: 1200,
  },
});
