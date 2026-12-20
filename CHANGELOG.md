# Changelog

All notable changes to the Huly CLI are documented in this file.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Platform s0.7.445 compatibility (Stage 1 + new model surface).** Against
  servers on `s0.7.445` (model `0.7.438`) with the pinned `0.7.423` SDK:
  `getLoginCapabilities` preflights for `signup`/`workspace create`
  (`DISABLE_SIGNUP`, `WORKSPACE_CREATION=admin`); `platform:status:OtpLocked`
  maps to rate-limit exit 5 and non-JSON gateway `Failed to fetch: <status>`
  errors map to Server exit 7; audit fields are rejected in generic
  `--set`/`--unset` writes (and no longer written on activity reply update);
  `MarkupOperations.updateMarkup` is feature-detected with fallback to the
  collaborator RPC; `callout`/`gif` prosemirror nodes are shimmed for the
  pinned markdown serializer (`[!NOTE]` blockquote / image) on read.
  New commands/flags: `huly time start|stop|discard` (issue timers),
  `project create/update --hours-per-day`, `channel/dm create-issue
  --from-message`, `--quote` on message sends, `action create
  --from-message`, `notification settings --workspace-defaults`, and
  `document snapshot-restore`. Also fixes channels/DMs being created in the
  wrong space (`chunter:space:Chunter` → `core:space:Space`), which made
  their messages invisible.

- **Platform s0.7.445 SDK parity (Stage 2).** The pinned `0.7.423` SDK is
  replaced by source-built `@hcengineering/*` tarballs from
  `Platform-Collective/platform@s0.7.445` (vendored in `vendor/`, rebuilt by
  `scripts/vendor-sdk.sh`, shipped via `scripts/publish.sh` staging).
  Type shims deleted; code uses the real SDK types, exported
  `NodeWebSocketFactory`, typed `getLoginCapabilities()`, and the public
  `PlatformClient` markup surface. The Stage 1 `callout`/`gif` read shim is
  removed — the vendored serializer round-trips both natively.


- **`huly issue create` / `issue update` auto-seed the 5 platform `TypeIssuePriority`
  records (HULY-7).** When the workspace has zero `tracker:class:TypeIssuePriority`
  entries (e.g. self-hosted installs created with `INIT_REPO_DIR=/no-init-scripts`
  in the `workspace` service), `resolvePriority` now seeds
  `Urgent / High / Medium / Low / NoPriority` into `core:space:Model` before
  resolving `--priority`. Self-healing. Gated by `--minimal` /
  `HULY_OPINIONATED=0` (the existing opinionated-defaults master switch).
  Aliases `--priority Normal` → `Medium` and `--priority None` →
  `NoPriority` are accepted for backward compatibility with the old
  `--priority` help text. Verified against `huly.aaravlabs.com` (workspace
  `Life`): auto-seeded all 5 priorities, `--priority High` resolved,
  `--priority Normal` resolved to `Medium`, `issue update --priority
  Urgent` updated correctly, `--minimal` still throws CLI-13 on bogus
  names.
