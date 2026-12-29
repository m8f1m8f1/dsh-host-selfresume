# dsh-host-selfresume

<img src="https://raw.githubusercontent.com/m8f1m8f1/dsh-host-selfresume/main/assets/brand/logo.svg" alt="dsh-host-selfresume" width="88" />

![release](https://img.shields.io/github/v/release/m8f1m8f1/dsh-host-selfresume)
![npm](https://img.shields.io/npm/v/dsh-host-selfresume)
![build](https://img.shields.io/github/actions/workflow/status/m8f1m8f1/dsh-host-selfresume/ci.yml?branch=main)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.1.7--0-blue)
![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)
![license](https://img.shields.io/npm/l/dsh-host-selfresume)
![downloads](https://img.shields.io/npm/dw/dsh-host-selfresume)

Post-restart **resume plugin** for DeepSeek Harness — the session-continuation component of a self-relaunch (kill-and-revive) system.

After the host is killed and relaunched, this plugin consumes the continue-contract at `~/.dsh/state/continue-contract.json` and injects the resume prompt into the target session, so an in-flight session survives the restart.

## Architecture

| Component | Location | Role |
|---|---|---|
| Pill (kill + relaunch) | separate Rust binary `jiuzhuan-pill-rust` (not in this package) | spawns from launchd (PPID=1, coalition-immune) → kills host → verifies death → grace period → relaunches host |
| Birth agent | a LaunchAgent you register yourself (e.g. `~/Library/LaunchAgents/com.yourname.jiuzhuan-pill.plist`) | dormant launchd agent, waits for kickstart |
| **Resume plugin (this package)** | Cordis host plugin | consumes contract → injects resume message → writes ledger |

The plugin has **zero dependencies**: it only uses host core services (`agents`, `timer`) and the cordis event bus. It does not depend on dsh-session-bridge or any third-party package.

## How it works

1. **Contract**: `~/.dsh/state/continue-contract.json` (fields below), written before the host is killed
2. **Dual channels**:
   - timer channel: scans every 5s; the window covers the contract maxAge (bounded by the boot+60min hard cap) — 1.0.9 replaced the old fixed 4-scan budget, which orphaned contracts when session restore lagged or the session was re-keyed on resume
   - event channel: listens for `agent/created` (hits instantly when the GUI auto-resumes a session, usually within 1s of boot)
3. **Safety gates**:
   - only consumes contracts written *at or before this host boot* (`createdAt <= bootTime`) — a contract written at runtime is deferred to the next restart
   - expired (`maxAgeSec`, default 600s) → `ORPHANED` journal warning (target, age, live-session candidates) + contract renamed `.expired-<date>` (retargeting: rename back to the original name AND refresh `createdAt` to current UTC, or raise `maxAgeSec` — age only grows); malformed → fail-closed, renamed `.failed`, zero retries
   - token replay: a hit in the ledger `selfresume-consumed-tokens.log` skips injection (original untouched)
4. **Window close**: if the window ends (maxAge expiry or boot+60min hard cap) with the contract still unconsumed → `ORPHANED` journal warning with live-session candidates; a not-yet-expired contract is kept in place for manual retargeting, an expired one is renamed `.expired-<date>`
5. **Write-ahead**: ledger first, then injection; success → contract renamed `.done`
6. **Full trail**: `~/.dsh/state/host-relaunch-journal.log`

## Contract format

```json
{
  "sessionId": "target session id — full form session-<uuid>; bare UUID also accepted (1.0.9+)",
  "message": "prompt injected after revival",
  "token": "unique token, format t<n>-<label>-<epoch-ms>; the ledger rejects replays",
  "createdAt": "ISO 8601 UTC with milliseconds",
  "maxAgeSec": 600,
  "reason": "why the restart happened"
}
```

Field requirements:

- **Required**: `sessionId`, `message`, `token`, `createdAt` — missing, wrong-typed, or empty/whitespace-only values make the contract fail-closed (renamed `.failed`). Identifier fields (`sessionId`, `token`) must not contain newlines, and neither may have leading/trailing whitespace.
- **sessionId form**: the host agent registry key is the full form `session-<uuid>`; a bare UUID is also accepted — since 1.0.9 resolution tries exact → `session-` prefixed (bare id) → stripped (prefixed id) forms in order; the last two are mutually exclusive, so exactly one variant is ever tried (a bare-id contract silently never matched before that, see the 2026-12-29 live-incident lesson).
- **Optional**: `maxAgeSec` (default 600). Non-finite (e.g. `Infinity`), non-positive, or non-numeric (string/boolean/object) values fall back to the default 600s with a journal note — they are never accepted as-is.
- **Optional**: `reason` — informational only; the plugin does not read it.

## State files (`~/.dsh/state/`)

| File | Purpose |
|---|---|
| `continue-contract.json` | the contract (`.done` after injection, `.failed` when malformed, `.expired-<date>` when aged out unconsumed; same-day duplicates are numbered `.done-2`, `.failed-2`, … so evidence files never overwrite) |
| `selfresume-consumed-tokens.log` | consumed-token ledger |
| `host-relaunch-journal.log` | plugin consumption journal |

> Deployment hygiene: do NOT set `DSH_SELFRESUME_STATE_DIR` in the host environment — it silently overrides the state directory (test-isolation hook, default off).

## Install

**One-click via the plugin market (being indexed)**

In DeepSeek Harness, open the plugin market (dsh-market) and search for
`dsh-host-selfresume` — once the catalog listing merges (submission under
review; typically within a day or two), install is one click, no commands.
Until then, the CLI and dialog routes below work today.

**Via CLI (npm)**

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add dsh-host-selfresume
```

Copy-paste ready for the standard `web` profile. If you use a different
profile, replace `web` with your own profile name (`ls ~/.dsh/profiles/`
lists them). The command installs the package and registers it in the
profile's bundle list automatically.

For the reserved `desktop` profile: use the CLI carrier shipped inside
DeepSeek Harness (the separately installed homebrew `dsh` rejects the
desktop profile); open Desktop once to initialize its profile, then fully
quit it before running the command.

**Via CLI (GitHub source)**

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:m8f1m8f1/dsh-host-selfresume
```

(pnpm git-dependency syntax, forwarded verbatim.)

**Via the native Add-plugin dialog (no commands)**

Plugins → Add plugin → paste one of these into the dialog:

- `github:m8f1m8f1/dsh-host-selfresume` (GitHub source)
- `dsh-host-selfresume` (npm source; the install-source dropdown also offers the mainland-China mirror)

Then click Install → enable. Real-user verified on 2026-12-17 (installed + enabled 1.0.3 through this dialog).

For a local development clone: pick the cloned directory in the same dialog, or ask your agent to run `plugin_manager` `install_bundle` with `dsh-host-selfresume` as the target.

**Which source should I pick? (update experience)**

- **npm source** — full native update experience: the plugin page checks the registry (refresh button / Versions section), lists available versions, and updates in place with automatic rollback on failure.
- **GitHub source** — source-managed by design: for git-installed copies the plugin page intentionally shows no update check, version list, or update button. Update by re-running the same install command (it fetches the repository default branch).

If you want in-UI updates, install from npm; if you prefer the repo-direct source, updates are manual by design.

## Verification

After installing, confirm in the Plugins panel that `dsh-host-selfresume` shows as enabled.
The package was validated through multiple rounds of independent read-only audits
(behavioral tests with isolated HOME, pack/install/load tests, credential and privacy scans).

## Compatibility

- `engines.dsh`: `>=0.1.7-0` (lower bound only, backward compatible)
- `engines.node`: `>=20`
- zero runtime dependencies
- pure JavaScript, zero platform-specific code — runs wherever DSH runs

### Tested platforms

| Platform | DSH / Node | Verified scope |
|---|---|---|
| macOS (Apple Silicon) | DSH 0.3.0-rc.3 / Node 26 | **Full loop**: install → contract → kill-relaunch → resume injection (4 live soul-revival runs, tokens t180–t184) |
| Linux (Mint 22.3, x86_64) | DSH 0.2.2-rc.5 / Node 24 | **Full loop**: remote install (npm & GitHub) → load → contract → host restart → session resume → injection (INJECT_OK via agent/created 0.3s after boot, model replied to the injected prompt) |
| Windows | — | Not tested yet — feedback welcome via [Issues](https://github.com/m8f1m8f1/dsh-host-selfresume/issues) |

### Troubleshooting

- **New release not installable right after publish?** pnpm 11+ supply-chain protection (`minimumReleaseAge`, default 1440 min) may silently fall back to an older version or block resolution. Fix: add `- dsh-host-selfresume` under `minimumReleaseAgeExclude` in your profile's `pnpm-workspace.yaml` (package-level exclusion covers all versions). Observed unaffected on pnpm 12.x.

## Release & npm publishing

Releases are automated: pushing a `v*` tag triggers the `release` workflow, which smoke-checks the tagged content and publishes it to npm (`--provenance`, with dist-tag routing — prereleases never land on `latest`).

**Release flow (maintainers):**

1. Bump the version in `package.json` + `dsh.plugin.json` + add a `CHANGELOG.md` entry (the three must agree).
2. Land the change via PR (all code changes go through PRs).
3. Tag and push: `git tag -a v<version> -m "..." && git push origin v<version>`.
4. The workflow publishes; verify with `npm view dsh-host-selfresume version dist-tags.latest`.

**One-time repo setup (owner):** the publish job needs an `NPM_TOKEN` secret — GitHub repo → Settings → Secrets and variables → Actions → New repository secret, value = an npm **granular token** with publish permission for this package (minimal scope; 2FA accounts: a token that can bypass 2FA, or handle OTP). Without it the job fails fast with a clear error.

**Foolproof gates in the workflow:** the tag version must equal the `package.json` version (`v<version>` exact match, else fail); a missing `NPM_TOKEN` fails with instructions; prerelease suffixes route to their own dist-tag.

**Future upgrade (recommended):** npm [trusted publishing](https://docs.npmjs.com/trusted-publishers/) (OIDC, GA since 2025-07) removes the long-lived token entirely — needs npm CLI ≥ 11.5.1 / Node ≥ 22.14 and a one-time configuration on the npmjs.com package settings side.

## License

MIT
