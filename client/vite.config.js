import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createShipriSeoPlugin } from './src/seo/vite-seo-plugin.js';

export default defineConfig({
  plugins: [react(), createShipriSeoPlugin()],
  server: {
    port: 3000,
    host: true,
  },
});
