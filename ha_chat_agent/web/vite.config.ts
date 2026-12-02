import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// base './' keeps every asset URL relative, so the page works under any
// HA Ingress path (/api/hassio_ingress/<token>/).
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [preact()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0,
  },
});
