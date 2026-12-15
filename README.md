# MobileBoost GitHub Actions

Run your [MobileBoost](https://mobileboost.io) mobile UI tests straight from CI.
This repo ships four composable actions:

- **`upload-build`** — upload an iOS/Android build (`.apk`, `.ipa`, `.zip` or `.tar.gz`) and get back a `build-id`.
- **`run-tests`** — trigger a test run against an uploaded build, optionally wait for it, and surface pass/fail.
- **`feature-test`**: have a MobileBoost tester try the feature a pull request changes, on a device, and report the verdict on the pull request.
- **`setup-local-tunnel`** — open a MobileBoost Local tunnel so the app under test can reach services inside your network, and close it again however the job ends.

They are intentionally separate so you can upload once and fan out into multiple
test runs, or run tests against a build you uploaded in an earlier job.

---

## Prerequisites

1. A MobileBoost account and an **API key** (`mb_live_…`). Store it as a repository
   **secret**, e.g. `MOBILEBOOST_API_KEY`.
2. Your **organisation ID**. Store it as a repository **variable**, e.g.
   `MOBILEBOOST_ORG_ID` (it isn't secret, but a variable keeps workflows tidy).

> Settings → Secrets and variables → Actions → _Secrets_ (for the key) /
> _Variables_ (for the org ID).

---

## Security

- **No GitHub permissions.** None of the actions use `GITHUB_TOKEN`. The job
  needs only what your other steps need, typically `permissions: contents: read`
  for `actions/checkout`.
- **What leaves the runner.** `upload-build` sends the file at `build-path`,
  your organisation ID, the `metadata` you pass and the CI context (repository,
  branch, commit SHA, event name, pull request number). `run-tests` sends the
  test selection and run options. Both talk only to `api-url`
  (`https://api.mobileboost.io` by default), over HTTPS, with the API key as a
  bearer token. `setup-local-tunnel` additionally downloads the `mb-local`
  binary from `get.mobileboost.io` and refuses to run it unless its SHA-256
  matches the checksum built into the action.
- **The API key** is masked in logs, sent only as an `Authorization` header and,
  for `setup-local-tunnel`, handed to `mb-local` through its environment, never
  on a command line. `mb-local` gets only the environment variables it uses, not
  the rest of your job's environment.
- **Pin by commit SHA** if your policy requires immutable dependencies:
  `uses: MobileBoostHQ/actions/run-tests@<full commit sha> # v1.10.1`.
  `@v1` follows every `v1.x.x` release. Dependabot can keep a SHA pin current.
- **Pull requests from forks.** On `pull_request`, GitHub does not give fork
  pull requests your secrets, so the API key is empty there. Build and test
  forks without secrets, and run the MobileBoost steps on trusted code, for
  example after merging to a protected branch. Do not switch to
  `pull_request_target` and check out the pull request head to get the key:
  that runs untrusted code with your secrets.
- **Self-hosted runners** (needed for `setup-local-tunnel`) should not run
  workflows from public forks, since that code would run inside your network.
- **Tunnels:** set `only-hosts` so the tunnel can reach only the hosts your
  tests need.

---

## Quick start

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: MobileBoostHQ/actions/upload-build@v1
        id: upload
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-path: app/build/outputs/apk/release/*.apk

      - uses: MobileBoostHQ/actions/run-tests@v1
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-id: ${{ steps.upload.outputs.build-id }}
          tags: smoke,critical
          async: false
```

By default `run-tests` triggers the run and returns immediately (`async: true`).
Set `async: false`, as above, to make the step wait for the run to finish and
**fail the job** if any test fails or is blocked — a result table is then
written to the job summary.

---

## `upload-build`

Uploads a build artifact and emits its `build-id` and dashboard link.

### Inputs

| Input             | Required | Default                      | Description                                                                                                      |
| ----------------- | -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `api-key`         | yes      | —                            | MobileBoost API key (`mb_live_…`). Use a secret.                                                                 |
| `organisation-id` | yes      | —                            | Your MobileBoost organisation ID.                                                                                |
| `build-path`      | yes      | —                            | Path to a `.apk`/`.ipa`/`.zip`/`.tar.gz` file, a directory (zipped automatically), or a glob (first match used). |
| `metadata`        | no       | —                            | Metadata as a JSON object string (the API parses it as JSON).                                                    |
| `api-url`         | no       | `https://api.mobileboost.io` | Override the API base URL.                                                                                       |

### Outputs

| Output     | Description                                               |
| ---------- | --------------------------------------------------------- |
| `build-id` | The `buildId` of the uploaded build. Pass to `run-tests`. |
| `app-link` | Dashboard URL for the uploaded build.                     |

### Notes

- **Accepted files:** `.apk` for Android; `.ipa` for physical iOS devices; `.zip`/`.tar.gz` of the simulator `.app` bundle for iOS simulators. `.tgz` is not accepted (the API takes `.tar.gz`).
- **Directories** are zipped (deflate level 6) before upload.
- **Globs** matching more than one file log a warning and use the first sorted match.
- Builds **above 500 MB** log a warning (the upload still proceeds).

---

## `run-tests`

Triggers a test run against an uploaded build and, with `async: false`, waits for it.

### Inputs

| Input                      | Required | Default                      | Description                                                                                                                       |
| -------------------------- | -------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `api-key`                  | yes      | —                            | MobileBoost API key. Use a secret.                                                                                                |
| `organisation-id`          | yes      | —                            | Your MobileBoost organisation ID.                                                                                                 |
| `build-id`                 | yes\*\*  | —                            | Build ID from `upload-build`.                                                                                                     |
| `bundle-id`                | yes\*\*  | -                            | Bundle id / package name of an app already installed on your reserved device. See [Without a build](#without-a-build).            |
| `platform`                 | no       | -                            | `ios` or `android`. Required with `bundle-id`; a `build-id` run takes it from the build.                                          |
| `mode`                     | no       | `gpt-driver`                 | `gpt-driver` for AI suites authored in the dashboard, `ai-sdet` for generated test code from your test repo. See [Modes](#modes). |
| `test-ids`                 | no\*     | —                            | Comma-separated test IDs.                                                                                                         |
| `tags`                     | no\*     | —                            | Comma-separated tags; tests matching **any** tag run.                                                                             |
| `tags-query`               | no\*     | —                            | Tag query expression for advanced filtering. Not supported with `mode: ai-sdet`.                                                  |
| `tests-repo`               | no       | org default                  | `ai-sdet` only. Git https URL of the repo holding the pytest files.                                                               |
| `use-physical-device`      | no       | org default                  | `ai-sdet` only. Run on physical devices instead of simulators/emulators.                                                          |
| `tunnel-name`              | no       | —                            | `ai-sdet` only. MobileBoost Local tunnel the app's traffic runs through. Take it from `setup-local-tunnel`.                       |
| `iterations`               | no       | —                            | `gpt-driver` only. Number of suite runs to create (see caveat below).                                                             |
| `launch-params`            | no       | —                            | `gpt-driver` only. JSON object of launch parameters.                                                                              |
| `device-provider-settings` | no       | —                            | `gpt-driver` only. JSON object of device provider settings.                                                                       |
| `test-inputs`              | no       | —                            | `gpt-driver` only. JSON object of test inputs.                                                                                    |
| `device-configs`           | no       | —                            | `gpt-driver` only. JSON **array** of device configurations.                                                                       |
| `metadata`                 | no       | —                            | `gpt-driver` only. JSON object attached to the run.                                                                               |
| `async`                    | no       | `true`                       | If `true` (the default), return immediately after triggering. Set `false` to poll until completion.                               |
| `timeout-minutes`          | no       | `180`                        | Max time to wait in sync mode.                                                                                                    |
| `fail-on-test-failure`     | no       | `true`                       | Fail the action when any test fails or is blocked.                                                                                |
| `api-url`                  | no       | `https://api.mobileboost.io` | Override the API base URL.                                                                                                        |

\* At least one of `test-ids`, `tags`, or `tags-query` is required.

\*\* Exactly one of `build-id` or `bundle-id` is required.

### Modes

**`gpt-driver` (default)** — the AI-driven suites you author in the dashboard.

**`ai-sdet`** — generated test code from your organisation's test repo, executed on
real devices, with an AI agent that self-heals broken selectors and flags
changes it judges product-impacting rather than papering over them.

Previously called `autotest`. That spelling still works, so existing workflows keep running unchanged.

Autotest runs post their results **straight back to the pull request** the build
came from. That works because `upload-build` stamps every CI upload with the
commit, branch and PR number, so the run can be traced back to the PR without
you wiring anything up. Requirements:

1. **`enableAutotestPrComments` is set to `true` on your organisation.** This is
   **off by default** — MobileBoost writes to your repository, so it stays off
   until you deliberately turn it on. Ask support to enable it.
2. The build was uploaded by `upload-build` running in GitHub Actions.
3. The [MobileBoost GitHub App](https://github.com/apps/mobileboost-test-agent)
   is installed on the repository.
4. The commit is on an open PR (or the run was triggered from a `pull_request`
   event).

Autotest runs work fine without any of this — you just get results in the job
summary and the dashboard instead of on the PR.

The comment is _sticky_ — one comment per PR, rewritten on each new build,
rather than a new comment per push. It leads with why each test failed in plain
language, folds the pytest traceback into a `<details>` block, and calls out any
test the agent auto-healed.

### Outputs

| Output          | Description                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `run-id`        | The ID of the triggered run.                                                                        |
| `passed`        | Number of passed tests (sync mode only).                                                            |
| `failed`        | Number of failed tests (sync mode only).                                                            |
| `blocked`       | Number of blocked tests (sync mode only).                                                           |
| `not-scheduled` | Number of matched tests the run left out because they are not automated yet. Set in async mode too. |

### Behavior

- **Async mode (`async: true`, the default):** triggers the run, sets `run-id`,
  and exits 0 immediately — useful when a later job inspects the run. Note that
  `timeout-minutes` and `fail-on-test-failure` only apply in sync mode, so in
  async mode the job does not wait for or gate on test results.
- **Sync mode (`async: false`):** polls until the run is `completed` (or
  `cancelled`), writes a result table to the job summary, sets the
  `passed`/`failed`/`blocked` outputs, and fails the job when
  `fail-on-test-failure` is `true` and anything failed or was blocked. A
  `cancelled` run always fails the job.
- **Tests that are not automated yet (Platform organisations):** when `tags`
  match a test that has no automation for the run's platform yet (never
  generated, still generating, or generation failed), the run goes ahead with
  the tests that are ready and leaves that one out. The action logs a warning
  annotation naming each test left out, sets the `not-scheduled` output, and
  adds a **Not scheduled** table to the job summary. These tests never fail
  the job and are not counted as passed, failed or blocked. A test named in
  `test-ids` is different: if it cannot run, the trigger fails, because you
  asked for that test specifically.
- **`iterations` caveat:** the API creates one suite run per iteration. This
  action **tracks only the first** run and warns if more were created. Leave
  `iterations` unset (the default) for a single tracked run.

### Examples

**Trigger only, don't wait (the default):**

```yaml
- uses: MobileBoostHQ/actions/run-tests@v1
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    build-id: ${{ steps.upload.outputs.build-id }}
    tags: smoke
```

**Autotest on a pull request, with results posted back to the PR:**

```yaml
- uses: MobileBoostHQ/actions/upload-build@v1
  id: upload
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    build-path: app/build/outputs/apk/debug/app-debug.apk

- uses: MobileBoostHQ/actions/run-tests@v1
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    build-id: ${{ steps.upload.outputs.build-id }}
    mode: ai-sdet
    tags: smoke
    async: false
```

No `permissions:` block and no `GITHUB_TOKEN` needed — the comment is posted by
the MobileBoost GitHub App, which also means it works on pull requests from
forks, where the workflow token is read-only.

**Wait for completion with a custom timeout (sync mode):**

```yaml
- uses: MobileBoostHQ/actions/run-tests@v1
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    build-id: ${{ steps.upload.outputs.build-id }}
    test-ids: t_abc123,t_def456
    async: false
    timeout-minutes: 30
```

**Wait, but don't fail the job on test failures (report only):**

```yaml
- uses: MobileBoostHQ/actions/run-tests@v1
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    build-id: ${{ steps.upload.outputs.build-id }}
    tags: regression
    async: false
    fail-on-test-failure: false
```

### Without a build

To test an app that is already installed on your organisation's reserved
device (for example the App Store or Play Store version), name it by
`bundle-id` instead of uploading a build, and say which `platform` it is on:

```yaml
- uses: MobileBoostHQ/actions/run-tests@v1
  with:
    api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
    organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
    bundle-id: com.example.app
    platform: ios
    mode: ai-sdet
    tags: smoke
    async: false
```

- The run is on a **physical device**, the only kind with your app installed,
  so `use-physical-device: false` is refused.
- It tests **whichever version is installed on the device**, not the code of
  the commit that triggered the workflow. It suits scheduled and manual runs
  better than pull request checks.
- Running without a build has to be **enabled for your organisation**; ask
  support. It is available to organisations on the MobileBoost Platform, in
  either mode.

**Matrix over platforms:** (the platform is inferred from each build)

```yaml
strategy:
  matrix:
    platform: [ios, android]
steps:
  - uses: MobileBoostHQ/actions/upload-build@v1
    id: upload
    with:
      api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
      organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
      build-path: build/${{ matrix.platform }}/*
  - uses: MobileBoostHQ/actions/run-tests@v1
    with:
      api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
      organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
      build-id: ${{ steps.upload.outputs.build-id }}
      tags: smoke
```

## `feature-test`

A MobileBoost tester explores the feature a pull request changes, on a phone
or an emulator, and reports what it checked, the bugs it found and a verdict:
`passed`, `failed`, `blocked` or `inconclusive`. The pull request's title and
body are the brief, so describe the change there the way you would for a
reviewer: what changed, where it is in the app, and what should happen.

A test takes 5 to 45 minutes and counts against your organisation's feature
test allowance, so start it on purpose rather than on every push: a label, or
a `/mobileboost test` comment. Text after the command is added to the test
plan: `/mobileboost test the empty list too`.

```yaml
name: Feature test
on:
  pull_request:
    types: [labeled]
  issue_comment:
    types: [created]

permissions:
  contents: read

jobs:
  # Builds the pull request's code. No secrets here: whatever runs during the
  # build (a dependency's install script, a Gradle plugin) finds nothing to take.
  build:
    if: >-
      (github.event_name == 'pull_request' && github.event.label.name == 'mobileboost-test') ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request &&
       startsWith(github.event.comment.body, '/mobileboost test'))
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    concurrency:
      group: feature-test-build-${{ github.event.pull_request.number || github.event.issue.number }}
    steps:
      # Only for someone who can push here, only for a PR from this repo, at
      # the commit asked for.
      - name: Check who asked and what to build
        id: pr
        env:
          GH_TOKEN: ${{ github.token }}
          REPO: ${{ github.repository }}
          NUMBER: ${{ github.event.pull_request.number || github.event.issue.number }}
          ACTOR: ${{ github.event.comment.user.login || github.event.sender.login }}
        run: |
          permission=$(gh api "repos/$REPO/collaborators/$ACTOR/permission" --jq .permission)
          case "$permission" in
            admin|maintain|write) ;;
            *) echo "::error::$ACTOR cannot push to $REPO."; exit 1 ;;
          esac
          read -r head_repo head_sha < <(gh api "repos/$REPO/pulls/$NUMBER" --jq '.head.repo.full_name + " " + .head.sha')
          if [ "$head_repo" != "$REPO" ]; then
            echo "::error::Pull requests from forks are not tested."; exit 1
          fi
          echo "sha=$head_sha" >> "$GITHUB_OUTPUT"

      - uses: actions/checkout@v4
        with:
          ref: ${{ steps.pr.outputs.sha }}
          persist-credentials: false

      # Your build steps that produce an .apk (or an iOS simulator .zip).
      # Don't save dependency caches here: see below.

      - uses: actions/upload-artifact@v4
        with:
          name: feature-test-build
          path: app/build/outputs/apk/release/*.apk
          retention-days: 1

  # Holds the secrets and never checks out or runs the pull request's code.
  feature-test:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    # One test at a time on a pull request: a second one waits for the first,
    # also while the first is already past its build.
    concurrency:
      group: feature-test-${{ github.event.pull_request.number || github.event.issue.number }}
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: feature-test-build
          path: build

      - uses: MobileBoostHQ/actions/upload-build@v1
        id: upload
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-path: build/*.apk

      - uses: MobileBoostHQ/actions/feature-test@v1
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          build-id: ${{ steps.upload.outputs.build-id }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

Comment events run the workflow file on the default branch, so the comment
trigger works once this workflow is merged there. A comment-started workflow
has your secrets and builds the pull request's code, so the two are kept
apart:

- **Two jobs.** `build` runs the pull request's code and has no secrets;
  `feature-test` has the API key and only takes the finished build as an
  artifact. Code that runs during a build, a dependency's install script
  included, shares a machine with every later step of its job: in one job it
  could reach the key those steps are given.
- **Only people who can push** start a test. GitHub's `author_association` is
  not enough: `MEMBER` and `COLLABORATOR` include read-only access.
- **No fork pull requests.** Their code would run with your secrets. Test a
  fork's change by pushing it to a branch of your repo.
- **The commit that was asked for.** The job checks out the head commit it
  checked, not `refs/pull/N/head`, which a later push moves.
- **No dependency caches.** A comment-started job saves caches in the default
  branch's scope, where later builds of `main` would restore them.
- **A pull request you have read.** Its title and body become the tester's
  brief. For one a bot wrote (a dependency update quotes other people's
  release notes), set `description` yourself.

`@v1` follows our releases. To review each update before it runs with your
key, pin the actions to a commit SHA instead.

If a build should not start your build-triggered schedules, give those
schedules a build metadata filter and set `metadata` on `upload-build`.

### Inputs

| Input                           | Required | Default                      | Description                                                                                                           |
| ------------------------------- | -------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `api-key`                       | yes      |                              | Full-access MobileBoost API key.                                                                                      |
| `build-id`                      | no       | newest build                 | The build to test, from `upload-build`.                                                                               |
| `bundle-id` / `platform`        | no       |                              | Test the app installed on your organisation's device instead of a build.                                              |
| `description`                   | no       | PR title and body            | What changed, where, and what should happen.                                                                          |
| `title`, `test-plan`, `context` | no       |                              | Name, steps to cover, and anything else the tester should know (data, flags, which account). No passwords: see below. |
| `minutes`                       | no       | `45`                         | How long the tester may test, 5 to 45.                                                                                |
| `use-physical-device`           | no       | a phone when you have one    | `false` for an emulator or simulator.                                                                                 |
| `network-conditions`            | no       |                              | JSON, e.g. `{"offline": true}`. Emulators and simulators only.                                                        |
| `tunnel-name`                   | no       |                              | A MobileBoost Local tunnel from `setup-local-tunnel`.                                                                 |
| `github-token`                  | no       |                              | Comment the result on the PR. Needs `pull-requests: write`.                                                           |
| `agent-links`                   | no       | `auto`                       | Link each check to the report as JSON, readable without a login. `auto`: private repositories only. See below.        |
| `api-url`                       | no       | `https://api.mobileboost.io` | Override the API base URL.                                                                                            |
| `fail-on`                       | no       | `failed,error,incomplete`    | Outcomes that fail the job. `blocked` and `inconclusive` only warn by default. `none` only reports.                   |
| `async`                         | no       | `false`                      | Start the test without waiting.                                                                                       |
| `timeout-minutes`               | no       | `90`                         | How long to wait; the test continues in MobileBoost after.                                                            |

### Outputs

`feature-test-id`, `report-url`, `status`, `verdict` and `outcome` (the
verdict, or `error`, `incomplete`, `cancelled` or `timeout`).

### The comment and its links

The comment (and the job summary) has the verdict, one table of the checks and
the questions the tester asked. Each check has a **Platform link** that opens
the report on that check, for people with a MobileBoost login.

With `agent-links` on, each check also has a **JSON link** for coding agents.
It opens **without a login** for 30 days: whoever can read the pull request
can read the report, including the description and test plan, the recording,
screenshots and the device log of the test. `auto` therefore adds these links
in private repositories only. Set `agent-links: true` to add them in a public
repository once you are fine with the report being public, or `false` to
leave them out everywhere.

### Questions

The tester may ask a question when the brief leaves something open. In CI
nobody answers: it tests what does not depend on the answer and lists the open
question in the report. To avoid that, describe the data and flags in the PR
body, and keep test accounts as environment variables in MobileBoost: name
the variable in `context`, and the tester types its value without seeing it.
Do not put passwords or keys in the PR body or in `context`: everyone who can
read the repo reads the PR, and the brief is part of the report. The API (`POST /feature-tests/{id}/answers`) and the
Platform MCP can answer while the test runs.

---

## Trigger strategies

Both actions are ordinary workflow steps, so they run under any trigger — only
the `on:` block changes. The job below is the same in every case:

```yaml
jobs:
  mobile-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: MobileBoostHQ/actions/upload-build@v1
        id: upload
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-path: app/build/outputs/apk/release/*.apk
      - uses: MobileBoostHQ/actions/run-tests@v1
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-id: ${{ steps.upload.outputs.build-id }}
          tags: smoke
```

Pair it with whichever trigger fits:

### On release or tag

```yaml
on:
  push:
    tags:
      - 'v*.*.*' # v1.0.0, v20.15.10, …
  release:
    types: [published]
```

Best for **production builds** — stable and versioned.

### Scheduled (nightly / weekly)

```yaml
on:
  schedule:
    - cron: '0 3 * * *' # daily at 03:00 UTC
    # - cron: '0 6 * * 1'  # weekly, Mondays at 06:00 UTC
```

Best for **tracking regressions** over time.

### Manual

```yaml
on:
  workflow_dispatch:
    inputs:
      tags:
        description: 'Tags to run'
        required: false
        default: 'smoke'
```

Then read the input in the run-tests step (`tags: ${{ inputs.tags }}`). Best for
**ad-hoc runs** you control from the Actions tab.

### On merged pull request

```yaml
on:
  pull_request:
    types: [closed]

jobs:
  mobile-tests:
    if: github.event.pull_request.merged == true # skip PRs closed without merging
    runs-on: ubuntu-latest
    steps:
      # …upload-build + run-tests as above…
```

Best for **validating a build before it lands** on the default branch.

---

## Enterprise / advanced

- **Proxy:** both actions honor `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` from
  the environment (via `@actions/http-client`). Set them as job/step `env`.
- **Custom CA (TLS-inspecting proxies, e.g. Netskope):** point
  `NODE_EXTRA_CA_CERTS` at your CA bundle. Node respects it natively.
  ```yaml
  - uses: MobileBoostHQ/actions/upload-build@v1
    env:
      NODE_EXTRA_CA_CERTS: /etc/ssl/certs/corp-ca.pem
    with: { ... }
  ```
- **Self-hosted runners:** use a recent runner version. The action runs on the
  runner's **bundled** Node 24 (not the machine's system Node), so keep the
  runner application up to date; no separate Node install is required.
- **`api-url`:** override the base URL for staging or a private deployment.

---

## Troubleshooting

| Symptom                                   | Likely cause                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Invalid API key (401)`                   | The `api-key` secret is missing/wrong, or not an `mb_live_…` key.                                    |
| `No file or directory matched build-path` | The glob/path didn't resolve on the runner. Check the working directory and that the build step ran. |
| `Unsupported build file`                  | Only `.apk`, `.ipa`, `.zip` and `.tar.gz` are accepted.                                              |
| Run `did not finish within the timeout`   | Increase `timeout-minutes`, or use `async: true`. The run keeps going on MobileBoost.                |
| Job fails with `N failed, M blocked`      | Tests failed/were blocked. Open the linked dashboard run to inspect recordings.                      |

Enable verbose logs by setting the repo secret/variable `ACTIONS_STEP_DEBUG` to
`true`.

---

## License

[MIT](./LICENSE)

---

## `setup-local-tunnel`

Opens a [MobileBoost Local](https://docs.mobileboost.io/test-agent/local-testing)
tunnel for the job, so the app under test can reach `staging.acme.internal`,
`10.0.5.12:8443`, or anything else that only exists inside your network. The
tunnel is closed again in a post step that runs even when the job fails or is
cancelled.

```yaml
jobs:
  e2e:
    # The tunnel has to run somewhere that can already reach your services, so
    # this belongs on a self-hosted runner inside your network. On a
    # GitHub-hosted runner the tunnel connects and then carries nothing.
    runs-on: [self-hosted, internal-network]
    steps:
      - uses: MobileBoostHQ/actions/setup-local-tunnel@v1
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          only-hosts: '*.acme.internal,10.0.0.0/8'

      - uses: MobileBoostHQ/actions/run-tests@v1
        with:
          api-key: ${{ secrets.MOBILEBOOST_API_KEY }}
          organisation-id: ${{ vars.MOBILEBOOST_ORG_ID }}
          build-id: ${{ steps.upload.outputs.build-id }}
          mode: ai-sdet
          tags: smoke
          tunnel-name: ${{ steps.tunnel.outputs.tunnel-name }}
```

Tunnels require `mode: ai-sdet`, which runs generated test
code on MobileBoost devices. The default `gpt-driver` path runs on a
third-party device cloud that a tunnel cannot reach, and passing `tunnel-name`
there fails the step rather than silently running without it.

Each job gets its own tunnel name, derived from the run id, attempt and job, so
parallel and matrix jobs cannot collide. Pass `tunnel-name` only when several
jobs must deliberately share one.

### Inputs

| Input            | Required | Description                                                                                                                                                    |
| ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-key`        | Yes      | MobileBoost API key. Read-only keys cannot open tunnels.                                                                                                       |
| `only-hosts`     | No       | Comma-separated hosts the tunnel may reach. Strongly recommended: anything not listed is refused on the runner rather than carried.                            |
| `exclude-hosts`  | No       | Hosts it may never reach. Wins over `only-hosts`.                                                                                                              |
| `tunnel-name`    | No       | Override the generated per-job name.                                                                                                                           |
| `version`        | No       | The `mb-local` release. Defaults to the one this action pins and verifies against built-in checksums. Others are checked against their published `SHA256SUMS`. |
| `wait-for-ready` | No       | How long to wait for the tunnel to become usable. Defaults to `60s`.                                                                                           |

### Outputs

| Output        | Description                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------- |
| `tunnel-name` | The name to pass as `tunnelName` when triggering a run. Also exported as `MOBILEBOOST_TUNNEL_NAME`. |

The step waits until the tunnel is actually usable before finishing, so tests
never start against one that is not up yet.
