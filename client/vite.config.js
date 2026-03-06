import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Local dev: proxy API calls to wrangler dev (port 8787)
      '/api': 'http://localhost:8787',
    },
    historyApiFallback: true,
  },
  build: {
    outDir: 'dist',
  },
});
