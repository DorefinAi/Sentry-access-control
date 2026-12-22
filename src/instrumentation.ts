// Runs once when the server starts, on the Node runtime: in local/SQLite mode, pulls backend
// logs every 15 s (src/server/logSync.ts) and runs the watch loop every 30 s (src/server/monitor.ts).
// Disabled when STORAGE=postgres or SENTRY_MODE=web (serverless: no background timers; data comes from ingest).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { storageBackendName } = await import("./server/storage");
  if (storageBackendName() === "postgres") return;
  if (process.env.SENTRY_MODE?.trim().toLowerCase() === "web") return;
  const { startLogSync } = await import("./server/logSync");
  startLogSync();
  const { startMonitor } = await import("./server/monitor");
  startMonitor();
  const { startHostLogs } = await import("./server/host/hostLogs");
  startHostLogs();
}
