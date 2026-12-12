#!/usr/bin/env bash
# Regenerates the lockfile fixtures from the REAL package managers. Network required (a few tiny registry
# packages and one GitHub tag). Not part of the test run: the output is committed.
#
#   bash generate.sh [outDir]      # default: ./generated, then copy the cases you want over their directories
#
# Needs: node >= 20, git, tar, `bun` on PATH (for the Bun cases), and Corepack (for Yarn 3 and 4). npm 6/7/11,
# pnpm 7/8/9/10 and Yarn 1 run through `npx`. npm 6 and Yarn 1 are old: if one cannot run on your Node, its fixture
# is simply not regenerated (the committed file stays valid).
#
# What each directory is: <manager><major>-single is one package; -mono is a workspace of @fixture/app and
# @fixture/lib (read from packages/app); -shrinkwrap is `npm shrinkwrap`; yarn4-protocols adds Berry's portal:, exec:
# and patch: under Plug'n'Play; bun-lockb is Bun's binary lockfile (bunfig saveTextLockfile=false) with the Yarn v1
# text `bun bun.lockb` prints for it.
set -u
export GIT_TERMINAL_PROMPT=0 CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 YARN_ENABLE_IMMUTABLE_INSTALLS=false
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$HERE/generated}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

mk() { node "$HERE/project.mjs" "$OUT/$1" "$2" "$3" "${@:4}"; }
# run <case> <command...>: in the case directory, 5 minutes at most, output kept in log.<case>.txt
run() { local d=$1; shift; (cd "$OUT/$d" && perl -e 'alarm 300; exec @ARGV' "$@") >"$OUT/log.$d.txt" 2>&1 || echo "FAILED $d: $*"; }

# npm: 6 writes lockfileVersion 1 (no workspaces), 7 writes 2, 11 writes 3
for v in 6 7 11; do
  for s in single mono; do
    [ "$v" = 6 ] && [ "$s" = mono ] && continue
    mk "npm$v-$s" "$s" npm
    run "npm$v-$s" npx -y "npm@$v" install --ignore-scripts --no-audit --no-fund
  done
done
mkdir -p "$OUT/npm11-shrinkwrap"
cp "$OUT/npm11-single/package.json" "$OUT/npm11-shrinkwrap/"
cp "$OUT/npm11-single/package-lock.json" "$OUT/npm11-shrinkwrap/npm-shrinkwrap.json"

# Yarn 1
for s in single mono; do
  mk "yarn1-$s" "$s" yarn1 --link
  run "yarn1-$s" npx -y yarn@1 install --ignore-scripts --non-interactive
done

# Yarn Berry 3 and 4 (an empty yarn.lock makes each case its own project, not part of whatever is above it)
for spec in 3:3.8.7 4:4.9.2; do
  v=${spec%%:*}; full=${spec#*:}
  for s in single mono; do
    mk "yarn$v-$s" "$s" workspace --link --pm="yarn@$full"
    touch "$OUT/yarn$v-$s/yarn.lock"
    run "yarn$v-$s" corepack yarn install --mode=skip-build
  done
done
mk yarn4-protocols single workspace --link --portal --pm=yarn@4.9.2
printf 'nodeLinker: pnp\n' >"$OUT/yarn4-protocols/.yarnrc.yml"
touch "$OUT/yarn4-protocols/yarn.lock"
run yarn4-protocols corepack yarn install --mode=skip-build
# a patched package: `yarn patch` extracts it, we edit, `yarn patch-commit` records the patch and a resolution
patchdir=$(cd "$OUT/yarn4-protocols" && corepack yarn patch ms@npm:2.1.2 2>&1 | sed -n 's/.*edit the following folder: //p')
echo '// patched' >>"$patchdir/index.js"
(cd "$OUT/yarn4-protocols" && corepack yarn patch-commit -s "$patchdir" >/dev/null 2>&1 && corepack yarn install --mode=skip-build >/dev/null 2>&1)

# pnpm 7 (lockfile 5.4), 8 (6.0), 9 and 10 (9.0). The workspace cases patch ms@2.1.2; 9 and 10 use a catalog.
for v in 7 8 9 10; do
  for s in single mono; do
    extra=""; [ "$v" -ge 9 ] && [ "$s" = mono ] && extra="--catalog"
    mk "pnpm$v-$s" "$s" workspace --link --no-workspaces $extra
    if [ "$s" = mono ]; then
      printf 'packages:\n  - packages/*\n' >"$OUT/pnpm$v-$s/pnpm-workspace.yaml"
      [ -n "$extra" ] && printf "catalog:\n  '@sindresorhus/is': 4.6.0\n" >>"$OUT/pnpm$v-$s/pnpm-workspace.yaml"
    fi
    run "pnpm$v-$s" npx -y "pnpm@$v" install --ignore-scripts
  done
  d="$OUT/pnpm$v-mono"
  rm -rf "$OUT/patch-$v"
  (cd "$d" && npx -y "pnpm@$v" patch ms@2.1.2 --edit-dir "$OUT/patch-$v" >/dev/null 2>&1)
  echo '// patched' >>"$OUT/patch-$v/index.js"
  (cd "$d" && npx -y "pnpm@$v" patch-commit "$OUT/patch-$v" >/dev/null 2>&1; CI= npx -y "pnpm@$v" install --no-frozen-lockfile --ignore-scripts >/dev/null 2>&1)
done

# Bun: bun.lock (text), and the older binary bun.lockb with what `bun bun.lockb` prints for it
for s in single mono; do
  mk "bun-$s" "$s" workspace --link
  run "bun-$s" bun install --ignore-scripts
done
mk bun-lockb single workspace --link
printf '[install]\nsaveTextLockfile = false\n' >"$OUT/bun-lockb/bunfig.toml"
run bun-lockb bun install --ignore-scripts
(cd "$OUT/bun-lockb" && bun bun.lockb >bun-lockb-output.txt)

echo "done: $OUT (copy the manifests and lockfiles of the cases you want over the committed ones)"
