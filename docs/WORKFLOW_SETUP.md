# GitHub Workflow Setup

This document explains Ambit's pull request, dependency, release, and updater workflows. Executable commands and gates in `package.json` and `.github/workflows/` are authoritative; hosted GitHub settings require separate verification.

## Toolchain Policy

- Node.js: `24`, declared in `.node-version` and used by every workflow.
- pnpm: `11.5.3`, pinned by the `packageManager` field in `package.json`.
- Rust build toolchain: `1.96.0`, pinned in `rust-toolchain.toml` and used for audits and releases.
- Rust minimum supported version: `1.90.0`, declared in `src-tauri/Cargo.toml` and exercised by the Windows PR job.
- GitHub Actions: every external action is pinned to a full commit SHA. The release tag remains in a comment for Dependabot and human review.

Rust `1.77.2` is no longer a valid minimum. The current lockfile contains Edition 2024 crates and dependencies that require Rust `1.88.0` or newer; the minimum is now `1.90.0`.

## Pull Request Checks

Protect `main` with these required status checks:

- `pr-title`
- `frontend-checks`
- `rust-tests`
- `dependency-audits`

`pr-title` validates the Conventional Commit PR title on new commits and title or body edits without rerunning the heavyweight jobs.

`frontend-checks` validates version consistency, release automation scripts, lint, TypeScript, Vitest coverage, and the production bundle guard.

`rust-tests` runs on Windows with Rust `1.90.0`, restores the Rust cache, verifies generated bindings, runs Rust tests, and performs the Tauri no-bundle build.
Its Rust lint step (`pnpm run lint:rust`: `cargo fmt --check`, then Clippy) runs on the toolchain pinned in `rust-toolchain.toml` instead, the same one `verify:release` uses in the release workflow.

`dependency-audits` is always present as a stable check:

- npm manifest or lockfile changes run `pnpm audit --prod` without installing frontend dependencies.
- Cargo manifest, lockfile, or Rust audit-wrapper changes run `cargo audit`.
- Dependabot or workflow changes run both audits.
- Scheduled and manually dispatched runs execute both audits.
- Unrelated PRs report that audits were skipped and pass the check.

Do not require an always-green dependency-review placeholder. The public repository currently uses the direct npm and Rust audits above; adopting `actions/dependency-review-action` should be an intentional workflow change with its real check required only after it is enabled and validated.

## Repository Rules

Branch protection and repository rulesets are hosted GitHub state and cannot be proven from this file. Verify the live `AsuraAce/ambit` settings before treating the required checks as enforced policy.

The repository merge settings should allow squash merges only and automatically delete merged branches.

When branch protection is available, configure `main` for a strict solo-maintainer workflow:

- Require a pull request before merging, with zero required approvals.
- Require branches to be up to date before merging.
- Require the four status checks listed above.
- Require conversation resolution and linear history.
- Apply the rules to administrators and disable bypass.
- Block force pushes and branch deletion.

PR titles must follow Conventional Commits, for example `feat: add viewer zoom`, `fix(ui): align toolbar`, or `feat(api)!: remove legacy mode`.

## Actions Policy And Billing

Keep default `GITHUB_TOKEN` permissions read-only except for the narrowly scoped release job permissions already declared in workflow YAML.

Under **Settings > Actions > General**, use the selected-actions policy, require full-length commit SHAs, and allow these action repositories:

- `actions/checkout`
- `actions/setup-node`
- `actions/upload-artifact`
- `actions/create-github-app-token`
- `pnpm/action-setup`
- `dtolnay/rust-toolchain`
- `swatinem/rust-cache`
- `googleapis/release-please-action`
- `tauri-apps/tauri-action`

Ambit uses Windows runners. If a workflow is rejected before any job starts, check GitHub Actions availability, account billing or metered-usage policy, and repository Actions settings before editing the workflow YAML.

## Release Please GitHub App

Release Please must use a short-lived GitHub App installation token. There is no PAT or `GITHUB_TOKEN` fallback.

1. Create a GitHub App named for Ambit release automation.
2. Disable webhooks unless they are needed for another purpose.
3. Grant repository permissions:
   - Contents: read and write
   - Pull requests: read and write
   - Issues: read and write
4. Install the App only on `AsuraAce/ambit`.
5. Add the App client ID as the repository variable `RELEASE_APP_CLIENT_ID`.
6. Generate a private key and add its full PEM value as the repository secret `RELEASE_APP_PRIVATE_KEY`.
7. Delete the old `RELEASE_PLEASE_TOKEN` secret after the App-backed workflow succeeds.

The workflow further restricts each generated token to Contents, Pull Requests, and Issues write access. App-created release PRs and tags can trigger downstream workflows.

Release Please remains the source of truth for version bumps, `CHANGELOG.md`, release PRs, tags, and GitHub Releases.
Its `Cargo.lock` extra-file filter intentionally uses `name.value` because the pinned Generic TOML updater exposes parsed scalar values through tagged value objects.

## Updater Secrets

