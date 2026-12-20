#!/usr/bin/env bash
# publish.sh — pack (and optionally publish) @iamcoder18/huly-cli with the
# vendored @hcengineering SDK bundled in.
#
# Why not plain `npm publish` in packages/cli? The SDK is vendored as
# tarballs in vendor/ (built by scripts/vendor-sdk.sh; upstream npm stops
# at 0.7.423). packages/cli declares the @hcengineering/* deps in
# `bundledDependencies`, so npm copies them into the published tarball —
# but npm's packer crashes ("Exit handler never called") when bundling
# over pnpm's symlinked store. This script therefore stages a copy of the
# package inside the repo, installs it there with npm (real node_modules
# directories, @hcengineering/* forced to the vendored tarballs via npm
# overrides), and packs from the staging dir. Consumers (npm or pnpm)
# then install the bundled SDK without needing vendor/ or the registry
# copies. Verified against both npm and pnpm consumers.
#
# Usage:
#   pnpm build
#   bash scripts/publish.sh            # leaves .publish-staging/<tarball>
#   bash scripts/publish.sh --publish  # same, then `npm publish` the tarball
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_DIR="$REPO_ROOT/packages/cli"
STAGE="$REPO_ROOT/.publish-staging/pkg"

PUBLISH=""
[ "${1:-}" = "--publish" ] && PUBLISH=1

[ -f "$CLI_DIR/dist/index.js" ] || { echo "error: dist/index.js missing — run \`pnpm build\` first" >&2; exit 1; }
ls "$REPO_ROOT"/vendor/hcengineering-*.tgz >/dev/null 2>&1 \
  || { echo "error: no vendored tarballs in vendor/ — run scripts/vendor-sdk.sh" >&2; exit 1; }

echo "==> Staging package in $STAGE"
rm -rf "$REPO_ROOT/.publish-staging"
mkdir -p "$STAGE"
cp -R "$CLI_DIR/dist" "$CLI_DIR/bin" "$STAGE/"
cp "$REPO_ROOT/README.md" "$REPO_ROOT/LICENSE" "$STAGE/"
cp "$CLI_DIR/package.json" "$STAGE/package.json"

# Rewrite the staging package.json: point every @hcengineering/* resolution
# (direct + transitive) at the vendored tarballs via npm overrides, and
# bundle the full vendored closure.
python3 - "$STAGE/package.json" "$REPO_ROOT/vendor" <<'PY'
import json, sys, glob, os
pkg_path, vendor = sys.argv[1], sys.argv[2]
d = json.load(open(pkg_path))
overrides = {}
bundled = []
for tgz in sorted(glob.glob(os.path.join(vendor, "hcengineering-*.tgz"))):
    name = "file:" + os.path.join("..", "..", "vendor", os.path.basename(tgz))
    # Derive the package name from the tarball's own package.json is overkill;
    # vendor filenames are hcengineering-<pkg>-<version>.tgz where <pkg> may
    # itself contain dashes, so read the manifest instead.
    import tarfile
    with tarfile.open(tgz) as tf:
        manifest = json.loads(tf.extractfile("package/package.json").read())
    overrides[manifest["name"]] = name
    bundled.append(manifest["name"])
# npm rejects overrides that conflict with a direct dependency spec, so in
# the staging copy the direct @hcengineering/* deps become the file: specs
# themselves and overrides cover only the transitive-only packages.
for name in list(d.get("dependencies", {})):
    if name in overrides:
        d["dependencies"][name] = overrides.pop(name)
d["overrides"] = overrides
d["bundledDependencies"] = sorted(bundled)
json.dump(d, open(pkg_path, "w"), indent=2)
open(pkg_path, "a").write("\n")
print(f"overrides+bundled: {len(bundled)} packages")
PY

echo "==> npm install in staging (vendored SDK, real dirs)"
(cd "$STAGE" && npm install --ignore-scripts --no-audit --no-fund 2>&1 | tail -2)

echo "==> npm pack"
TARBALL="$(cd "$STAGE" && npm pack --silent)"
mv "$STAGE/$TARBALL" "$REPO_ROOT/.publish-staging/"
echo "packed: .publish-staging/$TARBALL"

if [ -n "$PUBLISH" ]; then
  echo "==> publishing .publish-staging/$TARBALL"
  npm publish "$REPO_ROOT/.publish-staging/$TARBALL"
else
  echo "dry run only — re-run with --publish to upload, or publish manually:"
  echo "  npm publish .publish-staging/$TARBALL"
fi
