#!/usr/bin/env bash
# vendor-sdk.sh — build the @hcengineering/* SDK from Platform-Collective/platform
# source at a server tag and pack tarballs into vendor/ for huly-cli.
#
# Upstream npm stops at @hcengineering/*@0.7.423 and there is no published
# 0.7.445 SDK, so Stage 2 of docs/reference/platform-0.7.445-update-findings.md
# vendors source-built tarballs instead. The resulting tarballs are consumed
# via pnpm overrides in pnpm-workspace.yaml (file:./vendor/*.tgz), with
# packages/cli shipping them as bundledDependencies at publish time.
#
# Usage:
#   bash scripts/vendor-sdk.sh [TAG]          # default TAG=s0.7.445
#   PLATFORM_DIR=/path/to/checkout bash scripts/vendor-sdk.sh s0.7.445
#
# Requirements:
#   - Node 24 on PATH (Rush in foundations/core requires <25; the default
#     toolchain ships Node 26). Install with: nvm install 24
#   - git, network access (npm registry + github.com)
#
# After a successful run:
#   1. Update the file: overrides in pnpm-workspace.yaml to the new tarball
#      names/versions printed at the end.
#   2. Update the caret ranges in packages/cli/package.json to the packed
#      versions of the six direct dependencies.
#   3. Run `pnpm install`, `pnpm verify`, and the smoke phases.
#
# Known upstream quirks this script works around (verified at s0.7.445):
#   - foundations/core ships no pnpm-lock.yaml, so `rush update` (not
#     `rush install`) must generate one; fresh resolution then fails strict
#     peer checks on newer @opentelemetry/* peers → strictPeerDependencies
#     is relaxed in the throwaway checkout only.
#   - @hcengineering/platform-rig lives in sibling Rush repo
#     foundations/utils and is declared as workspace:^… in foundations/core;
#     replaced with the plain caret range so pnpm resolves the published
#     rig from npm. Throwaway checkout only — never committed upstream.
#   - `rush build` does not emit .d.ts files (esbuild transpile wins the
#     race against the rig's validate step). Types are emitted by running
#     `compile validate` per package in topological order.
set -euo pipefail

TAG="${1:-s0.7.445}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="$REPO_ROOT/vendor"

# Packages to pack: CLI direct deps + their transitive @hcengineering closure.
# Order matters for the type-emission step (topological: deps first).
PACKAGES=(
  platform
  measurements
  analytics
  core
  account-client
  collaborator-client
  rpc
  client
  text-core
  text-html
  text
  text-markdown
  client-resources
  api-client
)

command -v git >/dev/null || { echo "error: git is required" >&2; exit 1; }
NODE_MAJOR="$(node -e 'console.log(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" != "24" ]; then
  echo "error: Node 24 is required (Rush needs <25), found $(node --version)." >&2
  echo "       Install it with: nvm install 24 && nvm use 24" >&2
  exit 1
fi

# --- 1. Source checkout at TAG (sparse: foundations/core only) ----------------
if [ -n "${PLATFORM_DIR:-}" ]; then
  WORK="$PLATFORM_DIR"
  echo "==> Using existing checkout at $WORK"
else
  WORK="$(mktemp -d)"
  echo "==> Cloning Platform-Collective/platform into $WORK"
  git clone --filter=blob:none --no-checkout \
    https://github.com/Platform-Collective/platform "$WORK/platform-src" >/dev/null
  WORK="$WORK/platform-src"
fi
cd "$WORK"
git sparse-checkout init --cone >/dev/null 2>&1 || true
git sparse-checkout add foundations/core
git checkout "$TAG"
CORE="$WORK/foundations/core"
cd "$CORE"

# --- 2. Throwaway-checkout workarounds (see header) ---------------------------
echo "==> Applying throwaway-checkout fixes (platform-rig range, peer deps)"
grep -rl '"@hcengineering/platform-rig": "workspace:' packages/*/package.json common/scripts/package.json 2>/dev/null \
  | xargs -r sed -i 's#"@hcengineering/platform-rig": "workspace:#"@hcengineering/platform-rig": "#'
sed -i 's/"strictPeerDependencies": true/"strictPeerDependencies": false/' \
  common/config/rush/pnpm-config.json

# --- 3. Install + build the closure -------------------------------------------
echo "==> rush update (generates the missing shrinkwrap)"
node common/scripts/install-run-rush.js update 2>&1 | tail -3
echo "==> rush build --to @hcengineering/api-client --to @hcengineering/text-markdown"
node common/scripts/install-run-rush.js build \
  --to @hcengineering/api-client --to @hcengineering/text-markdown 2>&1 | tail -3

# --- 4. Emit declaration files in topological order ---------------------------
# `rush build` transpiles to lib/ but does not emit types/ (see header).
echo "==> Emitting .d.ts per package (topological order)"
for p in "${PACKAGES[@]}"; do
  (cd "packages/$p" && ./node_modules/.bin/compile validate >/dev/null 2>&1) \
    || { echo "error: type emission failed for $p" >&2; exit 1; }
done

# --- 5. Pack tarballs into vendor/ ---------------------------------------------
PNPM="$CORE/common/temp/pnpm-local/node_modules/.bin/pnpm"
mkdir -p "$VENDOR_DIR"
rm -f "$VENDOR_DIR"/hcengineering-*.tgz
echo "==> Packing tarballs into $VENDOR_DIR"
for p in "${PACKAGES[@]}"; do
  (cd "packages/$p" && "$PNPM" pack --pack-destination "$VENDOR_DIR" >/dev/null 2>&1) \
    || { echo "error: pack failed for $p" >&2; exit 1; }
done

# --- 6. Report -------------------------------------------------------------------
echo
echo "Done. Vendored tarballs:"
ls -1 "$VENDOR_DIR"/hcengineering-*.tgz
echo
echo "Next: sync the version strings in pnpm-workspace.yaml (overrides) and"
echo "packages/cli/package.json (direct dependency ranges), then:"
echo "  pnpm install && pnpm verify"
