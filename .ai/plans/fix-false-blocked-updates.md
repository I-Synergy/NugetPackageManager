# Fix false "blocked" results in the outdated-package scan

## Context

On a CPM repository with `net10.0` / `net11.0` condition groups, the Updates tab holds back
updates that restore fine. Checked against the code and the restore output of I-Synergy.Framework;
all three reported causes are real, all in `src/NugetPackageManager.VSCode.Host/host-api.ts`:

1. `loadProjectDependencyGraphAsync` / `mergeDependencyGraphs` merge every assets target, so a
   net10 row is judged by net11 parents and ranges.
2. `collectGroupConstraintsAsync` takes parents from every project in the condition group, also
   projects that never reference the candidate.
3. `buildBlockedEntry` lists satisfied constraints too.

Two related findings:

- The core returns **one** `CpmResolutions` row per condition, carrying only the first matching
  TFM. The host cannot tell all frameworks a row applies to.
- The batch-update preflight (`checkProjectConflictsAsync`) uses the same merged graph and keys the
  selection by package id only. Without a fix there, an update the scan now offers would be
  rejected again when the user clicks Update. So it is in scope.

## Changes

### Core (C#): which frameworks a version line covers
- `CpmVersionResolution` and `Models/CpmResolutionModel`: add `Tfms` (all requested TFMs that
  resolved to this line; empty when the TFMs are unknown).
- `CpmPropsReader.ResolveVersions`: collect the TFMs per condition before the existing
  one-row-per-condition de-duplication. `Tfm` keeps its current meaning.
- `VSCode.Common/types.d.ts`: `Tfms?: string[]` on `CpmResolution`. The host falls back to `Tfm`.

### Host: per-target graph
- `loadProjectDependencyGraphAsync` returns one entry per assets target: framework (RID stripped,
  `.NETStandard,Version=v2.0` form normalised) plus `targetAlias`, that target's package versions
  and parent edges, direct package ids, dependencies of project references, `centralPackageVersions`.
  The flat `packageVersions` stays for the Cleanup caller.
- Rows remember, per project, which TFMs they cover (empty = all).
- Constraints are collected **per candidate row**, replacing the group merge. A target counts when:
  - it belongs to a project of the row, matches the row's TFMs, and references the package
    directly (or has no direct section); or
  - another scanned project gets the package through a project reference at the row's version; or
  - transitive pinning is on (props file or assets restore flag), the target contains the package,
    and its central version is the row's version.
- Each parent is read at the version that target resolved, with that target's dependency group.
- `buildBlockedEntry`: report only constraints that reject `latestAvailable`.

### Host: preflight
- Resolve each selected update to the frameworks of its `CpmCondition` (via the parsed project).
- Run both checks (closure and installed ranges) per set of frameworks with the same selection and
  resolved versions. Single-framework projects still make exactly one closure call.

## Tests (written first, must fail before the fix)
- `host-api.test.ts`, suite `dependency-aware updates`:
  - net10 EF Relational row is not blocked by a net11 Identity.EntityFrameworkCore.
  - net10 DependencyInjection row, multi-target project with RID and platform target keys, is not
    blocked by net11 Hosting.
  - unconditional Pkcs row is not blocked by Cryptography.Xml from a project that does not
    reference Pkcs; a satisfied `nuget.packaging` range never blocks.
  - blocked reason omits satisfied ranges.
  - still blocked: same-framework conflict, transitive pinning on, consumer via project reference.
  - preflight: no net11 conflict for a net10 update; both condition rows selected together.
- MSTest in `Core.Workspace.Tests`: `Tfms` lists every framework a condition matches, and the
  frameworks that fall back to the unconditional line.

## Execution
Per `AGENTS.md`: progress file `.ai/progress/fix-false-blocked-updates.md`, source edits delegated
to a `developer` subagent, review here, CHANGELOG entry, session-context handoff, one `fix:` commit
on this branch (no `Co-Authored-By`, per `CLAUDE.md`). No push, no PR.

## Verification
- New tests red before the fix, green after.
- `npm run quality` (bundles, lint, typecheck, C# build and tests, TS tests, audit).
- Read-only replay against `D:\Projects\I-Synergy\I-Synergy.Framework` assets for the three
  reported packages, with a script in the scratchpad. Nothing is written there.

## Known limits (not changed)
- No `project.assets.json` still means no constraint check.
- Cleanup's version lookup still reads the merged version map.
