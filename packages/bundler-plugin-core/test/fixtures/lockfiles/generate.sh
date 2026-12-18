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
# @fixture/lib (read from packages/app); -shrinkwrap is `npm shrinkwrap`; yarn4-same-spec is -mono with the same relative file: spec in both
# packages; yarn4-protocols adds Berry's portal:, exec:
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

# Two workspaces that declare the same relative `file:` spec (different tarballs next to each package.json)
mk yarn4-same-spec mono workspace --link --pm=yarn@4.9.2 --same-spec
touch "$OUT/yarn4-same-spec/yarn.lock"
run yarn4-same-spec corepack yarn install --mode=skip-build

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

# Credential corpus (cred-*): the -mono project plus a tarball URL carrying `deploy:<fake token>@` userinfo and a
# package from a token-authenticated private registry, both served by cred-server.mjs on 127.0.0.1:47123. The
# lockfiles keep the token on purpose: credential-corpus.test.ts proves it never reaches the dependency list.
CRED=FAKE-TOKEN-0123456789
mkdir -p "$OUT/cred-srv/p"
for n in priv tb; do
  rm -rf "$OUT/cred-srv/p"; mkdir -p "$OUT/cred-srv/p/package"
  printf '{"name":"%s","version":"1.0.0"}\n' "$([ $n = priv ] && echo @private/priv || echo tb)" >"$OUT/cred-srv/p/package/package.json"
  tar --format ustar -czf "$OUT/cred-srv/$n-1.0.0.tgz" -C "$OUT/cred-srv/p" package
done
node "$HERE/cred-server.mjs" "$OUT/cred-srv" & CRED_PID=$!
sleep 1
cmk() { node "$HERE/project.mjs" "$OUT/$1" mono "$2" --cred "${@:3}"; }
cnpmrc() { printf '@private:registry=http://127.0.0.1:47123/\n//127.0.0.1:47123/:_authToken=%s\n' "$CRED" >"$OUT/$1/.npmrc"; }
cmk cred-npm11 npm; cnpmrc cred-npm11
run cred-npm11 npx -y npm@11 install --ignore-scripts --no-audit --no-fund
for v in 8 9 10; do
  cmk "cred-pnpm$v" workspace --link --no-workspaces
  printf 'packages:\n  - packages/*\n' >"$OUT/cred-pnpm$v/pnpm-workspace.yaml"; cnpmrc "cred-pnpm$v"
  run "cred-pnpm$v" npx -y "pnpm@$v" install --ignore-scripts
done
cmk cred-yarn1 yarn1 --link; cnpmrc cred-yarn1
run cred-yarn1 npx -y yarn@1 install --ignore-scripts --non-interactive
cmk cred-yarn4 workspace --link --pm=yarn@4.9.2
printf 'nodeLinker: node-modules\nunsafeHttpWhitelist: ["127.0.0.1"]\nnpmScopes:\n  private:\n    npmRegistryServer: "http://127.0.0.1:47123"\n    npmAuthToken: %s\n' "$CRED" >"$OUT/cred-yarn4/.yarnrc.yml"
touch "$OUT/cred-yarn4/yarn.lock"
run cred-yarn4 corepack yarn install --mode=skip-build
cmk cred-bun workspace --link
printf '[install.scopes]\n"@private" = { token = "%s", url = "http://127.0.0.1:47123/" }\n' "$CRED" >"$OUT/cred-bun/bunfig.toml"
run cred-bun bun install --ignore-scripts
cmk cred-bunlockb workspace --link
printf '[install]\nsaveTextLockfile = false\n[install.scopes]\n"@private" = { token = "%s", url = "http://127.0.0.1:47123/" }\n' "$CRED" >"$OUT/cred-bunlockb/bunfig.toml"
run cred-bunlockb bun install --ignore-scripts
(cd "$OUT/cred-bunlockb" && bun bun.lockb >bun-lockb-output.txt)
kill "$CRED_PID" 2>/dev/null

# cred-git-* / plain-git-* / cred-tarballs-* (one `app` package each, no script): the lockfile of a project whose only
# dependencies are `gdep: git+http://oauth2:SECRETX@127.0.0.1:47125/grepo.git#<sha>` (a git remote behind HTTP auth),
# `gdep: git://127.0.0.1:9419/grepo.git#<sha>`, or `tb|tq|tu|tp: http://[deploy:FAKE-B-123@|FAKE-U-123@]127.0.0.1:47124/
# t?-1.0.0.tgz[?token=FAKE-Q-123]` (tarballs behind a static server), installed with npm 6/11, pnpm 7/8/9, Yarn 1 and
# Bun against throwaway local servers. Yarn 4 cannot clone from the credentialed remote, so it has no cred-git case.

# The credential fixtures are static text the parser never fetches, and an `http://` dependency in a committed
# package.json is a CodeQL "unencrypted download" alert. After generating, rewrite the throwaway server's address
# in every cred-* / cred-git-* / plain-git-* / cred-tarballs-* file (manifests, lockfiles, .npmrc, bunfig.toml,
# .yarnrc.yml) to a host that can never resolve, keeping the fake token and the paths:
#   http://[userinfo@]127.0.0.1:4712x  ->  https://[userinfo@]registry.invalid   (git+http likewise)
#   pnpm 5/6 keys  127.0.0.1+4712x     ->  registry.invalid
rewrite_fixture_hosts() {
  find "$1" -type f ! -path '*/node_modules/*' -print0 | xargs -0 perl -pi -e \
    's#(git\+)?http://([^/\s"\x27]*@)?127\.0\.0\.1:4712[345]#${1}https://${2}registry.invalid#g; s#127\.0\.0\.1\+4712[345]#registry.invalid#g; s#(https?)://127\.0\.0\.1:4712[345]#https://registry.invalid#g'
}
for d in "$OUT"/cred-* "$OUT"/plain-git-*; do [ -d "$d" ] && rewrite_fixture_hosts "$d"; done

echo "done: $OUT (copy the manifests and lockfiles of the cases you want over the committed ones)"