- **`huly signup`** — new command to create an account on the Huly server.
  Accepts `--headless` (use env vars only, no prompts) and `--create-workspace
  <name>` to create a workspace as part of signup. The interactive mode prompts
  for a workspace name by default and sets it as active. (#signup)
- **Phases 11, 14, 15, 16** of the 18-phase parity plan are now implemented:
  - **Phase 11 — Spaces / Associations / Relations / Task management**:
    `huly space`, `huly space-type`, `huly association`, `huly relation`,
    `huly project-type`, `huly task-type`, `huly issue-status` (sub-resources
    for the 18-phase parity plan). Space membership add/remove, owner-set,
    and permissions list all work end-to-end against the live Huly server.
  - **Phase 14 — Activity**: `huly activity list/get/pin`, `react
    --add/--list/--remove`, `reply add/list/update/delete`, `saved
    save/list/unsave`, `mentions`. All paths round-trip against the live
    Huly server.
  - **Phase 15 — Notifications**: `huly notification list/get`,
    `mark-read/unread/mark-all-read`, `archive/unarchive/delete`,
    `unread-count`, `contexts list/get/pin/hide`, `subscribe/unsubscribe`,
    `types`, `settings list/update`. `providers` is currently broken
    server-side (see `docs/issues.md` §3.8).
  - **Phase 16 — Approvals**: `huly approval list/get`, `request`,
    `comment`, `approve`, `reject`, `cancel`, `delete`. The full lifecycle
    — request → comment → approve (status `Completed`), request → reject
    (status `Rejected`), request → cancel (status `Cancelled`) — was
    verified against the live Huly server.
- `huly card create --parent <ref>` — sub-cards can now be created via the
  CLI; `parentInfo` is built from the parent's chain. (#parentInfo)

### Fixed

- **`huly issue get` failed outright with `domain not found:
  core:class:Account`.** The assignee display label was resolved with
  `findOne(CLASS.Account, { _id: issue.assignee })`, which was wrong twice
  over. `issue.assignee` holds a `contact:class:Person` `_id` (the Person's
  `personUuid` is the account uuid), not a `core:class:Account` `_id` — every
  other assignee path in the CLI (`resolveAssignee`, `user find`) resolves
  through `contact:class:Person`. And `core:class:Account` is not
  domain-mapped in the client model, so `findOne` **threw**, and because the
  throw was uncaught it aborted the whole command: a purely cosmetic field
  broke a core read. Verified against a live v0.7.426 workspace, where
  `issue.get`, `--json`, and `--markdown` all returned exit 2 before the fix.
  Now probes `contact:class:Person` then `contact:class:Employee`, matching
  the convention already used in `todo.ts`, and collapses any failure to
  `null` so a display label can never fail the command.
- **`--status-category` was broken against every real workspace, silently
  disabling the ProjectToDo cascade trigger.** `resolveStatusByCategory`
  queried `IssueStatus` with `{ space: project._id }`, but `IssueStatus`
  records live in `core:space:Model` and are identified by `ofAttribute` —
  every other status lookup in the file (`firstStatus`, `resolveStatus`,
  `issue list --status-category`) already filters that way. Against a live
  v0.7.426 workspace the query matched nothing, so
  `huly issue create --status-category ToDo` failed with
  `no statuses in category "ToDo" for project TSK / available categories in
  this project: (none)`, and because `createIssue`'s opinionated path
  swallows that `NotFound` and falls back to `resolveStatus(undefined)`,
  **every new issue silently landed in `Backlog` instead of `ToDo`**.
  That is precisely the category that makes the server-side `ProjectToDo`
  cascade fire for an assignee, so the documented opinionated default was
  not happening. Fixed to filter by `ofAttribute`; verified against a live
  workspace that `--status-category ToDo` and the bare default both now
  resolve to `tracker:status:Todo`.
- **`--status-category` casing was inconsistent between commands.**
  `issue list` validated the category case-sensitively while
  `create`/`update` resolved it case-insensitively, so `--status-category
  active` worked on create but was rejected on list. The list-side filter
  also compared the stored category against the raw input
  (`'Active' === 'active'`), so even past validation it matched nothing.
  Both now fold case, matching `resolveStatusByCategory`.
- **Platform status codes fell through to exit `1`.** Huly's SDK raises
  `PlatformError`, which carries a *string* status code
  (`platform:status:AccountNotFound`) rather than a numeric HTTP status, so
  none of the `PLATFORM_*`/`401`/`403` branches in `handleError` matched.
  A wrong password or unknown account therefore exited `1` (Generic),
  making credential failures indistinguishable from crashes. Added a
  mapping from `platform:status:*` onto the documented exit-code table,
  matching both a structured `status.code` and the code embedded in the
  message text (which is the shape the CLI actually prints).
  `AccountNotFound`/`AccountNotConfirmed`/`Forbidden` → `3`,
  `WorkspaceNotFound`/`PersonNotFound` → `2`, `BadRequest` → `4`,
  `AccountAlreadyExists` → `6`. Unmapped statuses still exit `1`.
- **`huly issue create --dry-run` mutated the server before the dry-run guard.**
  Three writes happened ahead of the `if (opts.dryRun)` bail-out: the
  `$inc: { sequence: 1 }` on the Project that reserves an issue number, the
  `uploadMarkup` of the description (a blob write to MinIO), and
  `ensureDefaultStatuses` (creating `IssueStatus` docs). `--dry-run` is
  documented as "print intended tx, do not apply", and `resolvePriority`
  already gated its own seeding on `dryRun` — so issue create was
  inconsistent with its own documented contract. Every dry run silently
  burned an issue number and, when a description was supplied, left an
  orphaned blob in storage. Fixed: `--dry-run` now reads the current
  sequence and predicts the next number instead of `$inc`-ing it, carries
  the raw markup in the preview instead of uploading it, and skips status
  seeding (reporting the same "no IssueStatus" condition a real create
  would hit). The `$inc` rollback path for genuine failures is unchanged.
- **The default issue status was effectively arbitrary.** `firstStatus`
  sorted `IssueStatus` docs with `(a.rank ?? 0) - (b.rank ?? 0)`, but
  `rank` is not a number on the wire — the platform stores it as a
  fraction-index string like `'0|aaaaa:'`. String subtraction yields `NaN`,
  `toSorted` reads a `NaN` comparator result as `0`, and the sort became a
  stable no-op. The "lowest-rank status" default therefore returned
  whatever order `findAll` happened to produce, so it varied by workspace
  and by server-side storage order. Fixed by comparing the fraction-index
  strings with `localeCompare`, matching what `resolveStatusByCategory`
  already did. Exported as `compareStatusRank` and covered by regression
  tests. Note: on a live v0.7.426 workspace `IssueStatus.rank` is `null`,
  so this defect was latent there and the fix is defensive — it matters
  for workspaces and versions that do populate `rank`.
- **Auth failures exited `1` instead of the documented `3`/`4`.** The auth
  client threw bare `Error`s for `auth required`, `workspace required`, and
  the "succeeded but no token returned" cases. `handleError` classifies
  `CliError` first and falls through to `ExitCode.Generic`, so scripts doing
  `case $? in 3) huly login ;; esac` — which the docs explicitly
  encourage — never fired. `env.ts`'s `requireUrl` already threw the
  correct `CliError`, so this was an inconsistency within the same layer.
  Fixed to use `CliError` with `Auth` (3), `Validation` (4), and `Server` (7).
- **A corrupt `credentials.json` bricked every subsequent command.**
  `saveCredentials` used a plain truncating `writeFile` while
  `saveBootstrap` already used tmp-file + `rename`, and `loadCredentials`
  only handled `ENOENT` — so a `SyntaxError` escaped. A crash mid-write, or
  two concurrent CLI processes racing the read-modify-write in
  `setCachedCreds`/`setCachedWorkspaceToken`, left unparseable JSON that
  every later command died on. There is no `huly logout`, so the only
  recovery was hand-editing the file. Fixed: `saveCredentials` now writes
  atomically (temp file → chmod → rename), and `loadCredentials` quarantines
  a corrupt file (matching `loadBootstrap`) and treats it as a cache miss.

- **`huly issue create` returned an off-by-one id in the bypass path.** The
  bypass helper used `tx._id` instead of `tx.objectId`. Since
  `TxFactory.createTxCreateDoc` calls `generateId()` twice — once for the
  tx's own `_id` and once for the `objectId` (when no id is passed) — the
  two are consecutive counter values, and the local SDK was returning the
  earlier one. Consequence: every issue was created with an id that didn't
  match the actually-stored `_id`, and any subsequent `resolveRef` on the
  returned id failed. The smoke test had to fall back to list-by-title
  matching. Fixed: the bypass path now returns `tx.objectId`. (#1.9)
- **`huly issue create` did not set `number` or `identifier`.** The server's
  `OnIssueUpdate` trigger only computes parent estimations, never the
  sequence. The reference front-end (`CreateIssue.svelte:465-477`) is the
  only place that did the `$inc: { sequence: 1 }` + `identifier = ${
  project.identifier}-${number}` dance. The CLI now mirrors that step, so
  `huly issue create` returns `TSK-1`, `TSK-2`, etc. and `huly issue get
  TSK-1` resolves. (#1.10)
- **`huly project create` did not set `defaultTimeReportDay`,
  `defaultIssueStatus`, or `defaultAssignee`.** The `Project` interface
  declares all three as required-ish; the front-end's
  `CreateProject.svelte:133-137` always sets them. The CLI now sets them
  too. (#1.11)
- **`huly issue create` hardcoded `data.kind = 'tracker:issue:default'`.**
  Custom task-type projects don't have a default-issue ref. The CLI now
  queries the project's first `TaskType` and falls back to the hardcoded
  id only if the project has none. (#1.12)
- **`huly activity saved` used `addCollection` for `SavedMessage`**;
  `SavedMessage` extends `Preference`, not `AttachedDoc`, so the wrong space
  was used. Switched to `createDoc`/`removeDoc` against the message's own
  space. (#1.13)
- **`huly whoami` reported the first cached account on the URL**, not the
  one specified by the env vars. The CLI now prefers `env.email` over the
  cached account when resolving identity. (#1.14)
- **`huly issue create --parent <ref>` only set `data.parent`**, leaving
  the `parents` ancestor array as `[]`. Sub-issue hierarchies were broken
  for any client not mirroring the front-end. The CLI now walks the
  parent's `parents` array and prepends the immediate parent. (#1.15)
- **`huly issue create` human output printed the raw UUID** instead of
  `TSK-1`. Now re-fetches the issue to display the assigned identifier, and
  falls back to the UUID if the local server hasn't assigned one. (#1.10)
- **`huly issue label remove` rejected labels that WERE attached to the
  issue** with `label <name> not found`. The implementation first looked up
  the label in the workspace-level `tags:class:TagElement` catalog and
  bailed out if it could not be resolved there — but a label can be
  attached to an issue even when no matching catalog entry exists. Now
  looks up `tags:class:TagReference` directly by
  `attachedTo = issue._id` + `title = <name>`, mirroring how the labels are
  actually stored. (#48)

### Changed

- `scripts/smoke.sh` phase 11 no longer has the `sleep 1` + list-by-title
  workaround for the ID race. IDs returned from `issue create` now match
  the stored `_id` (see "Fixed" above). (#1.9)
- `scripts/smoke.sh` phase 9 (calendar) bootstrap logic was rewritten to
  use `jq 'length'` on the calendar list instead of `grep -q .`, which
  matched the table title "calendars" and never triggered the create. The
  smoke-cal cleanup is now wrapped in `set +e` / `set -e` so any best-effort
  failure doesn't abort the all-mode wrapper. (#smoke)
- `docs/issues.md` updated to reflect the new fixes (§1.9–§1.17 in the
  CLI-side bugs table) and the new server-side findings (§3.7
  `OnIssueUpdate` crash on `targetParents`, §3.8 `NotificationProvider` no
  domain, §3.9 no `OnIssueCreate` trigger / `Identifier` typed attribute
  pattern, §3.10 `core:class:Association` list empty).

### Known limitations (not in this release)

- `huly notification providers` errors with `domain not found`. Server-side:
  the `NotificationProvider` class has no domain registered (see
  `docs/issues.md` §3.8).
- `huly association list` shows `(no associations)` after a successful
  `create`. Server-side: the `core:class:Association` class isn't bound
  to a queryable domain (see `docs/issues.md` §3.10).
- `bash scripts/smoke.sh all` (the all-mode wrapper) exits silently
  around phase 9, even though `bash scripts/smoke.sh 9` standalone passes
  and all other phases (0–8, 10–16) pass individually. The wrapper, not
  the phases, needs investigation. See `scripts/smoke.sh` line ~281 (the
  `set +e`/`set -e` around the smoke-cal cleanup is a partial mitigation;
  the real fix is in the wrapper's pipefail handling). (#smoke)
