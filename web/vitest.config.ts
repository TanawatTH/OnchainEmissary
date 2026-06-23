import { defineConfig } from "vitest/config";
import path from "node:path";

// Mirrors the tsconfig path aliases so tests resolve `@/` (web root) and
// `@m1/` (the M1 cataloger in ../src) exactly like the Next.js build does.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\/(.*)$/, replacement: path.resolve(__dirname, "./$1") },
      { find: /^@m1\/(.*)$/, replacement: path.resolve(__dirname, "../src/$1") },
    ],
  },
  test: {
    // Native better-sqlite3 + module-level singletons (DB handle, watcher
    // state) are easiest to reason about one file = one process. `forks` with
    // isolation gives each test file a clean module registry and its own
    // SQLite connection.
    pool: "forks",
    isolate: true,
    include: ["tests/**/*.test.ts"],
    // No global setup: each test file picks its own temp EMISSARY_DB_PATH.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Keep the native sqlite binding external — never let vitest try to
    // transform/bundle the .node addon.
    server: {
      deps: {
        external: ["better-sqlite3"],
      },
    },
  },
});
