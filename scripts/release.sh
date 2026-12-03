#!/usr/bin/env bash
# Publish a release and point the floating major tag at it.
#
#   scripts/release.sh v1.10.1
#
# Run by a repository admin: the "Protect release tags" ruleset lets only
# admins create or move v* tags, so a workflow token (which anyone with write
# access could put to work from a branch) cannot move the tag customers use.
set -euo pipefail

TAG="${1:-}"
REPO="MobileBoostHQ/actions"

if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: $0 vMAJOR.MINOR.PATCH" >&2
  exit 1
fi
MAJOR="${TAG%%.*}"

git fetch --quiet origin main --tags
SHA="$(git rev-parse origin/main)"

if git rev-parse --quiet --verify "refs/tags/$TAG" >/dev/null; then
  echo "$TAG already exists" >&2
  exit 1
fi

CONCLUSION="$(gh run list -R "$REPO" --workflow CI --commit "$SHA" --event push \
  --json conclusion --jq '.[0].conclusion // ""')"
if [[ "$CONCLUSION" != "success" ]]; then
  echo "CI on main ($SHA) is '${CONCLUSION:-not run}', not success. Not releasing." >&2
  exit 1
fi

echo "Releasing $TAG at $SHA and moving $MAJOR to it."
gh release create "$TAG" -R "$REPO" --target "$SHA" --title "$TAG" --generate-notes
git fetch --quiet origin --tags
git push --force origin "$SHA:refs/tags/$MAJOR"

REMOTE="$(git ls-remote origin "refs/tags/$MAJOR" | cut -f1)"
if [[ "$REMOTE" != "$SHA" ]]; then
  echo "$MAJOR points at $REMOTE, expected $SHA" >&2
  exit 1
fi
echo "$TAG published, $MAJOR -> $SHA"
