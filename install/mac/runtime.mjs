import { execFileSync, fork } from "node:child_process";
import {
  randomBytes,
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  lstatSync,
  existsSync,
  realpathSync,
  unlinkSync,
  renameSync,
  openSync,
  closeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const source = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(source, "../..");
export const slots = Object.freeze({
  retained: [56431, 56432, 4197],
  rehearsal: [57431, 57432, 4297],
  restore: [58431, 58432, 4397],
});
export function layout(slot) {
  if (!Object.hasOwn(slots, slot)) throw Error("unknown_installation");
  const root = path.join(
    os.homedir(),
    "Library/Application Support/YourSetInsights/Runtime",
    slot,
  );
  return { slot, root, project: `ysi-${slot}-v1`, ports: slots[slot] };
}
function secureDirectory(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let cursor = root;
  while (cursor !== path.dirname(cursor)) {
    if (lstatSync(cursor).isSymbolicLink()) throw Error("symlink_path_refused");
    cursor = path.dirname(cursor);
  }
  const st = lstatSync(root);
  if (st.uid !== process.getuid() || st.mode & 0o077)
    throw Error("private_directory_permissions");
}
export function writePrivate(file, value) {
  writeFileSync(file, value, { flag: "wx", mode: 0o600 });
}
export function privateFile(file) {
  const st = lstatSync(file);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.uid !== process.getuid() ||
    st.mode & 0o077
  )
    throw Error("private_file_permissions");
  return readFileSync(file);
}
export function load(slot) {
  const l = layout(slot);
  secureDirectory(l.root);
  const cfg = JSON.parse(privateFile(path.join(l.root, "installation.json")));
  if (cfg.schema !== 1 || cfg.mode !== "synthetic-only" || cfg.slot !== slot)
    throw Error("installation_marker_mismatch");
  if (
    !["db", "app", "auth", "jwt"].every(
      (k) => typeof cfg[k] === "string" && /^[a-f0-9]{64}$/.test(cfg[k]),
    ) ||
    typeof cfg.session !== "string" ||
    Buffer.from(cfg.session, "base64").length !== 32 ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(cfg.keyId)
  )
    throw Error("invalid_custody_configuration");
  return cfg;
}
export function initialize(slot) {
  const l = layout(slot);
  secureDirectory(l.root);
  if (existsSync(path.join(l.root, "installation.json"))) {
    load(slot);
    return;
  }
  if (readdirSync(l.root).filter((n) => n !== ".lock").length)
    throw Error("nonempty_installation_refused");
  const secret = () => randomBytes(32).toString("hex");
  const cfg = {
    schema: 1,
    slot,
    mode: "synthetic-only",
    db: secret(),
    app: secret(),
    auth: secret(),
    jwt: secret(),
    session: randomBytes(32).toString("base64"),
    keyId: "local-1",
  };
  writePrivate(path.join(l.root, "installation.json"), JSON.stringify(cfg));
  writePrivate(path.join(l.root, "recovery.key"), randomBytes(32));
}
export function docker(args, { input, timeout = 180000 } = {}) {
  const bin = realpathSync(
    "/Applications/Docker.app/Contents/Resources/bin/docker",
  );
  try {
    return execFileSync(bin, args, {
      input,
      timeout,
      maxBuffer: 128 * 1024 * 1024,
      env: {
        ...process.env,
        DOCKER_HOST: `unix://${os.homedir()}/.docker/run/docker.sock`,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw Error(`docker_${args[0]}_failed`);
  }
}
function databaseUrl(host, role, password) {
  const u = new URL(`postgresql://${host}/postgres`);
  u.username = role;
  u.password = password;
  return u.toString();
}
export function compose(slot, args) {
  const l = layout(slot),
    c = load(slot);
  // Pass secrets via a child environment, never command arguments or printed config.
  const bin = realpathSync(
    "/Applications/Docker.app/Contents/Resources/bin/docker",
  );
  try {
    return execFileSync(
      bin,
      [
        "compose",
        "--project-name",
        l.project,
        "-f",
        path.join(source, "compose.json"),
        ...args,
      ],
      {
        cwd: source,
        timeout: 180000,
        maxBuffer: 128 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: os.homedir(),
          DOCKER_HOST: `unix://${os.homedir()}/.docker/run/docker.sock`,
          INSTALL_SOURCE: source,
          INSTALL_ID: checksum(c.db),
          DB_PORT: String(l.ports[1]),
          API_PORT: String(l.ports[0]),
          APP_PORT: String(l.ports[2]),
          DB_PASSWORD: c.db,
          AUTH_DB_URI: databaseUrl("db:5432", "supabase_auth_admin", c.db),
          REST_DB_URI: databaseUrl("db:5432", "authenticator", c.db),
          JWT_SECRET: c.jwt,
        },
      },
    );
  } catch {
    throw Error(`compose_${args[0]}_failed`);
  }
}
export function containers(slot) {
  return docker([
    "ps",
    "-aq",
    "--filter",
    `label=com.docker.compose.project=${layout(slot).project}`,
  ])
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean);
}
export function inspect(slot) {
  const ids = containers(slot);
  return ids.length ? JSON.parse(docker(["inspect", ...ids])) : [];
}
export function assertBindings(rows) {
  for (const c of rows) {
    if (c.HostConfig.NetworkMode === "host")
      throw Error("non_loopback_binding");
    for (const sourcePorts of [
      c.HostConfig.PortBindings,
      c.NetworkSettings.Ports,
    ])
      for (const bs of Object.values(sourcePorts ?? {}))
        for (const b of bs ?? [])
          if (b.HostIp !== "127.0.0.1") throw Error("non_loopback_binding");
  }
}
export function database(slot) {
  const c = inspect(slot).find(
    (c) => c.Config.Labels["com.docker.compose.service"] === "db",
  );
  if (!c?.State.Running) throw Error("database_not_running");
  return c.Id;
}
export function sql(slot, input) {
  return docker(
    [
      "exec",
      "-i",
      database(slot),
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-At",
    ],
    { input },
  ).toString();
}
const quote = (s) => "'" + String(s).replaceAll("'", "''") + "'";
export const checksum = (s) => createHash("sha256").update(s).digest("hex");
export function migrationPlan(files, applied) {
  const names = new Set(files.map((f) => f.name));
  for (const a of applied)
    if (!names.has(a.name)) throw Error("unknown_applied_migration");
  for (const f of files) {
    const a = applied.find((a) => a.name === f.name);
    if (a && a.hash !== checksum(f.sql))
      throw Error("migration_checksum_mismatch");
  }
  return files.filter((f) => !applied.some((a) => a.name === f.name));
}
export function migrate(slot) {
  const c = load(slot);
  sql(
    slot,
    `create schema if not exists ysi_install;
    revoke all on schema ysi_install from public,anon,authenticated;
    create table if not exists ysi_install.migrations(name text primary key,hash text not null,applied_at timestamptz not null default now());`,
  );
  const applied = JSON.parse(
    sql(
      slot,
      "select coalesce(json_agg(json_build_object('name',name,'hash',hash)),'[]') from ysi_install.migrations;",
    ),
  );
  const dir = path.join(source, "supabase/migrations");
  const files = readdirSync(dir)
    .filter((n) => /^\d{14}_[a-z_]+\.sql$/.test(n))
    .sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
  const pending = migrationPlan(files, applied);
  for (const f of pending)
    sql(
      slot,
      `begin; set local lock_timeout='1s'; set local statement_timeout='10s'; select pg_advisory_xact_lock(812701);\n${f.sql}\ninsert into ysi_install.migrations(name,hash) values(${quote(f.name)},${quote(checksum(f.sql))}); commit;`,
    );
  // Passwords are generated in protected storage and delivered only over stdin.
  sql(
    slot,
    `alter role yourset_app password ${quote(c.app)}; alter role yourset_auth password ${quote(c.auth)};`,
  );
  return pending.length;
}
export function token(c, role) {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      role,
      iss: "supabase",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString("base64url");
  const text = header + "." + body;
  return (
    text + "." + createHmac("sha256", c.jwt).update(text).digest("base64url")
  );
}
function prepareApplication(slot) {
  const l = layout(slot),
    c = load(slot),
    url = (role, password) =>
      databaseUrl(`127.0.0.1:${l.ports[1]}`, role, password);
  const env = {
    APP_MODE: "private-local",
    PORT: String(l.ports[2]),
    APP_ORIGIN: `http://127.0.0.1:${l.ports[2]}`,
    SUPABASE_URL: `http://127.0.0.1:${l.ports[0]}`,
    SUPABASE_PUBLISHABLE_KEY: token(c, "anon"),
    APP_DATABASE_URL: url("yourset_app", c.app),
    AUTH_DATABASE_URL: url("yourset_auth", c.auth),
    SESSION_ENCRYPTION_KEY: c.session,
    SESSION_ENCRYPTION_KEY_ID: c.keyId,
    SESSION_TTL_SECONDS: "1800",
    SESSION_VALIDITY_TIMEOUT_MS: "1000",
    PRIVATE_REQUEST_TIMEOUT_MS: "5000",
    DATABASE_STATEMENT_TIMEOUT_MS: "2000",
  };
  const file = path.join(l.root, "application.json");
  if (existsSync(file)) privateFile(file);
  const temp = path.join(
    l.root,
    "application-" + randomBytes(8).toString("hex") + ".tmp",
  );
  writePrivate(temp, JSON.stringify(env));
  renameSync(temp, file);
}
export function applicationEnv(slot) {
  // The ordinary server does not load installer/database-admin/JWT-signing keys.
  return JSON.parse(
    privateFile(path.join(layout(slot).root, "application.json")),
  );
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function identity(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === "ESRCH") return null;
    throw Error("process_inspection_denied");
  }
  try {
    return execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "lstart=", "-o", "command="],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch {
    throw Error("process_inspection_denied");
  }
}
function processRecord(slot) {
  const file = path.join(layout(slot).root, "process.json");
  if (!existsSync(file)) return null;
  const record = JSON.parse(privateFile(file));
  if (
    !Number.isSafeInteger(record.pid) ||
    record.pid < 2 ||
    typeof record.identity !== "string"
  )
    throw Error("invalid_process_record");
  const actual = identity(record.pid);
  if (
    actual &&
    (actual !== record.identity ||
      !actual.includes(path.join(source, "serve.mjs")))
  )
    throw Error("process_identity_mismatch");
  if (!actual) {
    unlinkSync(file);
    return null;
  }
  return record;
}
export async function stopApp(slot) {
  const p = processRecord(slot);
  if (!p) return;
  process.kill(p.pid, "SIGTERM");
  for (let n = 0; n < 100; n++) {
    if (!identity(p.pid)) {
      unlinkSync(path.join(layout(slot).root, "process.json"));
      return;
    }
    await delay(100);
  }
  throw Error("application_stop_timeout");
}
async function startApp(slot) {
  if (processRecord(slot)) return;
  prepareApplication(slot);
  const child = fork(path.join(source, "serve.mjs"), [slot], {
    detached: true,
    silent: true,
    env: { PATH: process.env.PATH, HOME: os.homedir() },
  });
  // Never relay application stderr: startup errors can contain connection details.
  child.stdout.resume();
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error("application_start_timeout"));
    }, 15000);
    child.once("error", () => {
      clearTimeout(timer);
      reject(Error("application_start_failed"));
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error("application_start_failed"));
    });
    child.once("message", (m) => {
      clearTimeout(timer);
      m?.type === "ready"
        ? resolve()
        : reject(Error("application_start_failed"));
    });
  });
  try {
    writePrivate(
      path.join(layout(slot).root, "process.json"),
      JSON.stringify({ pid: child.pid, identity: identity(child.pid) }),
    );
  } catch (e) {
    child.kill();
    throw e;
  }
  child.disconnect();
  child.unref();
  child.stdout.destroy();
  child.stderr.destroy();
}
export async function start(slot, { app = true } = {}) {
  initialize(slot);
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw Error("unsupported_platform");
  // Refuse unexpected volumes from any source before adopting a retained stack.
  const l = layout(slot),
    c = load(slot);
  for (const row of inspect(slot))
    if (
      row.Config.Labels["local.yourset.installation"] !== checksum(c.db) ||
      !["db", "auth", "rest", "gateway"].includes(
        row.Config.Labels["com.docker.compose.service"],
      )
    )
      throw Error("unexpected_service");
  assertOwnedResources(slot);
  await stopApp(slot);
  try {
    compose(slot, ["up", "-d", "--wait", "--wait-timeout", "120", "db"]);
    assertBindings(inspect(slot));
    sql(
      slot,
      `alter role supabase_auth_admin password ${quote(c.db)}; alter role authenticator password ${quote(c.db)};`,
    );
    compose(slot, ["up", "-d", "--wait", "--wait-timeout", "120"]);
    assertBindings(inspect(slot));
    migrate(slot);
    if (app) await startApp(slot);
  } catch (e) {
    try {
      await stopApp(slot);
    } finally {
      compose(slot, ["stop"]);
    }
    throw e;
  }
}
export async function stop(slot) {
  assertOwnedResources(slot);
  try {
    await stopApp(slot);
  } finally {
    compose(slot, ["stop"]);
  }
}
export function status(slot) {
  const rows = inspect(slot);
  assertBindings(rows);
  return {
    installation: slot,
    mode: load(slot).mode,
    services: rows.map((c) => ({
      service: c.Config.Labels["com.docker.compose.service"],
      running: c.State.Running,
      health: c.State.Health?.Status ?? "not-configured",
    })),
    applicationRunning: !!processRecord(slot),
    url: `http://127.0.0.1:${layout(slot).ports[2]}`,
    personalImport: "blocked",
    externalBackup: "not-configured",
  };
}
export function sealBackup(value, key) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("ysi-backup-v1"));
  return Buffer.concat([
    Buffer.from("YSIBAK01"),
    iv,
    cipher.update(value),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
export function openBackup(value, key) {
  if (value.subarray(0, 8).toString() !== "YSIBAK01")
    throw Error("invalid_backup");
  const d = createDecipheriv("aes-256-gcm", key, value.subarray(8, 20));
  d.setAAD(Buffer.from("ysi-backup-v1"));
  d.setAuthTag(value.subarray(-16));
  return Buffer.concat([d.update(value.subarray(20, -16)), d.final()]);
}
function recoveryContract() {
  const dir = path.join(source, "supabase/migrations");
  return checksum(
    JSON.stringify({
      compose: checksum(readFileSync(path.join(source, "compose.json"))),
      gateway: checksum(readFileSync(path.join(source, "gateway.yml"))),
      dependencies: checksum(
        readFileSync(path.join(repo, "package-lock.json")),
      ),
      migrations: readdirSync(dir)
        .filter((n) => n.endsWith(".sql"))
        .sort()
        .map((n) => [n, checksum(readFileSync(path.join(dir, n)))]),
    }),
  );
}
export async function backup(slot) {
  // Quiesce writers so database and custody material describe one recovery point.
  assertOwnedResources(slot);
  const wasRunning = !!processRecord(slot);
  await stopApp(slot);
  compose(slot, ["stop", "auth", "rest", "gateway"]);
  try {
    const dump = docker([
      "exec",
      database(slot),
      "pg_dump",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-Fc",
      "--schema=auth",
      "--schema=yourset",
      "--schema=ysi_install",
    ]);
    const c = load(slot),
      key = privateFile(path.join(layout(slot).root, "recovery.key"));
    const payload = Buffer.from(
      JSON.stringify({
        schema: 1,
        mode: "synthetic-only",
        config: c,
        contract: recoveryContract(),
        dump: dump.toString("base64"),
        hash: checksum(dump),
      }),
    );
    const file = path.join(layout(slot).root, `backup-${Date.now()}.ysibak`);
    writePrivate(file, sealBackup(payload, key));
    return file;
  } finally {
    compose(slot, ["up", "-d", "--wait", "--wait-timeout", "120"]);
    if (wasRunning) await startApp(slot);
  }
}
export async function restoreRehearsal(from, file) {
  if (from === "restore") throw Error("invalid_restore_source");
  const target = layout("restore");
  secureDirectory(target.root);
  const existingVolumes = docker(["volume", "ls", "--format", "{{.Name}}"])
    .toString()
    .trim()
    .split("\n");
  const existingNetworks = docker(["network", "ls", "--format", "{{.Name}}"])
    .toString()
    .trim()
    .split("\n");
  if (
    ["records", "db-config"].some((n) =>
      existingVolumes.includes(target.project + "_" + n),
    ) ||
    existingNetworks.includes(target.project + "_default")
  )
    throw Error("restore_target_not_empty");
  if (
    containers("restore").length ||
    readdirSync(target.root).some((n) => n !== ".lock")
  )
    throw Error("restore_target_not_empty");
  const key = privateFile(path.join(layout(from).root, "recovery.key"));
  // Only backup filenames in the selected protected installation are accepted.
  if (
    path.dirname(path.resolve(file)) !== layout(from).root ||
    !/^backup-\d+\.ysibak$/.test(path.basename(file))
  )
    throw Error("backup_path_refused");
  const payload = JSON.parse(openBackup(privateFile(file), key));
  const dump = Buffer.from(payload.dump, "base64");
  if (
    payload.schema !== 1 ||
    payload.mode !== "synthetic-only" ||
    payload.contract !== recoveryContract() ||
    checksum(dump) !== payload.hash
  )
    throw Error("invalid_backup");
  writePrivate(
    path.join(target.root, "installation.json"),
    JSON.stringify({ ...payload.config, slot: "restore" }),
  );
  writePrivate(path.join(target.root, "recovery.key"), key);
  try {
    await start("restore", { app: false });
    compose("restore", ["stop", "auth", "rest", "gateway"]);
    docker(
      [
        "exec",
        "-i",
        database("restore"),
        "pg_restore",
        "-U",
        "supabase_admin",
        "-d",
        "postgres",
        "--clean",
        "--if-exists",
        "--exit-on-error",
      ],
      { input: dump },
    );
    // Restored browser sessions must not become a credential replay avenue.
    sql("restore", "update yourset.sessions set revoked=true;");
    migrate("restore");
    await start("restore");
  } catch (e) {
    await stop("restore");
    throw e;
  }
}
export async function locked(slot, fn) {
  const l = layout(slot);
  secureDirectory(l.root);
  const lock = path.join(l.root, ".lock");
  let fd;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch {
    throw Error("installation_busy_or_stale_lock");
  }
  try {
    return await fn();
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

export function assertOwnedResources(slot) {
  const l = layout(slot),
    id = checksum(load(slot).db);
  for (const c of inspect(slot))
    if (c.Config.Labels["local.yourset.installation"] !== id)
      throw Error("installation_ownership_mismatch");
  const networks = docker(["network", "ls", "--format", "{{.Name}}"])
    .toString()
    .trim()
    .split("\n");
  if (networks.includes(l.project + "_default")) {
    const network = JSON.parse(
      docker(["network", "inspect", l.project + "_default"]),
    )[0];
    if (network.Labels?.["local.yourset.installation"] !== id)
      throw Error("network_ownership_mismatch");
  }
  for (const name of ["records", "db-config"]) {
    const names = docker(["volume", "ls", "--format", "{{.Name}}"])
      .toString()
      .trim()
      .split("\n");
    const full = l.project + "_" + name;
    if (names.includes(full)) {
      const v = JSON.parse(docker(["volume", "inspect", full]))[0];
      if (v.Labels?.["local.yourset.installation"] !== id)
        throw Error("volume_ownership_mismatch");
    }
  }
}
export async function destroyRehearsal(slot) {
  if (!["rehearsal", "restore"].includes(slot))
    throw Error("retained_deletion_refused");
  assertOwnedResources(slot);
  await stopApp(slot);
  compose(slot, ["down", "--volumes"]);
}
