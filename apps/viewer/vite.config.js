import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  // Viewer development against a running navigator server:
  //   screens-navigator <app> --dev-viewer http://127.0.0.1:5173
  // The token cookie is set by the server on 127.0.0.1 and cookies ignore the
  // port, so proxied /api calls carry it.
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: `http://127.0.0.1:${process.env.NAVIGATOR_PORT ?? 4873}`, changeOrigin: true, ws: true },
    },
  },
})
