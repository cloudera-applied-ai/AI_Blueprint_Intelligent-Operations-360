import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

/**
 * One Vite config.
 *
 * The original had three — vite.config.js, vite.config.cml.js and an orphaned
 * vite.config.minimal.js whose port collided with the backend. They also
 * disagreed about how env vars reached the app: the default config `define`d
 * `process.env.VITE_*` while the code read `import.meta.env.VITE_*`, so env
 * configuration only worked under the CML config.
 *
 * This config uses `import.meta.env` throughout, which is Vite's documented
 * mechanism and needs no `define` at all. CML is handled by reading
 * CDSW_READONLY_PORT rather than by a separate file.
 */
export default defineConfig(({ mode }) => {
  const cmlPort = process.env.CDSW_READONLY_PORT
  const port = cmlPort ? Number(cmlPort) : Number(process.env.PORT || 3000)
  const apiTarget = process.env.VITE_DEV_API_TARGET || 'http://127.0.0.1:8300'

  return {
    plugins: [react()],
    root: fileURLToPath(new URL('.', import.meta.url)),

    // Config files are .mjs so they stay ESM while the server stays CommonJS.
    // Without this the repo would need "type": "module", which breaks every
    // require() in server/.
    css: {
      postcss: fileURLToPath(new URL('./postcss.config.mjs', import.meta.url)),
    },

    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },

    server: {
      host: cmlPort ? '127.0.0.1' : true,
      port,
      strictPort: true,
      // In CML the app and its HMR socket share the one published port.
      hmr: cmlPort ? { host: '127.0.0.1', port } : undefined,
      allowedHosts: ['localhost', '127.0.0.1', '.cloudera.site'],
      // Dev-only proxy so the browser sees one origin and the Application's
      // CORS config does not have to permit the Vite port. Production serves
      // web/dist from the Application itself, so no proxy is involved.
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        // The Application proxies the generator's live channel too.
        '/ws': { target: apiTarget, changeOrigin: true, ws: true },
      },
    },

    preview: { host: '127.0.0.1', port, strictPort: true },

    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: mode !== 'production',
      rollupOptions: {
        output: {
          // Split the heavy, rarely-changing libraries so a code change does
          // not invalidate them in the browser cache.
          //
          // Pages are lazy-loaded (App.jsx), so these chunks load on demand:
          // react, query and icons with the shell; charts only when a page that
          // draws with recharts is first visited — the default route does not.
          // lucide-react is grouped because, shared across a dozen page chunks,
          // Rollup otherwise emits one sub-kilobyte chunk per icon.
          manualChunks: {
            react: ['react', 'react-dom', 'react-router-dom'],
            charts: ['recharts'],
            query: ['@tanstack/react-query'],
            icons: ['lucide-react'],
          },
        },
      },
    },
  }
})