- Create a GitHub Environment named `updater-signing` without required reviewers.
- Store `TAURI_SIGNING_PRIVATE_KEY` only as an `updater-signing` environment secret. Use the complete CI key string generated by Tauri.
- Store `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` only as an `updater-signing` environment secret when the signing key has a non-empty passphrase.
- Delete repository-level `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` after the environment-backed workflows are merged and the environment secrets are installed.

The matching public key is embedded in `src-tauri/tauri.conf.json`. Keep the private key outside the repository and outside synced public folders.

Do not create release tags while updater signing secrets still exist at repository scope. Environment-scoped signing secrets prevent historical workflow revisions from reading the key when an old commit is tagged.

Use **Actions > updater-signing-preflight > Run workflow** before publishing. The successful log must end with `Updater signing preflight passed.`

## Release Flow

1. Work on a feature branch and open a PR into `main`.
2. Wait for all four required checks.
3. Squash merge so the PR's Conventional Commit title becomes the commit on `main`.
4. Confirm `release-please` opens or refreshes its release PR and that the PR receives the required checks automatically.
5. Review the generated version and changelog. On the release PR's branch, add a `### Highlights` section in plain words above the generated list in `CHANGELOG.md`, with one `* ` line for each change users will notice. Until it is there, `frontend-checks` fails on the release PR. Add it last: another merge that appears in the changelog (such as `feat`, `fix` or `perf`) makes Release Please rebuild the branch without it.
6. Merge the release PR only when a release should be published.
7. Confirm the generated `vX.Y.Z` tag starts `release.yml`.

The release workflow currently publishes Windows NSIS and MSI artifacts, updater signatures, and `latest.json`. It copies the matching version section from `CHANGELOG.md` into the updater metadata so installed apps can show the same release notes. When `CURRENT_PARSER_VERSION` increases from the previous stable release, the extraction step prepends a metadata-refresh notice to the published GitHub and updater notes without modifying `CHANGELOG.md`. Release tags must use the exact `vX.Y.Z` format, match `package.json`, both Tauri configuration files, `src-tauri/Cargo.toml`, the local `app` package in `src-tauri/Cargo.lock`, and `.github/.release-please-manifest.json`, and point to a commit reachable from `main`.
After publishing, `release.yml` runs `pnpm run verify:published-updater <tag>` without GitHub authentication. The check downloads every unique Windows artifact referenced by `latest.json` using Tauri's updater headers, matches its size and SHA-256 digest to GitHub's public asset metadata, validates the installer format, and verifies its Minisign signature against the public key embedded in `tauri.conf.json`. A failure blocks the release workflow even if artifact upload succeeded.


Release Please remains the normal and preferred tag creator. Do not create manual release tags except for recovery work after confirming the tag target is already on `main` and all version files match.
For updater incident triage, run the same command locally with the affected tag, for example `pnpm run verify:published-updater v0.12.0`. A passing result proves the public feed and signed artifacts are currently valid; it does not rule out a transient client network, proxy, or security-software failure.


## Experimental Unix Builds

Use **Actions > experimental-unix-builds > Run workflow** when Linux or macOS community testers need fresh artifacts. This workflow is manual only and uploads short-lived workflow artifacts for packaging validation.

- It does not publish GitHub Releases, release assets, updater signatures, or `latest.json`.
- It disables updater artifact generation and does not require `TAURI_SIGNING_PRIVATE_KEY`.
- Linux currently builds AppImage and Debian packages on `ubuntu-22.04`.
- macOS currently builds an unsigned, non-notarized DMG on `macos-latest`.

Keep tester instructions in `docs/experimental-unix-builds.md`. Do not treat successful experimental packaging as official platform support until install, launch, data path, keyring, file-open, thumbnail, and updater behavior have explicit platform evidence.

## Startup-Failure Recovery

If a workflow reports `startup_failure` with zero jobs:

1. Authenticate GitHub CLI with `gh auth login -h github.com` and confirm `gh auth status`.
2. Inspect the run annotation with `gh run view <run-id>` before editing YAML.
3. Check Actions billing and metered usage for a quota or payment block.
4. Check the repository Actions policy and selected-action allowlist.
5. Validate workflow YAML locally with `actionlint`.
6. Rerun the failed jobs only after the GitHub-side rejection is resolved.

Historical runs `27337343607` (`pr-ci`) and `27337343030` (`dependency-security`) both failed before creating jobs. That evidence points to GitHub policy, billing, or repository state rather than a failing test command.

## Local Git Hygiene

- Set repository-local `fetch.prune=true`, `fetch.pruneTags=true`, and `pull.ff=only`.
- Review gone-tracking branches individually before deletion; a missing upstream does not prove that unique local commits are disposable.
- Review all linked worktrees before deleting a local branch.

If a Release Please PR becomes stale, reuse it only if the automation can refresh it cleanly; otherwise close the obsolete PR and dispatch a fresh release run. Do not merge or publish a release merely to test automation.

## Updater Risks

- Losing the private updater key prevents existing installed builds from accepting future updates without a migration strategy.
- A public/private key mismatch causes downloaded updates to be rejected.
- Installed clients require unauthenticated access to `latest.json`, the referenced installer, and its signature. Draft, private, missing, or mismatched release assets break updater discovery or installation even when authenticated maintainer downloads succeed.
