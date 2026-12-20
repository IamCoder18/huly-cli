---
title: Platform 0.7.445 update findings
description: Audit of the Platform-Collective/platform changes from s0.7.426 to s0.7.445 and the huly-cli changes needed to work fully on that version.
---

# Platform 0.7.445 update findings

Findings from auditing `Platform-Collective/platform` between the version
this CLI was built against (`s0.7.426`, SDK pin `0.7.423`) and the version
currently deployed (`s0.7.445`, model version `0.7.438`), plus how to fix
huly-cli to work fully on it. Status: **Stage 1, the optional new-model-surface
table, and Stage 2 implemented (2026-12-20)** and verified against the local
`s0.7.445` test fork (533 unit tests; smoke phases 0–15 pass — phase 16 fails
pre-existing on its `--tx-json` approval requirement, untouched here).
Stage 3 (swap vendored tarballs for upstream-published packages) remains
pending the first upstream `v*` tag above `v0.7.423`.

## Scope and method

- Range audited: tags `s0.7.426..s0.7.445` in
  `https://github.com/Platform-Collective/platform` — 580 commits.
  `develop` HEAD is 10 commits further but is not deployed anywhere.
- Deployed servers checked: `huly.aaravlabs.com` and the local test fork
  (`platform-selfhost-test`, `http://192.168.1.83:7180`), both reporting
  `VERSION: 0.7.445`, `MODEL_VERSION: 0.7.438` in `config.json`.
- The test fork was brought up with Docker Compose and exercised with the
  current CLI build (SDK `0.7.423`):
  - `signup` + `create-workspace`, `whoami`, `workspace list`,
    `project list` all work.
  - `bash scripts/smoke.sh <phase>` passes for phases 0–16.
  - `pnpm test` (495 tests) and `typecheck` pass.

Conclusion: the `s0.7.445` server is wire-compatible with the pinned
`0.7.423` SDK. Nothing in the protocol broke. The work below is about
correctness on new server behaviour, new model surface, and SDK parity —
not about fixing a broken connection.

## Required changes

### Stage 1 — CLI-side (ships now, no SDK bump needed)

The server-side model is fetched at runtime, and the CLI mostly addresses
classes by string ID, so new server classes/features are reachable without
new SDK packages.

- `src/transport/identifiers.ts` — add the new classes:
  `tracker:class:IssueTimer` and
  `notification:class:WorkspaceNotificationTypeSetting` (domain
  `workspace-notification`). No existing class ID was renamed or removed
  in the CLI surface (`tracker:class:Issue`, `chunter:class:ChatMessage`,
  etc. unchanged).
- `src/output/errors.ts` — map the new platform status
  `platform:status:OtpLocked` (OTP attempt limiting) to an auth/rate-limit
  exit code. Also map the account-client's new plain
  `Failed to fetch: <status> <statusText>` errors (non-JSON gateway
  responses) to the `Server` exit code instead of Generic.
