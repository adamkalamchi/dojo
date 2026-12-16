#!/bin/bash
# dojo's code from GitHub as plain downloads: no git, so a Mac needs no developer tools for it.
#   infra/mac/fetch.sh <dir> [ref]       one commit (a branch's newest by default: main) into a fresh <dir>, and its id in .commit
#   infra/mac/fetch.sh --head [ref]      the commit a branch is at
#   infra/mac/fetch.sh --extends <old> <new>   succeeds when <new>'s history holds <old>
set -euo pipefail
api() { curl -fsSL -m 300 -H "Accept: application/vnd.github${2:-+json}" "${DOJO_GITHUB_API:-https://api.github.com}/repos/${DOJO_REPO:-adamkalamchi/dojo}/$1"; }
case $1 in
  --head) api "commits/${2:-main}" .sha ;;
  --extends) [[ $(api "compare/$2...$3" | jq -r .status) =~ ^(ahead|identical)$ ]] ;;
  *)
    SHA=$(api "commits/${2:-main}" .sha)
    rm -rf "$1" && mkdir -p "$1"
    api "tarball/$SHA" | tar -xz -C "$1" --strip-components=1
    echo "$SHA" > "$1/.commit" ;;
esac
