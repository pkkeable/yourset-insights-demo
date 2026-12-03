// Retained local process. Configuration never enters command arguments or logs.
import { applicationEnv, layout } from "./runtime.mjs";
import { configuration } from "../../private-api/config.mjs";
import { privateRuntime } from "../../private-api/runtime.mjs";
import { createServer } from "../../server.mjs";
// Product metadata uses IPC only while a test/launcher parent is attached.
// A detached retained process has no IPC recipient and must not send to it.
process.on("disconnect", () => {
  process.send = undefined;
});
let server, handler, cfg;
try {
  const slot = process.argv[2];
  cfg = configuration(applicationEnv(slot));
  handler = privateRuntime(cfg);
  server = createServer(handler, cfg.origin);
  server.on("error", () => process.exit(1));
  server.listen(layout(slot).ports[2], "127.0.0.1", () =>
    process.send?.({ type: "ready" }),
  );
  process.on("SIGTERM", () => {
    handler.close();
    // Stop new admissions immediately. Existing requests have a five-second
    // budget; close lingering browser sockets only after that window.
    const drain = setTimeout(() => server.closeAllConnections(), 5500);
    server.close(async () => {
      clearTimeout(drain);
      await cfg.appDb.end();
      await cfg.authDb.end();
      process.exit(0);
    });
  });
} catch {
  process.exit(1);
}
