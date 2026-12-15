# CLI and Commands Specification

This document specifies the `tsdiff` command-line interface, subcommands, flags, and stream and exit contracts.

## 1. General CLI Conventions

- **Streams:** Primary outputs (reports, JSON, dumped snapshots) write to stdout. Warnings, notes, progress indicators, `--verbose` logs, and `--timing` breakdowns write to stderr.
- **Exit codes:** Exit code `0` on success; non-zero exit code with an error message on stderr on failure.
- **Default `--repo-root`:** Commands accepting `--repo-root` default to `.`.

## 2. Subcommands

### 2.1 `inspect`

Read-only diagnostic check of workspace discovery, effective configuration, extractor revision, and per-package declaration entry availability.

| Flag                | Default | Description                                |
| ------------------- | ------- | ------------------------------------------ |
| `--repo-root <dir>` | `.`     | Workspace root to inspect.                 |
| `--config <path>`   | auto    | Explicit configuration file path.          |
| `--include-private` | `false` | Include packages marked `"private": true`. |
| `--json`            | `false` | Emit inspection results as JSON.           |

**Behavior:**

- Does not extract snapshots or modify any files.
- Reports the resolved repository root, active configuration path (if any), extractor revision, and each discovered package's name, location, privacy flag, and resolved declaration entry status (found path, missing declared entry, or no root declarations).

### 2.2 `get-api`

Extracts public API snapshots for all publishable packages in a publish-ready workspace.

| Flag                      | Default           | Description                                                                                                          |
| ------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--repo-root <dir>`       | `.`               | Publish-ready workspace root.                                                                                        |
| `-o, --output <dir>`      | `dist/branch-api` | Destination directory for extracted `api.json` trees (replaced on each run).                                         |
| `--config <path>`         | auto              | Explicit configuration file path.                                                                                    |
| `--allow-failures`        | `false`           | Report per-package extraction failures on stderr and continue instead of failing (OR'd with config `allowFailures`). |
| `--max-any-ratio <float>` | `0.5`             | Maximum allowed fraction of extracted top-level exports degrading to bare `any` across the run before failing.       |
| `--deny-dropped-exports`  | `false`           | Fail extraction if any package has dropped exports reported by export coverage.                                      |
| `--timing`                | `false`           | Print per-phase timing breakdown to stderr.                                                                          |

**Behavior:**

- Discovers public workspace packages per [config-and-workspaces.md](config-and-workspaces.md).
- Fails if no public packages are discovered or if no discovered package has a built declaration entry on disk.
- Validates `--output` safety before clearing and recreating it.
- Extracts eligible packages in parallel on worker threads, skipping packages with no root declarations and failing packages whose declared types entry is missing or whose declarations fail parsing (subject to `--allow-failures`).
- Prints an extraction health summary on stderr and enforces `--max-any-ratio` and `--deny-dropped-exports` over the completed run.

### 2.3 `compare`

Compares two extracted `api.json` trees and prints the diff report.

| Flag                         | Default           | Description                                                                                     |
| ---------------------------- | ----------------- | ----------------------------------------------------------------------------------------------- |
| `--base-api-dir <dir>`       | `dist/base-api`   | Base snapshot directory.                                                                        |
| `--branch-api-dir <dir>`     | `dist/branch-api` | Branch snapshot directory.                                                                      |
| `--repo-root <dir>`          | `.`               | Workspace root probed for optional `tsdiff.json` (`display` settings).                          |
| `--config <path>`            | auto              | Explicit configuration file path.                                                               |
| `--package <substring>`      | none              | Filter report to packages whose name contains `<substring>`.                                    |
| `--interface <name>`         | none              | Filter report to declarations whose short name equals `<name>` (alias `--interface-filter`).    |
| `--ci`                       | `false`           | Format as GitHub-flavored Markdown with collapsible sections; emit empty stdout when unchanged. |
| `-v, --verbose`              | `false`           | Print diagnostic progress to stderr.                                                            |
| `--json`                     | `false`           | Output changed declarations as a JSON array (overrides `--ci`).                                 |
| `--timing`                   | `false`           | Print per-phase timing breakdown (`discover`, `diff`, `format`, `total`) to stderr.             |
| `--allow-extractor-mismatch` | `false`           | Downgrade mismatched extractor stamps across base and branch from an error to a stderr warning. |

**Error conditions:**

- Fails if `--base-api-dir` or `--branch-api-dir` does not exist.
- Fails if any discovered snapshot manifest is missing a string `name` or if duplicate package names exist within a snapshot tree.
- Fails on extractor stamp mismatch unless `--allow-extractor-mismatch` is set.

### 2.4 `dump-api`

Extracts and prints the raw `api.json` snapshot (without `meta`) for a single declaration entry file to stdout, emitting any graph or resolution warnings to stderr.

| Argument / Flag     | Default  | Description                                              |
| ------------------- | -------- | -------------------------------------------------------- |
| `<entry>`           | required | Path to a `.d.ts`/`.d.mts`/`.d.cts` entry file.          |
| `--repo-root <dir>` | optional | Workspace root context for resolving package boundaries. |

### 2.5 `env-report`

Collects environment and workspace diagnostics as JSON for debugging discrepancies between local and CI environments.

| Flag                  | Default | Description                                                 |
| --------------------- | ------- | ----------------------------------------------------------- |
| `--repo-root <dir>`   | `.`     | Workspace root to diagnose.                                 |
| `--config <path>`     | auto    | Explicit configuration file path.                           |
| `-o, --output <file>` | stdout  | Write JSON diagnostic report to `<file>` instead of stdout. |

**Collected fields:**

- Tooling and runtime metadata (OS/arch, and Node/npm/rustc versions when available).
- Git state (branch, HEAD commit, working tree status when inside a git repository).
- Per-package declaration entry resolution status, workspace dependency resolution details, and aggregate summary counts (with the active configuration summary printed to stderr).
