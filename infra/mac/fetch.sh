#!/bin/bash
# dojo's code from GitHub as plain downloads: no git, so a Mac needs no developer tools for it.
#   infra/mac/fetch.sh <dir> [ref]       one commit (a branch's newest by default: main) into a fresh <dir>, and its id in .commit
#   infra/mac/fetch.sh --head [ref]      the commit a branch is at
#   infra/mac/fetch.sh --extends <old> <new>   succeeds when <new>'s history holds <old>; 1 when not, 2 when GitHub did not say
set -euo pipefail
R=${DOJO_REPO:-github.com/adamkalamchi/dojo} && R=${R#github.com/} # a fork names its own
api() { curl -fsSL -m 300 -H "Accept: application/vnd.github${2:-+json}" "${DOJO_GITHUB_API:-https://api.github.com}/repos/$R/$1"; }
case $1 in
  --head) api "commits/${2:-main}" .sha ;;
  --extends)
    S=$(api "compare/$2...$3") || exit 2
    [[ $(jq -r .status <<< "$S") =~ ^(ahead|identical)$ ]] ;;
  *)
    SHA=$(api "commits/${2:-main}" .sha)
    rm -rf "$1" && mkdir -p "$1"
    api "tarball/$SHA" | tar -xz -C "$1" --strip-components=1
    echo "$SHA" > "$1/.commit" ;;
esac
