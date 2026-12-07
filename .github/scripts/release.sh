#!/usr/bin/env bash
# Releases the version in package.json, from CI after the tests passed (ci.yml, job `release`), or by hand.
#
# Nothing to do when the tag v<version> already exists at another commit: most pushes do not raise the version.
# Otherwise it checks the version is plain X.Y.Z, CHANGELOG.md's top entry is `## X.Y.Z (YYYY-MM-DD)`, the version is
# above every vX.Y.Z tag and the README's pinned example ("Use it") names it; then it pushes the tag vX.Y.Z and moves
# vX to the commit (one atomic push), and creates the GitHub Release with the CHANGELOG entry and the commit's SHA.
# A re-run is safe: a tag already at this commit and an existing release are left as they are.
#
# Usage: release.sh [--dry-run]   (from the repository's root; --dry-run checks everything and pushes nothing)
# Environment: RELEASE_SHA (default HEAD), RELEASE_REMOTE (default origin); for the release, GH_TOKEN,
# GITHUB_REPOSITORY and GITHUB_API_URL (the runner sets the last two). Needs git, jq and curl.
set -euo pipefail

dry_run=false
case "${1-}" in
  "") ;;
  --dry-run) dry_run=true ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

fail() { echo "release: $*" >&2; exit 1; }
say() { echo "release: $*"; }

remote=${RELEASE_REMOTE:-origin}
sha=$(git rev-parse --verify "${RELEASE_SHA:-HEAD}^{commit}")
version=$(jq -r .version package.json)
tag="v$version"

# The remote's v* tags as "name sha" lines; an annotated tag's peeled line (^{}) gives its commit.
remote_tags=$(git ls-remote --tags "$remote" 'refs/tags/v*' | awk '
  { name = $2; sub("^refs/tags/", "", name) }
  name ~ /\^\{\}$/ { sub(/\^\{\}$/, "", name); peeled[name] = $1; next }
  { plain[name] = $1 }
  END { for (n in plain) print n, (n in peeled ? peeled[n] : plain[n]) }')
tag_sha() { awk -v n="$1" '$1 == n { print $2 }' <<<"$remote_tags"; }

existing=$(tag_sha "$tag")
if [[ -n $existing && $existing != "$sha" ]]; then
  say "$tag is already tagged at $existing: nothing to release (raise package.json's version to release this commit)."
  exit 0
fi

[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] \
  || fail "package.json's version '$version' is not a plain X.Y.Z."
major=${BASH_REMATCH[1]}

heading=$(grep -m1 '^## ' CHANGELOG.md || true)
entry_re="^## ${version//./\\.} \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$"
[[ $heading =~ $entry_re ]] \
  || fail "CHANGELOG.md's top entry is '$heading'; expected '## $version (YYYY-MM-DD)'."

while read -r name _; do
  [[ $name =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $name != "$tag" ]] || continue
  highest=$(printf '%s\n%s\n' "${name#v}" "$version" | sort -V | tail -n1)
  [[ $highest == "$version" ]] || fail "$version is not above the existing tag $name: a release never goes backwards."
done <<<"$remote_tags"

awk '/^## /{ s = ($0 == "## Use it") } s' README.md | grep -qE "@.* # ${tag//./\\.}$" \
  || fail "the README's pinned example (\"Use it\") does not name $tag."

# The release notes: the CHANGELOG entry's body, then the commit.
body=$(awk '/^## /{ if (f) exit; f = 1; next } f' CHANGELOG.md | sed -e '/./,$!d')
notes=$(printf '%s\n\nCommit: %s' "$body" "$sha")

refspecs=()
if [[ -z $existing ]]; then
  refspecs+=("$sha:refs/tags/$tag")
else
  say "$tag is already at $sha."
fi
if [[ $(tag_sha "v$major") != "$sha" ]]; then
  refspecs+=("+$sha:refs/tags/v$major")
else
  say "v$major is already at $sha."
fi

if $dry_run; then
  ((${#refspecs[@]} == 0)) || say "would push to $remote: ${refspecs[*]}"
  say "would create the release $tag (unless it exists), with the notes:"
  echo "$notes"
  exit 0
fi

: "${GH_TOKEN:?GH_TOKEN is needed to create the release}" "${GITHUB_REPOSITORY:?}"

# Atomic: both tags move or neither. Without a "+", the version tag is never overwritten (a tag created meanwhile at
# another commit makes the push fail).
if ((${#refspecs[@]} > 0)); then
  git push --atomic "$remote" "${refspecs[@]}" || fail "pushing ${refspecs[*]} to $remote failed."
  say "pushed ${refspecs[*]}"
fi

api="${GITHUB_API_URL:-https://api.github.com}/repos/$GITHUB_REPOSITORY/releases"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The token goes in a header file, not on curl's command line (visible to other processes).
(umask 077 && printf 'Authorization: Bearer %s\n' "$GH_TOKEN" >"$work/auth")
call() { curl --silent --show-error -o "$work/out" -w '%{http_code}' -H @"$work/auth" \
  -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' "$@"; }

status=$(call "$api/tags/$tag")
case $status in
  200) say "the release $tag already exists."; exit 0 ;;
  404) ;;
  *) fail "reading the release $tag: HTTP $status $(cat "$work/out")" ;;
esac
jq -cn --arg tag "$tag" --arg notes "$notes" '{tag_name: $tag, name: $tag, body: $notes}' >"$work/in"
status=$(call -X POST --data-binary @"$work/in" "$api")
[[ $status == 201 ]] || fail "creating the release $tag: HTTP $status $(cat "$work/out")"
say "created the release $tag: $(jq -r .html_url "$work/out")"