- `src/auth/client.ts` — call the new account RPC
  `getLoginCapabilities()` (raw RPC over `_accounts` is enough; the pinned
  SDK's `AccountClient` type does not expose it yet) and preflight
  `signup` / `workspace create` against server policy:
  `DISABLE_SIGNUP` (set on prod), `WORKSPACE_CREATION=admin`
  (workspace creation restricted to platform admins), and
  `DISABLE_GUEST_LOGIN`.
- `src/resources/activity.ts` — remove the explicit
  `modifiedOn: Date.now()` write on reply update. Core audit fields
  (`modifiedOn`, `modifiedBy`, `createdOn`, `createdBy`) are now
  `@ReadOnly()` in the model (#325). Smoke still passes (the server
  tolerates it), but the write is dead and generic `--set modifiedOn=…`
  paths should strip/block audit keys.
- `src/resources/_helpers.ts` (+ `src/commands/dry-run.ts`,
  `src/types/markup-operations.ts`) — feature-detect the new public
  `MarkupOperations.updateMarkup(class, id, attr, value, format)` and
  fall back to the current private
  `client.markup.collaborator.updateMarkup({objectClass, …})` hack when
  absent. Also shim the new `callout` and `gif` ProseMirror nodes in the
  CLI's JSON layer (`callout` ↔ `[!NOTE]` blockquote, `gif` ↔ image) so
  the pinned `text-*` packages round-trip web-created content instead of
  dropping it in `--markdown`/HTML conversion. Smoke does not cover this.

### Stage 2 — SDK parity (implemented)

Implemented via `scripts/vendor-sdk.sh` (rebuildable per server tag):
`@hcengineering/*` on npm still stops at `0.7.423`, so the SDK is built
from `Platform-Collective/platform` source at `s0.7.445` with Node 24
(Rush in `foundations/core` requires `<25`; sparse-checkout `foundations/core`
only). `rush build --to @hcengineering/api-client --to @hcengineering/text-markdown`
builds the 14-package closure, and the tarballs land in `vendor/` (~1 MB),
consumed locally via `file:` overrides in `pnpm-workspace.yaml`. Direct
dependency ranges in `packages/cli/package.json` match the vendored
versions; publishing uses `scripts/publish.sh`, which stages the package,
installs with npm (real `node_modules`), and packs with
`bundledDependencies` so npm **and** pnpm consumers receive the vendored
SDK (plain `npm publish` from `packages/cli/` crashes bundling over pnpm's
symlinked store, and pnpm rejects `bundledDependencies` under its isolated
linker — both verified).

Upstream quirks the script works around (throwaway checkout only):

- No committed `pnpm-lock.yaml` in `foundations/core` → `rush update`
  must generate the shrinkwrap; fresh resolution then fails strict peer
  checks on newer `@opentelemetry/*` peers, relaxed in the checkout.
- `@hcengineering/platform-rig` lives in the sibling `foundations/utils`
  Rush repo but is declared `workspace:^…` in `foundations/core`; the
  script rewrites it to the plain caret range (resolves the published rig).
- `rush build` does not emit `.d.ts` files (the rig's esbuild transpile
  wins the race against its validate step); types are emitted by running
  `compile validate` per package in topological order.

Code migration (step 4 of the original plan): `src/types-shim.d.ts`,
`src/types/hcengineering-shims.d.ts`, and `src/types/markup-operations.ts`
are deleted; the CLI uses the real SDK types, the exported
`NodeWebSocketFactory` (local factory kept only for the insecure-TLS
variant), typed `AccountClient.getLoginCapabilities()`, and the public
`PlatformClient.fetchMarkup/uploadMarkup/updateMarkup` surface directly.
The Stage 1 callout/gif read shim is gone — the vendored `text-markdown`
serializer round-trips both natively (verified: `[!NOTE]` blockquote and
`gif` nodes survive markdown → markup → markdown).
Value imports from the vendored packages are default-import + destructure:
the esbuild CJS re-exports are invisible to Node's cjs-module-lexer, so
ESM named imports fail at runtime despite the types declaring them
(`generateId` additionally goes through `createRequire`, since core's
real default export has no `generateId` under bundler interop).
One runtime adjustment: s0.7.445 `core` memdb logs orphan-transaction
skips to stdout on connect; the line is added to the SDK-noise suppression
in `src/index.ts` (without it, `--json` output is corrupted).

What this buys over Stage 1: native `callout`/`gif` handling, ordered-list
`start` and code-span serializer fixes in `text-markdown`, account-client
error-shape improvements, and `MarkupContent` handling on document updates
in `api-client` (the CLI currently passes raw strings, so it is unaffected
either way).

### Stage 3 — when upstream publishes

When upstream cuts a `v0.7.446+` tag, packages publish as
`@platformcollective/*` with `@hcengineering/*` preserved as npm aliases,
so CLI imports do not change. At that point, swap the vendored `file:`
dependencies for the npm packages and delete `vendor/`.

## New model surface worth exposing (optional, additive)

These shipped in `s0.7.426..s0.7.445`; the CLI does not expose them yet.
Each is a server-side class/action the CLI can mirror from the front-end
`plugins/*-resources` implementations, the same way earlier commands were
built. Verified upstream sources to mirror: issue timers in
`plugins/tracker-resources/src/components/issues/timereport/`
(`startIssueTimer`/`stopIssueTimer`/`discardIssueTimer`) and
create-issue-from-message in
`plugins/tracker-resources/src/message-actions.ts`:

| Feature                                                | Upstream change                                              | CLI equivalent                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Issue timers                                           | `tracker:class:IssueTimer` (#144)                            | `huly time start\|stop\|discard` over `IssueTimer` + `TimeSpendReport` |
| Working-day length                                     | `Project.hoursPerDay` (#286)                                 | `project create/update --hours-per-day`                                |
| Issue from chat message                                | `CreateIssueFromMessage` action (#145)                       | `channel`/`dm create-issue --from-message <ref>`                       |
| Quote message                                          | `QuoteMessage` action (#147)                                 | quote flag on message send/reply                                       |
| Plan message in planner                                | `time.action.PlanMessage` (#165)                             | `action create --from-message <ref>`                                   |
| Workspace notification defaults                        | `notification:class:WorkspaceNotificationTypeSetting` (#161) | `notification settings --workspace` (Owner-only, enforced server-side) |
| Document snapshot restore                              | `DocumentSnapshot` restore (#146)                            | `document snapshot restore <ref> --snapshot-id <id>`                   |
| `Event.importedConferenceLink`, `CalDavCalendar` mixin | calendar sync (#419/#100 area)                               | read-only display in `calendar` output if at all                       |

## Behaviour changes that need no code

Server-side triggers changed under the CLI; current commands already work
because the server does the work:

- Tracker now rebuilds the denormalised issue `parents` chain on
  rename/move/re-parent, and batches sub-issue creation from templates.
  The CLI's manual `parents` construction on `issue create --parent`
  becomes redundant but harmless.
- Planner: completing a ToDo now moves the linked issue to a `Won`
  category status; unplanned todos of the old assignee are removed on
  reassignment; estimation/blockers/start date feed the planner.
  `action complete/list` needs no change — update help/docs wording only.
- Notifications: provider-coverage/suppression logic and workspace-wide
  defaults are server-side; per-user `NotificationTypeSetting` writes by
  the CLI are unchanged.
- Full-text: word-delimiter analyzer v3 + reindex migration, compound-code
  splitting and prefix matching in pickers — server-side only; CLI search
  flags ride on `findAll`.
- Workspace lifecycle: repeated upgrade failures now end in an
  `upgrade-failed` workspace status (and `restore-failed` on restore).
  The CLI prints `mode` as a plain string, so this already displays; a
  friendlier connect error for those modes is optional.

## Known issues unchanged by 0.7.445

Verified on the `s0.7.445` test fork; both pre-date this range:

- `huly notification providers` fails with
  `domain not found: notification:class:NotificationProvider`.
- `huly association list` shows `(no associations)` after a successful
  create.

## Verification checklist for implementation

- `pnpm verify` — format, lint, typecheck, 533 unit tests, build.
- `bash scripts/smoke.sh <phase>` for phases 0–16 against the test fork
  (`HULY_URL=http://192.168.1.83:7180`, test account/workspace per
  `AGENTS.md`; bring the fork up first with
  `docker compose -p huly_v7_test up -d` in `~/apps/platform-selfhost-test`).
- New checks not covered by smoke:
  - callout/GIF content created in the web UI read back via
    `issue get --markdown` without loss,
  - issue timer start/stop lifecycle and `TimeSpendReport` totals,
  - workspace notification defaults written as Owner (allowed) and as
    non-Owner (rejected `Forbidden` → exit 3),
  - `signup` against a server with `DISABLE_SIGNUP=true` fails with a
    clear message before attempting account creation,
  - `OtpLocked` surfaces as auth/rate-limit exit, not Generic.
