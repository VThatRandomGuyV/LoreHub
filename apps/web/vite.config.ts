// Vite configuration for the LoreHub web app (docs/web-app.md).
//   npm run web:dev    dev server on http://127.0.0.1:5173, /api proxied to the API
//   npm run web:build  production build into dist/, served by the API (B-5)
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { assertLoopbackHost, loopbackApiOrigin } from "./dev-loopback.ts";

/** Refuses to start a dev or preview server bound to anything but loopback (also after `--host`). */
function loopbackOnly(): Plugin {
  return {
    name: "lorehub-loopback-only",
    configResolved(config) {
      assertLoopbackHost(config.server.host, "server");
      assertLoopbackHost(config.preview.host, "preview");
    },
  };
}

const api = loopbackApiOrigin(process.env.LOREHUB_API_URL);

export default defineConfig({
  plugins: [react(), tailwindcss(), loopbackOnly()],
  resolve: {
    // The vendored Blueprint graph renderer (vendor/ueblueprint/NOTICE.md), loaded only by the graph page.
    alias: { ueblueprint: fileURLToPath(new URL("./vendor/ueblueprint/js/export.js", import.meta.url)) },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // The API answers only to its own loopback Host header, which changeOrigin sets.
    proxy: { "/api": { target: api, changeOrigin: true } },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: { "/api": { target: api, changeOrigin: true } },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // No inline scripts or styles, so the API can serve the app under a strict CSP.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
