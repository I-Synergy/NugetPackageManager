# npm advisory cleanup — DONE (2026-12-08)

All 16 advisories sat in development tooling; no `dependencies` entry was involved.

| Vulnerable package | Pulled in by (direct devDependency) | Fix |
|---|---|---|
| `cross-spawn` 7.0.6 | `eslint`, `@vscode/test-cli` (c8) | lockfile update to 7.1.2 |
| `minimatch` 10.x | `typescript-eslint`, `eslint-plugin-sonarjs` | upgrade to ^8.73.0 / ^4.2.3 |
| `minimatch` 9.x, 10.x | `@vscode/vsce`, `@vscode/test-cli` | override to ^11.0.9 (no patched release of either) |
| `glob` 13.0.6 | `@vscode/test-cli` | override 14.0.6 |
| `serialize-javascript` 7.0.3 | `@vscode/test-cli` (mocha) | override 7.1.3 |

- `minimatch@3` (ESLint 9) is outside the advisory ranges and is left alone: the overrides are
  scoped to `^9` and `^10`.
- Drop the `minimatch`, `glob` and `serialize-javascript` overrides once `@vscode/vsce` and
  `@vscode/test-cli` ship patched ranges.
- Verified: quality gate 8/8, `test:coverage` runs, `vsce ls` lists the same files as with
  `minimatch` 10.
