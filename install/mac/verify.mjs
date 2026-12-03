// Synthetic-only retained installation rehearsal. Never accepts a personal slot.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { createClient } from "@supabase/supabase-js";
import { startBrowser } from "../../dev/local/browser.mjs";
import { scenario } from "../../src/scenarios.mjs";
import { unseal } from "../../private-api/auth.mjs";
import { checksum } from "./runtime.mjs";
import { digest } from "../../private-api/commands.mjs";
import {
  start,
  applicationEnv,
  stop,
  layout,
  load,
  token,
  sql,
  docker,
  repo,
  backup,
  restoreRehearsal,
  destroyRehearsal,
  inspect,
  assertBindings,
  migrate,
  locked,
} from "./runtime.mjs";
let count = 0,
  stage = "preflight",
  service,
  browser;
const pass = (name) => console.log(`PASS ${++count}: ${name}`);
const q = (s) => "'" + String(s).replaceAll("'", "''") + "'";
const base = (slot) => `http://127.0.0.1:${layout(slot).ports[2]}`;
const totp = (secret) => {
  let bits = "";
  for (const c of secret.toUpperCase().replace(/=+$/, ""))
    bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
      .indexOf(c)
      .toString(2)
      .padStart(5, "0");
  const raw = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))),
    time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac("sha1", raw).update(time).digest();
  return ((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1000000)
    .toString()
    .padStart(6, "0");
};
async function request(slot, path, cookie, body, key = randomUUID()) {
  const r = await fetch(base(slot) + "/api/private/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body
        ? {
            Origin: base(slot),
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  return {
    status: r.status,
    body: await r.json(),
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}
async function createPerson() {
  const c = load("rehearsal"),
    auth = createClient(
      `http://127.0.0.1:${layout("rehearsal").ports[0]}`,
      token(c, "service_role"),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
  const p = {
    email: `retained-${randomUUID()}@example.invalid`,
    password: randomBytes(24).toString("hex"),
  };
  const u = await auth.auth.admin.createUser({ ...p, email_confirm: true });
  assert.ok(!u.error);
  p.owner = u.data.user.id;
  const data = scenario();
  sql(
    "rehearsal",
    `insert into yourset.allowed values(${q(p.owner)});insert into yourset.evidence values(${q(p.owner)},${q(digest(data))},${q(JSON.stringify(data))});`,
  );
  return p;
}
async function login(slot, p) {
  const r = await request(slot, "auth/login", null, {
    email: p.email,
    password: p.password,
  });
  assert.equal(r.status, 200);
  assert.equal((await request(slot, "dashboard", r.cookie)).status, 403);
  if (r.body.needsEnrollment) {
    const e = await request(slot, "auth/enroll", r.cookie, {});
    assert.equal(e.status, 200);
    p.secret = e.body.secret;
  }
  const v = await request(slot, "auth/verify", r.cookie, {
    code: totp(p.secret),
  });
  assert.equal(v.status, 200);
  return v.cookie;
}
const created = new Set();
try {
  for (const s of ["rehearsal", "restore"]) {
    const names = docker(["volume", "ls", "--format", "{{.Name}}"])
      .toString()
      .trim()
      .split("\n");
    const networks = docker(["network", "ls", "--format", "{{.Name}}"])
      .toString()
      .trim()
      .split("\n");
    if (
      existsSync(layout(s).root) ||
      inspect(s).length ||
      names.some((n) => n.startsWith(layout(s).project + "_")) ||
      networks.includes(layout(s).project + "_default")
    )
      throw Error("existing_rehearsal_refused");
  }
  stage = "retained stack startup";
  created.add("rehearsal");
  await locked("rehearsal", () => start("rehearsal"));
  assertBindings(inspect("rehearsal"));
  const restricted = applicationEnv("rehearsal");
  for (const secret of [load("rehearsal").db, load("rehearsal").jwt])
    assert.ok(!JSON.stringify(restricted).includes(secret));
  assert.equal(new URL(restricted.APP_DATABASE_URL).username, "yourset_app");
  assert.equal(new URL(restricted.AUTH_DATABASE_URL).username, "yourset_auth");

  pass("real Compose services publish loopback only");
  assert.equal(migrate("rehearsal"), 0);
  pass("second migration run preserves applied schema");
  stage = "negative access and seeding";
  assert.equal((await request("rehearsal", "dashboard")).status, 401);
  const a = await createPerson(),
    b = await createPerson();
  const cookieA = await login("rehearsal", a),
    cookieB = await login("rehearsal", b);
  pass("real password/TOTP; anonymous and password-only requests denied");
  const db = inspect("rehearsal").find(
    (c) => c.Config.Labels["com.docker.compose.service"] === "db",
  );
  assert.equal(
    sql(
      "rehearsal",
      "set role yourset_app; select count(*) from yourset.evidence;",
    )
      .trim()
      .split("\n")
      .at(-1),
    "0",
  );
  pass("unscoped application role denied data after installation");
  stage = "browser durable save";
  service = await startBrowser(
    (_bin, args) => docker(args),
    "/Applications/Docker.app/Contents/Resources/bin/docker",
    repo,
    layout("rehearsal").project + "_default",
  );
  browser = await chromium.connect(service.endpoint, {
    exposeNetwork: `127.0.0.1:${layout("rehearsal").ports[2]},127.0.0.1:${layout("restore").ports[2]}`,
  });
  const context = await browser.newContext();
  await context.addCookies([
    {
      name: "yourset_session",
      value: cookieA.split("=")[1],
      url: base("rehearsal"),
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await context.newPage();
  await page.goto(base("rehearsal"));
  await page.locator("#edit-plan").click();
  for (const [name, value] of Object.entries({
    calories: "2375",
    protein: "167",
    reason: "Retained synthetic installation proof",
  }))
    await page.locator(`#plan-form [name=${name}]`).fill(value);
  await page.locator("#plan-form button.primary").click();
  await page
    .locator(".global-status")
    .filter({ hasText: "Plan version 1 saved" })
    .waitFor();
  await page.reload();
  await page
    .locator("[data-current-plan]")
    .filter({ hasText: "2,375 kcal" })
    .waitFor();
  assert.equal(
    (await request("rehearsal", "dashboard", cookieB)).body.planVersion,
    0,
  );
  pass("actual browser save/reload durable; second owner remains isolated");
  stage = "complete service restart";
  const volumeBefore = db.Mounts.find(
    (m) => m.Destination === "/var/lib/postgresql/data",
  ).Name;
  await stop("rehearsal");
  await start("rehearsal");
  assert.equal(
    inspect("rehearsal")
      .find((c) => c.Config.Labels["com.docker.compose.service"] === "db")
      .Mounts.find((m) => m.Destination === "/var/lib/postgresql/data").Name,
    volumeBefore,
  );
  assert.equal(
    (await request("rehearsal", "dashboard", cookieA)).body.planVersion,
    1,
  );
  await page.reload();
  await page
    .locator("[data-current-plan]")
    .filter({ hasText: "2,375 kcal" })
    .waitFor();
  pass(
    "database/Auth/app stop and restart retain same volume, session and saved dashboard",
  );
  stage = "failed migration rollback";
  assert.throws(() =>
    sql(
      "rehearsal",
      "begin; create table ysi_install.rollback_probe(id integer); select 1/0; commit;",
    ),
  );
  assert.equal(
    sql(
      "rehearsal",
      "select to_regclass('ysi_install.rollback_probe') is null;",
    ).trim(),
    "t",
  );
  pass("actual SQL failure rolls back schema changes");
  stage = "encrypted backup";
  const file = await backup("rehearsal");
  pass("quiesced encrypted backup includes database and custody material");
  stage = "occupied restore volume denial";
  const collision = layout("restore").project + "_records";
  docker(["volume", "create", collision]);
  try {
    await assert.rejects(
      restoreRehearsal("rehearsal", file),
      /restore_target_not_empty/,
    );
  } finally {
    docker(["volume", "rm", collision]);
  }
  pass(
    "restore refuses an existing volume even without a container or custody file",
  );
  stage = "fresh isolated restore";
  created.add("restore");
  await restoreRehearsal("rehearsal", file);
  assert.equal((await request("restore", "dashboard", cookieA)).status, 401);
  // Reuse a TOTP value only after it crosses its replay window in restored Auth.
  await new Promise((r) => setTimeout(r, 31000 - (Date.now() % 30000)));
  const restoredCookie = await login("restore", a);
  assert.equal(
    (await request("restore", "dashboard", restoredCookie)).body.planVersion,
    1,
  );
  await context.clearCookies();
  await context.addCookies([
    {
      name: "yourset_session",
      value: restoredCookie.split("=")[1],
      url: base("restore"),
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  await page.goto(base("restore"));
  await page
    .locator("[data-current-plan]")
    .filter({ hasText: "2,375 kcal" })
    .waitFor();
  assert.equal(
    sql("restore", "select count(*) from yourset.plans;").trim(),
    "1",
  );
  pass(
    "separate empty-volume restore supports fresh MFA and browser history; old sessions revoked",
  );
  stage = "direct Data API denial";
  const c = load("restore");
  const row = JSON.parse(
    sql(
      "restore",
      `select row_to_json(s) from yourset.sessions s where hash=${q(checksum(restoredCookie.split("=")[1]))};`,
    ),
  );
  const key = Buffer.from(c.session, "base64");
  const tokens = unseal({ key, keys: new Map([[c.keyId, key]]) }, row);
  for (const method of ["GET", "POST"]) {
    const r = await fetch(
      `http://127.0.0.1:${layout("restore").ports[0]}/rest/v1/plans`,
      {
        method,
        headers: {
          [method === "GET" ? "Accept-Profile" : "Content-Profile"]: "yourset",
          Authorization: "Bearer " + tokens.access_token,
          "Content-Type": "application/json",
        },
        body: method === "POST" ? JSON.stringify({ version: 99 }) : undefined,
      },
    );
    assert.ok([401, 403, 404, 406].includes(r.status));
  }
  pass("actual AAL2 token denied direct private Data API reads and writes");
  console.log(
    `RESULT ${count}/${count} installation checks passed; synthetic data only. Mac reboot and external backup not tested.`,
  );
} catch (e) {
  console.error(
    `FAIL installation check: ${stage}; ${/^[a-z_]+$/.test(e.message) ? e.message : (e.code ?? e.name)} (sensitive details suppressed)`,
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  service?.stop();
  for (const s of [...created].reverse()) {
    try {
      await destroyRehearsal(s);
      rmSync(layout(s).root, { recursive: true });
      console.log(`PASS cleanup: ${s} synthetic resources removed`);
    } catch {
      console.error(`Cleanup blocked for ${s}`);
      process.exitCode = 1;
    }
  }
}
