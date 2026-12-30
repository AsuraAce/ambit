# Contributing To Ambit

Thanks for helping improve Ambit. The project is in public beta and is currently maintainer-led.

Bug reports, security reports, reproducible issue details, documentation corrections, and feature requests are welcome. Code contributions and pull requests are not being accepted at this stage, and unsolicited pull requests may be closed without review.

If Ambit begins accepting outside code contributions in the future, contributor terms may be required before a change is reviewed or merged.

## Development Setup

Prerequisites:

- Node.js 24 or newer
- pnpm 11.5.3
- Rust 1.96.0, pinned by `rust-toolchain.toml`
- Tauri v2 system prerequisites for Windows desktop development

Install and run:

```bash
pnpm install
pnpm run app:dev
```

To record clean feature videos, start the app in capture mode from PowerShell. It hides the React Query control and the title-bar `DEV` badge and keeps the developer features:

```powershell
$env:VITE_CAPTURE_MODE='true'
pnpm run app:dev
```

Clear the flag before you return to normal development:

```powershell
$env:VITE_CAPTURE_MODE=$null
```

## Branches And Commits

- Use a focused feature or fix branch.
- Use Conventional Commits, such as `fix: repair metadata import` or `feat: add collection action`.
- Keep changes scoped to one concern.

## Checks

For local development or maintainer changes, run the narrowest relevant checks for your change:

```bash
pnpm run typecheck
pnpm run test:run
pnpm run test:rust
pnpm run build
```

For release-facing changes, run:

```bash
pnpm run verify:release
```

If you change Rust command signatures or Rust-backed types, regenerate bindings through the Rust/Specta flow and do not hand-edit `src/bindings.ts`.

## Product Direction

Ambit is local-first. Core library management, browsing, metadata parsing, and search should work without network access. Network behavior must be user-visible and limited to documented opt-in or update-check paths.

Preserve performance-sensitive flows such as virtualized browsing, large-library queries, and background metadata work.
