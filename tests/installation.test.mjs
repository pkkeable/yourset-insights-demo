import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  layout,
  assertBindings,
  migrationPlan,
  checksum,
  sealBackup,
  openBackup,
  destroyRehearsal,
} from "../install/mac/runtime.mjs";
test("retained resources cannot collide with disposable harness identities or ports", () => {
  for (const slot of ["retained", "rehearsal", "restore"]) {
    const l = layout(slot);
    assert.ok(!l.project.includes("yourset-insights"));
    assert.ok(!l.root.startsWith(process.cwd()));
    assert.ok(l.ports.every((p) => ![55431, 55432, 4187, 4173].includes(p)));
  }
  assert.throws(() => layout("../retained"));
});
test("installation refuses non-loopback publishing and host networking", () => {
  assertBindings([
    {
      HostConfig: { PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1" }] } },
      NetworkSettings: { Ports: {} },
    },
  ]);
  for (const HostIp of ["0.0.0.0", "::", "", undefined])
    assert.throws(() =>
      assertBindings([
        {
          HostConfig: { PortBindings: { x: [{ HostIp }] } },
          NetworkSettings: {},
        },
      ]),
    );
  assert.throws(() =>
    assertBindings([{ HostConfig: { NetworkMode: "host" } }]),
  );
});
test("migration upgrades reject changed or unknown history, skip applied checksums", () => {
  const file = { name: "001", sql: "select 1;" };
  assert.deepEqual(migrationPlan([file], []), [file]);
  assert.deepEqual(
    migrationPlan([file], [{ name: "001", hash: checksum(file.sql) }]),
    [],
  );
  assert.throws(() => migrationPlan([file], [{ name: "001", hash: "wrong" }]));
  assert.throws(() => migrationPlan([file], [{ name: "002", hash: "x" }]));
});
test("backup authenticates contents, rejects wrong keys and tampering", () => {
  const key = randomBytes(32),
    data = Buffer.from("independent synthetic rehearsal");
  const backup = sealBackup(data, key);
  assert.deepEqual(openBackup(backup, key), data);
  assert.throws(() => openBackup(backup, randomBytes(32)));
  backup[25] ^= 1;
  assert.throws(() => openBackup(backup, key));
});
test("no installer deletion command can remove retained storage", async () => {
  await assert.rejects(
    destroyRehearsal("retained"),
    /retained_deletion_refused/,
  );
});
test("Compose only publishes explicit loopback and pins all service images", () => {
  const compose = JSON.parse(
    readFileSync(new URL("../install/mac/compose.json", import.meta.url)),
  );
  for (const service of Object.values(compose.services)) {
    assert.match(service.image, /@sha256:[a-f0-9]{64}$/);
    for (const port of service.ports ?? [])
      assert.ok(port.startsWith("127.0.0.1:"));
    assert.equal(service.logging.driver, "none");
    assert.equal(service.restart, "no");
  }
  assert.equal(compose.services.gateway.environment.KONG_ADMIN_LISTEN, "off");
  assert.equal(compose.services.auth.environment.GOTRUE_DISABLE_SIGNUP, "true");
});
