#!/bin/bash
# An apps folder's packages (docs/apps.md): what the apps pin in their own package-lock.json, plus core's, so an app
# import and a core import share one copy. Core carries no package for an app. Run after each apps update, beside core,
# on the server, a Mac or the apps repo's CI:  infra/apps-deps.sh <apps folder> [npm ci flags]
set -euo pipefail
shopt -s nullglob
A=$1 && shift
rm -rf "$A/node_modules"
[ -f "$A/package-lock.json" ] || { ln -s core/node_modules "$A/node_modules" && exit 0; }
(cd "$A" && npm ci --no-audit --no-fund --loglevel=error "$@")
C=$(cd "$A/core/node_modules" && pwd -P)
for p in "$C"/[!@.]* "$C"/@*/* "$C"/.bin/*; do # with their commands (prettier, tsc)
  n=${p#"$C"/}
  [ -e "$A/node_modules/$n" ] || [ -L "$A/node_modules/$n" ] || { mkdir -p "$(dirname "$A/node_modules/$n")" && ln -s "$p" "$A/node_modules/$n"; }
done
