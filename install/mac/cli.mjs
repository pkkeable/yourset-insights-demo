import {
  initialize,
  start,
  stop,
  status,
  backup,
  restoreRehearsal,
  locked,
} from "./runtime.mjs";
const [command, slot = "retained", file] = process.argv.slice(2);
try {
  if (
    ![
      "init",
      "start",
      "stop",
      "status",
      "backup",
      "restore-rehearsal",
    ].includes(command)
  )
    throw Error(
      "Use init, start, stop, status, backup or restore-rehearsal; installation: retained or rehearsal.",
    );
  const result = await locked(slot, async () => {
    if (command === "init") initialize(slot);
    if (command === "start") await start(slot);
    if (command === "stop") await stop(slot);
    if (command === "status") return status(slot);
    if (command === "backup")
      return {
        backup: await backup(slot),
        scope: "encrypted same-disk rehearsal; not hardware-loss recovery",
      };
    if (command === "restore-rehearsal")
      return locked("restore", () => restoreRehearsal(slot, file));
    return {
      status: "complete",
      command,
      installation: slot,
      mode: "synthetic-only",
    };
  });
  console.log(JSON.stringify(result));
} catch (e) {
  console.error(
    JSON.stringify({
      status: "blocked",
      code: /^[a-z_]+$/.test(e.message)
        ? e.message
        : "installation_operation_failed",
    }),
  );
  process.exitCode = 1;
}
