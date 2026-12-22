// Builds the MCP server into one file, dist-mcp/server.mjs, dependencies
// included, so the release needs no node_modules: `pnpm build:mcp`.
// Automerge is aliased to its base64 entry, which carries its wasm inline
// instead of reading a file next to the module.
import { createRequire } from "node:module";
import { defineConfig } from "vite";

const require = createRequire(import.meta.url);
const automerge = require.resolve("@automerge/automerge").replace(/dist\/cjs\/[^/]+$/, "");

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@automerge\/automerge$/, replacement: `${automerge}dist/mjs/entrypoints/fullfat_base64.js` },
    ],
  },
  publicDir: false,
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: "mcp/server.ts",
    outDir: "dist-mcp",
    emptyOutDir: true,
    target: "node22",
    minify: false,
    rollupOptions: { output: { entryFileNames: "server.mjs", inlineDynamicImports: true } },
  },
});
