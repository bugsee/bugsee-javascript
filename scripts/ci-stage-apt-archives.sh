#!/usr/bin/env bash
# Stage the apt .deb archives a Playwright install downloaded into a user-writable directory for actions/cache (#605), and
# say whether a FAILED install downloaded enough to be worth a partial cache entry (written to $GITHUB_OUTPUT as
# `worthwhile=true`). A partial entry is ~1 GB against a 10 GB repo cache that the turbo/pnpm caches share, so one is only
# worth writing when this run added at least MIN_NEW_DEBS .debs beyond the set that was restored into CACHE_DIR.
# It also says whether the COMPLETE entry may be published (`complete=true`): only when every archived .deb is in CACHE_DIR
# byte for byte. A staged file that differs (e.g. truncated by an earlier failed run, which `cp -n` never replaces) is overwritten
# in place and compared again; one that still differs keeps the entry from being published, as does an unreadable or empty
# ARCHIVES_DIR (nothing to publish).
# Every path/command is an env knob so the logic is testable without a real apt (ci-stage-apt-archives.test.ts).
set -euo pipefail

ARCHIVES_DIR=${ARCHIVES_DIR:-/var/cache/apt/archives}
CACHE_DIR=${CACHE_DIR:-$HOME/.cache/bugsee-apt-archives}
MIN_NEW_DEBS=${MIN_NEW_DEBS:-5}
SUDO=${SUDO-sudo}
# `apt-get autoclean` drops the archives apt no longer offers (superseded versions). The cache directory only ever grows by
# `cp -n`, so after a SUCCESSFUL autoclean the .debs it removed are pruned from CACHE_DIR too: otherwise every image bump
# would add its changed packages to an entry that keeps all the old versions it ever held.
AUTOCLEAN_CMD=${AUTOCLEAN_CMD-"$SUDO apt-get autoclean -qq"}

count_debs() { find "$CACHE_DIR" -maxdepth 1 -name '*.deb' | wc -l | tr -d ' '; }

mkdir -p "$CACHE_DIR"
if [ -n "$AUTOCLEAN_CMD" ] && $AUTOCLEAN_CMD; then
  # Only when the archives hold something: an install that died before the restored .debs were seeded must not empty the entry.
  if [ -n "$(find "$ARCHIVES_DIR" -maxdepth 1 -name '*.deb' | head -n 1)" ]; then
    for deb in "$CACHE_DIR"/*.deb; do
      [ -e "$deb" ] || continue
      [ -e "$ARCHIVES_DIR/$(basename "$deb")" ] || rm -f "$deb"
    done
  fi
fi
# "new" is counted against what is left of the restored set
before=$(count_debs)
# `|| true`: a cp that skips an existing file exits non-zero on newer coreutils; an empty glob is a no-op
# shellcheck disable=SC2086
$SUDO cp -n "$ARCHIVES_DIR"/*.deb "$CACHE_DIR/" 2>/dev/null || true
$SUDO chown -R "$(id -u):$(id -g)" "$CACHE_DIR"
# The complete cache entry is immutable and an exact hit skips staging, so it must only be published from a COMPLETE set: every
# archived .deb has to be in CACHE_DIR, byte for byte (the swallowed `|| true` above must not hide a failed or partial copy).
complete=true
seen=0
for deb in "$ARCHIVES_DIR"/*.deb; do
  [ -e "$deb" ] || continue
  seen=$((seen + 1))
  staged="$CACHE_DIR/$(basename "$deb")"
  if ! cmp -s "$deb" "$staged"; then
    # `cp -n` never replaces a file already there, so a truncated copy left by an earlier failed run would otherwise block the
    # complete entry for good: repair it (overwrite), then compare again
    $SUDO cp -f "$deb" "$staged" 2>/dev/null || true
    $SUDO chown "$(id -u):$(id -g)" "$staged" 2>/dev/null || true
    if ! cmp -s "$deb" "$staged"; then
      echo "not staged intact: $(basename "$deb")"
      complete=false
    fi
  fi
done
# Fail closed on a set it could not read: a missing/unreadable ARCHIVES_DIR leaves the glob literal, and an empty one has nothing
# to publish; either would save an empty complete entry that every later exact hit restores.
if [ "$seen" -eq 0 ]; then
  echo "no .deb files found in $ARCHIVES_DIR: not publishing the complete entry"
  complete=false
fi
# counted AFTER the repair pass: a bulk copy that failed midway may have had its remaining files staged by the repairs
after=$(count_debs)
added=$((after - before))
echo "staged ${after} .deb files, ${added} new ($(du -sh "$CACHE_DIR" | cut -f1))"
if [ "$complete" = true ]; then echo "complete=true" >> "${GITHUB_OUTPUT:-/dev/null}"; fi
if [ "$added" -ge "$MIN_NEW_DEBS" ]; then echo "worthwhile=true" >> "${GITHUB_OUTPUT:-/dev/null}"; fi
