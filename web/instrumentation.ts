// Next.js instrumentation entrypoint.
// We delegate to a runtime-specific file so Next.js only bundles the watcher's
// node-only deps (better-sqlite3, dotenv via M1, etc.) for the nodejs runtime.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./instrumentation-node");
  }
}
