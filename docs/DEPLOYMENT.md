# Deployment

Use Node.js 24 LTS on a local/internal server with durable writable disk and native better-sqlite3 support. Install compiler tools if the platform cannot use a prebuilt binary. SQLite is not suitable for ephemeral edge Workers. Do not deploy this stateful app to an ephemeral/serverless filesystem.

```bash
npm ci
npm run db:seed
npm test
npm run build
npm start
```

`ADDRESS_DB_PATH=/secure/path/address.db` selects database location. Back up using SQLite online backup or a stopped service (include WAL appropriately); test restoration. Protect source/data paths, never place database or uploads under public/. Uploads are not retained as files; original row data, results and review history are persisted locally. Export contains sensitive source data; handle under the organization's data policy. No full addresses are logged by application code. No external validation calls are made.

This release includes local authenticated sessions, enforced Admin/User roles and source-Group record authorization. Read [credentials, roles and groups](AUTH_ROLES_AND_GROUPS.md) for first login, upgrade, group import, password resets and session revocation. Typed initials are stored separately from the authenticated audit actor. Public-facing hosting still requires TLS, request/resource controls, operational monitoring and independent security/load review; SSO/MFA and retention automation are not included.

Upload limits20MB/50k rows and150MB advertised ZIP expansion. XLSX only, no macros/external links; formulas in analyzed fields/Group are rejected. Extra-column formulas are treated as inert source data and never executed. ExcelJS/JSZip parse locally, no embedded code execution. Resource isolation remains recommended for hostile inputs; ZIP metadata checks are not a complete sandbox.

Private/internal service only. No publication or external address transfer was requested or performed. For later database migration implement ReferenceRepository and replace operational SQLite repositories/transactions with equivalent durable semantics. Threshold policy is in domain.ts; review changes in policy with regression validation.

## v1.8 durable worker and managed snapshots

npm run dev and npm start supervise both the web server and worker. Use durable local disk and a long-running Node service; a browser disconnect does not stop queued jobs. Keep operational database and all registered reference files together in backup/restore. Additive tables preserve existing batches/reviews. Configure MWTSI_ADMIN_TOKEN for reference mutation protection when needed; it does not provide SSO or batch authorization. Use the reference management screen instead of overwriting registered snapshots. See [the workflow/IT runbook](WORKFLOW_MANAGEMENT_v1.8.md) for leases, checkpoints, recovery, retention boundaries and snapshot staging/rollback.

## v1.12 patch maintenance

Existing installations should use signed version-specific patches rather than full source replacement. The host operator stops the service/workers and runs the local updater, which preserves operational data/configuration, snapshots SQLite, backs up changed code/build, skips unchanged dependencies, builds in place and supports recovery/rollback. Runtime leases prevent supported launchers from starting during maintenance. Backups are outside the application tree; .mwtsi is operational state and must not be shipped. See PATCHING.md for bootstrap and subsequent commands, database/port/environment settings, locks, additive schema compatibility and backup retention. App Admin role does not itself grant host filesystem/service permissions; maintenance runs as the installation's host operator.

## Client address and reverse proxies

The failed-login limit is keyed on the client address. The web server started by `npm start` or `npm run dev` records each connection's TCP peer address and overwrites any client-sent value of the internal `x-mwtsi-peer-address` header.

| Setting | Accepted values | Default |
|---|---|---|
| `ADDRESS_TRUST_PROXY` | `true` or `false` (case-insensitive) | unset = `false` |
| `ADDRESS_TRUSTED_PROXIES` | comma-separated IPv4/IPv6 addresses and CIDR ranges, e.g. `10.0.0.5,10.1.0.0/16,2001:db8::/48` | empty |

- **Default** (`ADDRESS_TRUST_PROXY` unset or `false`): `X-Forwarded-For` and other forwarded headers are ignored. The client address is the TCP peer address.
- **Behind a reverse proxy**: set `ADDRESS_TRUST_PROXY=true` and list every proxy that connects to the app in `ADDRESS_TRUSTED_PROXIES`. `X-Forwarded-For` is read only when the TCP peer matches an entry. The client address is the right-most entry that does not match. List only addresses you control: any listed peer can choose the client address.
- **Proxy requirements**: each proxy must append the connecting address to `X-Forwarded-For` rather than pass a client-supplied value through unchanged (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). The app must not be reachable except through the listed proxies.
- **Examples**:
  - One nginx on the same host: `ADDRESS_TRUST_PROXY=true ADDRESS_TRUSTED_PROXIES=127.0.0.1,::1`.
  - Load balancer subnet: `ADDRESS_TRUST_PROXY=true ADDRESS_TRUSTED_PROXIES=10.20.0.0/24`.
  - Two proxy tiers: `ADDRESS_TRUST_PROXY=true ADDRESS_TRUSTED_PROXIES=10.20.0.0/24,172.16.5.10`.
- **Behind a proxy that is not listed**: forwarded headers are ignored and every request appears to come from the proxy's address. All users behind it then share one five-failure limit per username, so one client can block the others. Add the proxy to `ADDRESS_TRUSTED_PROXIES`.
- **Startup validation**: both settings, including values from `.env` files, are checked before any request is served. The check runs in `src/instrumentation.ts`, which Next calls when every server starts (`npm start`, `npm run dev`, `next start`, `next dev`, standalone `server.js` and custom servers using `next()`); `npm start` and `npm run dev` also check before starting the web server and worker. The process exits with code 1 and an error starting `MWTSI startup:` that names the bad value when `ADDRESS_TRUST_PROXY` is not `true`/`false`, when an entry is not a valid IP address or CIDR range (empty entries and IPv6 zone IDs included), or when `ADDRESS_TRUST_PROXY=true` and the list is empty. If a server somehow skips the instrumentation hook, the first sign-in request performs the same check and fails with HTTP 500 until the configuration is fixed. A warning is logged once per server process when proxies are listed but `ADDRESS_TRUST_PROXY` is not `true`, and when an entry is `/0` (trusts every peer).
- **Address forms**: IPv6 addresses are compared in canonical form, and IPv4-mapped IPv6 addresses (`::ffff:10.0.0.5`) are treated as IPv4. An IPv4-mapped CIDR range must be `/96` or longer.
- **Fallback**: when no trustworthy client address is available (the server was started without `scripts/next-runtime.mjs`, a trusted proxy sent no usable `X-Forwarded-For` entry, or an entry is not a valid IP address), all such attempts for a username share one bucket, limited to five failures per 15 minutes, and never get the known-client exemption. Brute-force protection stays in place, but an attacker can then block that username for other unidentified clients, so configure the proxy settings above for internet-facing deployments.
