# Retained Mac installation — synthetic rehearsal

This installer is a separate local runtime, not a modification of the disposable
integration launcher. It currently accepts **synthetic records only**. Personal
import and background activation are unavailable. No hosted resource is created.

## Scope

macOS ARM, Docker Desktop, Node 26 and the existing pinned service versions. Run
from the maintained private checkout after installing its locked dependencies.
The CLI remains pinned at 2.117.0; it generated the migration filename but is not
the service launcher. Docker Compose declares explicit IPv4 loopback mappings,
and the installer inspects actual bindings before starting the application.
No Docker shim is used for this installation.

Commands for the operator/agent:

```sh
node install/mac/cli.mjs init
node install/mac/cli.mjs start
node install/mac/cli.mjs status
node install/mac/cli.mjs stop
node install/mac/cli.mjs backup
```

The application opens at `http://127.0.0.1:4197`. Init creates protected custody
material but no user identity. Ordinary public signup is disabled. Owner
enrollment and account recovery remain separate work; this is not yet a
supported personal-data installation.

The application reads a separate restricted-role configuration file; the launcher
keeps database-admin and JWT-signing material out of the ordinary application
configuration. Same-user filesystem access remains outside this boundary.

Stop retains records and keys. There is intentionally **no retained uninstall or
reset command**. No launchd job, startup item or scheduled backup is installed.
A manual start is required after a Mac/Docker restart.

## Storage and isolation

Custody material is in `~/Library/Application Support/YourSetInsights/Runtime/retained/`,
with owner-only directory/file permissions. Existing symlink paths and permissive
files are refused. Actual file-system encryption/sync/backup coverage has not
been established by those permissions.

PostgreSQL records and database configuration are in Docker named volumes
`ysi-retained-v1_records` and `ysi-retained-v1_db-config`. They live inside Docker
Desktop's disk image, not the application-support directory. Protecting or copying
only the application-support directory does not back up the records.

The test runner matches `_yourset-insights`; installation names use `ysi-*-v1`
and cannot match that selector. Separately labelled `rehearsal` and `restore`
slots use other ports/volumes. Resource ownership labels prevent adoption of a
foreign stack/volume. Only rehearsal slots have programmatic deletion support.
An exclusive installation lock prevents concurrent commands; after a crash a
stale lock requires operator investigation rather than silent removal.

Service logs are disabled for this synthetic milestone to avoid credential or
payload retention. Launcher output contains status/error codes only. Redacted
operational telemetry remains unfinished. Docker administrators and other
same-user processes can access runtime secrets; local file permissions do not
protect against that threat. Keychain custody remains a later gate.

## Migrations and upgrades

The installation baseline is independently reviewed under `supabase/migrations`;
it is not the disposable setup script. It preserves the product's restricted
roles, transaction-local owner RLS, immutable snapshots and restricted upstream
session lookup. It adds explicit owner references to the allowed identity table.

The runner records filename/checksum in a private installation schema and runs
each pending migration in a transaction. Changed/unknown applied history is
refused. Future migrations require a reviewed backup and restore rehearsal;
there is no automatic destructive down-migration. A failed migration rolls back
its transaction and start fails closed. Restoring an older backup is a separate
operation, not an automatic rollback of a live database.

## Encrypted backup rehearsal

`backup` stops application/Auth writers, dumps the product, Auth and migration
schemas, bundles necessary installation credentials/session keys, and encrypts
the package using AES-256-GCM. Services are restarted afterward. The archive and
its recovery key currently remain on the same Mac. **This is a recovery test,
not a disk-loss backup.** No backup destination is inferred or configured.

A recovery key is necessary to decrypt an archive. External custody of that key
must be arranged separately; losing both the Mac and its only recovery-key copy
makes the archive unusable. A destination copy alone is not a complete recovery
plan. Before real data: choose encrypted off-device storage, verify its coverage,
and restore the application with required identity/key material.

The `restore-rehearsal SOURCE_SLOT BACKUP_FILE` command accepts only an archive
inside the selected protected installation and restores into an empty `restore`
slot. A recovery fingerprint refuses changed service images, gateway, dependency
lockfile or installation migration contents; this is a same-contract restore, not
a cross-version upgrade tool. It refuses an occupied target and never overwrites the retained slot.
Restored application sessions are revoked; fresh password and MFA are required.
No password/authenticator bypass is introduced.

## Verification

```sh
node --test tests/installation.test.mjs
node install/mac/verify.mjs
```

The second command refuses existing rehearsal directories, then exercises real
local PostgreSQL/Auth, migrations, browser save/reload, full service stop/start,
owner isolation and encrypted restore into another volume. All identities and
observations are independently synthetic. It removes only its two rehearsal
slots and disposable browser, leaving the retained installation untouched.
A desktop sandbox must permit localhost listeners, Docker and inspection of the
processes the installer owns. Denied process inspection fails closed.

These checks do not establish an actual Mac reboot, external-drive recovery,
owner recovery, key loss, live source correctness, elapsed operation or private CI.

## Before personal use

The pinned PostgreSQL image matches the existing integration baseline, but the
September 25 upstream advisory identifies security fixes in newer PostgreSQL
minor releases. Review and verify an updated retained-image pin before personal
use; do not assume a passing synthetic suite clears that advisory. No automatic
update is performed. Keep CLI and disposable harness pins unchanged unless a
separate reviewed change requires otherwise.

References: [Supabase Docker self-hosting](https://supabase.com/docs/guides/self-hosting/docker),
[PostgreSQL security/minor update](https://supabase.com/changelog/postgres-15-19-17-11-breaking-changes),
[gateway change and Kong compatibility](https://supabase.com/changelog/48048-self-hosted-supabase-envoy-becomes-the-default-api-gateway-b),
[Auth external URL change](https://supabase.com/changelog/47093-self-hosted-supabase-api-external-url-to-include-auth-v1).
