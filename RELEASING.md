# Releasing

Customers use `@v1`, so nothing reaches them until `v1` moves.

1. Merge to `main` through a reviewed pull request and wait for CI on `main`.
2. A repository admin runs `scripts/release.sh vX.Y.Z`. It refuses to run unless
   CI passed on `main`, publishes the GitHub release at that commit and moves
   `v1` to it.

Only admins can create or move `v*` tags (ruleset "Protect release tags"), so
this is a local step rather than a workflow: a workflow token allowed to move
the tag could be used by anyone with write access.

When a new `mb-local` ships, update `PINNED_VERSION` and `PINNED_SHA256` in
`src/setup-local-tunnel/tunnel.ts` from that release's `SHA256SUMS`, the
`version` default in `setup-local-tunnel/action.yml`, and rebuild.
