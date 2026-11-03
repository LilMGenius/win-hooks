// Builds the page agenv ui serves: static files only, no inline script or style, so the server's
// Content-Security-Policy can allow 'self' alone. Vite compiles Preact's JSX itself (oxc), so no
// preset or Babel is needed; the build is committed under ui/dist and CI rebuilds it to compare.
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/",
  logLevel: "warn",
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  build: { outDir: "dist", emptyOutDir: true, assetsDir: "assets", modulePreload: { polyfill: false }, sourcemap: false, reportCompressedSize: false, assetsInlineLimit: 0 },
})
