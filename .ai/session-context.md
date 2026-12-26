# TheNugetPackageManager — Session Context

**Last Updated:** 2026-11-11
**Project Version:** 2.2.0
**Branch:** main
**Written By:** Reasonix Code
**Next Session May Use:** Any

---

## Current: only a change for users publishes a version (2026-12-26)

Written by Claude Code. `ci.yml` builds only for files in its `paths` list, and replaces `quality-gate.yml`, which ran the
same checks a second time. `release.yml` publishes only when `tools/release-needed.mjs` finds a change in what users install.
Package updates arrive as pull requests on `orchestration/packages`. The projects under `Fixtures` keep their old packages on
purpose, and no update may touch them.

---

## Completed: SonarCloud S8949 in `NdjsonServer` (2026-12-08)

The one new-code issue on `main` is fixed: the failure log writes with an explicit
`CancellationToken.None`. `npm run quality` passes 8/8. Branch `claude/sonar-s8949-ndjson-log`;
SonarCloud closes the issue only after the change is on `main` and analyzed.

---

## Completed: False "blocked" updates in the outdated scan (2026-12-08)

Plan `.ai/plans/fix-false-blocked-updates.md`; record `.ai/completed/fix-false-blocked-updates.md`.
Branch `claude/fix-false-blocked-updates-afce24` (PR #65). Written by Claude Code.

- **Rule**: assets targets are never merged. A row is constrained by its own projects' targets for
  its frameworks, plus projects that get the package through a project reference or central
  transitive pinning at the row's version (`utilities/assets-graph.ts`).
- **Core**: CPM version lines now carry `Tfms` (every framework the line covers); `Tfm` is still
  only the first.
- **Preflight**: the batch check runs per framework with the same rules.
- **Known limits**: a sibling project's purely transitive use is ignored without pinning;
  restore with rollback remains the safety net.

---

## Completed: npm advisory cleanup (2026-12-08)

`npm run quality` failed at **Dependency audit** (16 advisories, 1 critical). Record:
`.ai/completed/npm-audit-advisories.md`. Gate passes 8/8.

---

## Completed: CPM benchmark re-run on .NET 10 (2026-11-11)

Request: re-run the TypeScript-vs-.NET CPM benchmark now that the sidecar targets net10.0.
Record with full tables: `.ai/completed/memory-cpm-ts-vs-cs-net10.md` (prior .NET 8 record:
`memory-cpm-ts-vs-cs.md`).

- **Runtime nuance**: `RollForward=LatestMajor` makes the net10.0 sidecar use the newest installed
  major — on this machine **11.0.0**, not 10.x. Both were measured (pinned with
  `DOTNET_ROLL_FORWARD=Minor`).
- **Parity**: 13/13 (12 real fixtures + synthetic) identical on both runtimes.
- **Time (10.0.15)**: synthetic parse TS 25.0 ms, C# core 4.1 ms, sidecar steady 2.4 ms; fixture
  0.156 / 0.043 / 0.22 ms. Resolve 26.6 vs 19.0 ms. Numbers are within noise of .NET 8.
- **Memory**: C# resolve still allocates 45.5 MiB/call synthetic (known follow-up). Sidecar RSS
  28.3 idle, 50.6 after 50 synthetic reads, 60.3 peak / 50.3 settled over 200, 45.2 for a
  2-package fixture. Plateau, not leak; unchanged from .NET 8.
- **Verdict**: "faster but heavier" is unchanged by the TFM move. Cold sidecar start 125 ms pinned
  to 10.0.15 / 80 ms on 11.0.0.
- **Open**: decide whether `RollForward=LatestMajor` is intended (silently runs on 11).

---

## Completed: Add missing central package definitions (2026-11-11)

Request: Cleanup's **Used but not defined** section only listed ids; add a button that remedies it.
User decisions: only add when a concrete version is known (assets or the reference), otherwise show
why. Plan `.ai/plans/add-missing-cpm-definitions.md`; record
`.ai/completed/add-missing-cpm-definitions.md`. Follow-up
`.ai/completed/missing-non-cpm-visibility.md` restored visibility for packages used only by
non-CPM projects (informational row, no Add).

- **Report**: `CleanupReport.Missing` is now `MissingDefinition[]` (`Id`, `Version`, `Projects`,
  `PropsFiles`, `Actionable`, `Reason`). Every used package with no central definition is listed;
  one used only by non-CPM projects is `nonCpmOnly`, not actionable. `Unused` still considers every
  project. Version comes from the package model, else the project's `obj/project.assets.json`.
  Reasons: `noVersion` (any project unresolved), `multipleVersions`, `pinnedVersion`, `noPropsFile`,
  `conditionalReference`, `propertyVersion`, `unreadableProject`, `nonCpmOnly`.
- **Writers** (`utilities/cpm-definitions.ts`, pure): `AddUnconditionalPackageVersions` (first
  unconditional `ItemGroup`; creates one after `<Project>`; idempotent; CRLF/indent preserved) and
  `InspectPackageReference` / `RemoveInlinePackageVersion` (literal `Version` only; refuses
  Condition/`$(`). `VersionOverride` is left alone.
- **Job** `addMissingDefinitions` + `startAddMissingDefinitionsAsync`: re-validates the report,
  snapshots every props/csproj target, writes `.backup.<stamp>` copies, adds entries, strips inline
  versions, restores affected projects, rolls back on failure, invalidates all caches.
- **UI**: each row shows the using project's file name (`+N` when several, full paths in the
  tooltip), per-row **Add** and header **Add definitions (N)** with confirmation, cancel, status
  and reason text; disabled when nothing is actionable.
- **Verification**: 572 TS tests passing (13 writer + 10 host + 4 component added), `npm run quality`
  PASS 8/8. No C# changes.
- **Not covered**: conditional CPM groups (rows are refused), feed-latest lookup for unknown
  versions, consolidating multiple versions.

---

## Completed: NU1301 shown as a version conflict (2026-11-11)

Request: package updates failed with `NU1301 — The local source 'C:\Program Files (x86)\Microsoft
SDKs\NuGetPackages\' doesn't exist`, but the failure card suggested pinning a contested package.
Plan `.ai/plans/nu1301-classification.md`; record `.ai/completed/nu1301-classification.md`.

- **Root cause (machine)**: the user-level `%APPDATA%\NuGet\NuGet.Config` lists `Microsoft Visual
  Studio Offline Packages` → that missing folder. `dotnet restore` fails with NU1301. The source is
  now **disabled** at user level (`dotnet nuget disable source ...`; reversible with `enable`), and a
  plain restore of the solution succeeds.
- **Root cause (code)**: `RestoreOutput.Parse` turns every `error NUxxxx:` line into a
  `RestoreConflict`, and `DotnetFailureClassifier` tested `ClassifyRestoreFailure` before
  `ClassifyEnvironmentFailure`, so NU1301 produced the NU1107 "pin the contested package" hint.
- **Fix**: environment failures are classified before conflicts; NU1301 with a missing local folder
  names the path and explains how to disable the source (`dotnet nuget list source` →
  `dotnet nuget disable source <name>`); URL failures keep the network/proxy/credentials hint.
  `RestoreOutput.Parse` and restore behaviour are unchanged.
- **Verification**: `Core.Tests` 112 passed (two new classifier regressions), `npm run quality`
  PASS 8/8.

---

## Completed: sidecar on .NET 10 LTS (2026-11-11)

Request: keep the universal framework-dependent packaging but move the C# sidecar off .NET 8.
Decision (user): target `net10.0` (LTS), framework-dependent, not self-contained. Plan
`.ai/plans/sidecar-net10.md`; record `.ai/completed/sidecar-net10.md`.

- **Target**: the four sidecar projects and the four test/utility projects are `net10.0`.
  `RollForward=LatestMajor` keeps one build runnable on .NET 10 and 11.
- **NuGet 8.0.0**: `NuGet.Frameworks` / `NuGet.Protocol` / `NuGet.Versioning` moved to 8.0.0
  (their assets target `net10.0` + `net472`, which is why net8 could not consume them).
  `System.Security.Cryptography.Pkcs` is pinned to 8.0.2 because 8.0.1 (pulled by
  NuGet.Protocol 8.0.0) trips the NuGet audit with warnings-as-errors.
- **net10 analyzer fallout**: `System.Threading.Lock` replaces `object` cache locks in five
  classes + one test helper; `JsonElement.Parse` in two test helpers;
  `IPackageSearchMetadata.Title` is now non-nullable in the test fake.
- **CI**: both workflows install only `10.0.x`; the net8 runtime entry and comments are gone.
  The user's untracked local `global.json` pins SDK 11.0.100 — leave it untracked.
- **Requirement**: users need .NET SDK 10+ (`dotnet` on PATH); .NET 8/9-only machines can no
  longer start the sidecar. Documented in README/AGENTS/CLAUDE and the CHANGELOG.
- **Verification**: `npm run quality` PASS 8/8; published `dist/core` is framework-dependent
  net10.0 (4.9 MB, 23 files) and answers `ping`.
- **Open follow-ups**: (1) Installed-tab arrow can still advertise a cross-major version that
  Updates hides when the row has no single installed version (`Multiple`); (2) `getLatestVersionAsync`
  silently swallows search failures, so a transient feed error reports "up to date";
  (3) `README` line about the self-contained measurement stays valid (79.6 MB for one RID).

---

## Completed: framework-compatible update candidates (2026-11-10)

Request: after the .NET 11 rollout a `net10.0` row was offered `CommunityToolkit.Maui.MediaElement`
`12.0.0`, which only ships `net11.0*` assets. Plan `.ai/plans/framework-compatible-updates.md`;
record `.ai/completed/framework-compatible-updates.md`.

- **Core**: new sidecar method `getPackageVersionCompatibility` (`{ id, projectFrameworks,
  versions? }` → `[{ Version, Compatible, Known }]`). `PackageFrameworkCompatibility` evaluates
  a version's declared frameworks (registration metadata dependency groups) against the project
  TFMs with `DefaultCompatibilityProvider`; no `.nupkg` download. Declared frameworks are cached
  per id and cleared with the package cache. Fail-open: no framework data / unparseable TFM →
  `Known:false`.
- **Host**: only cross-major candidates are checked, so ordinary patch scans cost no extra
  request. The scan drops known-incompatible versions and suppresses a known-incompatible
  `LatestOverallVersion`; the Installed arrow (`applyLaneCapAsync`) lowers an uninstallable
  cross-major recommendation to the highest compatible newer version, or to the installed
  version. Row frameworks come from the resolution TFM, else the project's TFMs. The gate is
  independent of `allowMajorVersionOverride` (policy ≠ installability).
- **Docs**: CHANGELOG Unreleased fix entry; README Updates bullet.
- **Verification**: `npm run quality` PASS 8/8; Core.NuGet 67, Core 110, TS 546 passing.
- **Known limitation**: the Installed arrow checks only the row's `Framework` (the lowest-major
  TFM for a shared row); a shared row spanning majors can still be offered a version that only
  serves the higher major there. Same-major candidates are not framework-checked in either
  surface by design (cost).

---

## Completed: framework lanes in multi-.NET workspaces (2026-11-08)

Request: in a multi-TFM library (for example `net8.0;net10.0`), framework-aligned packages must
stay on each TFM's major line — a net10 row must not be offered `11.x`, preview included — while
a single-major workspace (all net8.0) may still move up. Plan
`.ai/plans/framework-lane-major-override.md`; record `.ai/completed/framework-lane-major-override.md`.

- **Host scan**: `selectAvailableVersions` no longer falls back to all feed versions when the
  scope targets more than one .NET major and the override is off. Rows carry a `laneMajor`
  (resolution TFM, or the lowest project TFM for shared/unconditional rows) and the scan carries
  `multiMajor`. `LatestOverallVersion`/`BlockedBy` are suppressed in strict mode.
- **Installed arrow**: `GetPackageRequest` gained optional `Framework`, `ScopeTargetFrameworks`
  and `InstalledVersion`; `getPackageAsync` caps `Package.Version` to the lane so the arrow hides
  when nothing newer exists on the lane. `packages-view` supplies the row lane (lowest-major TFM
  for shared rows) and scope TFMs.
- **Setting**: `nugetpackagemanager.allowMajorVersionOverride` (default `false`), exposed as a
  checkbox in Settings; enabling restores the explicit cross-major action in both surfaces.
- **Verification**: `npm run typecheck`, `npm run lint`, `npm test` (536 passing),
  `npm run quality` PASS 8/8. Local test artifact:
  `releases/nugetpackagemanager-2.2.0.vsix`.

## Completed: Open VSX releases (2026-11-04)

Request: publish to open-vsx.org as well as the Marketplace; the GitHub trusted publisher is
registered. PR #57 (`chore/openvsx-publishing`). Plan `.ai/plans/openvsx-publishing.md`; record
`.ai/completed/openvsx-publishing.md`.

- `.github/workflows/release.yml`: `permissions` gains `id-token: write`; a "Publish to Open VSX"
  step follows the Marketplace publish and runs
  `npx --yes ovsx@1.3.0 publish "nugetpackagemanager-${VERSION}.vsix" --trusted-publishing --skip-duplicate`.
  No token secret — a stored `OVSX_PAT`/`--pat` would take precedence and silently disable trusted
  publishing. A job comment documents the registration fields and the environment caveat.
- The extension already has an active Open VSX version, so the first-publication PAT precondition is
  met. If the trusted-publisher registration pins a deployment environment, the `release` job must
  declare the same `environment:`.
- Follow-up: the GitHub environment `production` now exists and is restricted to `main`; the
  `release` job declares `environment: production`. The Open VSX registration must be recreated
  with environment `production` (registrations cannot be edited).
- `docs/publishing.md` rewritten for both registries (setup, no-PAT rule, manual PAT publishing);
  README → Releasing mentions both.
- Verified by parsing the workflow (`yaml`) and `ovsx@1.3.0 publish --help`; the OIDC exchange is
  only observable on the next release run from `main`.

## Completed: repo-level .NET tools under Toolchain (2026-11-03)

Request: the extension only managed NuGet packages; local tools in `.config/dotnet-tools.json` are
NuGet-resolvable too, so should they be updatable under Toolchain? Answer: yes, but as its own
domain surface — detect + explicit per-tool update + health, never folded into Installed/Updates.
Plan `.ai/plans/local-tools.md`; record `.ai/completed/local-tools.md`.

- **Core**: `Core.Workspace/Tools/` — `LocalToolManifestLocator` (nested manifests, skips
  `bin`/`obj`/`node_modules`/`.git`, dedupe by real path), `LocalToolManifestReader`,
  `LocalToolManifestWriter` (targeted byte edit of one tool's `version`, whole-document parse first,
  `ExpectedVersion` + last-write guard, BOM/CRLF/unknown fields preserved), and
  `LocalToolOutdatedResolver` (no downgrade, prerelease on request). Handlers `readLocalTools` /
  `updateLocalTool` in `ToolHandlers.cs`; `evaluateToolchain` gained an optional `localTools` slice
  and the findings `LocalToolManifestInvalid` / `LocalToolNotRestored`.
- **Host**: `utilities/local-tools.ts`; `HostAPI.getLocalToolsAsync` / `updateLocalToolAsync`;
  `getToolchainHealthAsync` merges the tool health slice with `ResolveLatest: false` (health stays
  offline); the diagnostics report gained `--- local tools ---`. `NotRestored` is a best-effort
  global-packages-folder probe (`NUGET_PACKAGES` or `~/.nuget/packages`); `dotnet tool list --local`
  cannot prove a download, so it is not used. An update writes the manifest, then runs
  `dotnet tool restore` with cwd = the manifest folder and reports a failed/timed-out restore
  without rolling back.
- **Webview**: "Repo tools" card in `toolchain-view` — manifest groups with relative paths,
  per-tool rows with commands/id/`current → latest`, pinned badge, per-row Update only, per-row
  status, empty state; no "update all"; refreshes on Re-check and does not touch the workspace
  snapshot. The webview sends `WorkspaceRoots: []` because it cannot know the folders; the host
  resolves them.
- **Verification**: `dotnet build` clean; C# tests 57 + 108 + 222 passed; typecheck/lint clean;
  focused TS suites 24 + 6 + 16 passed; `npm run quality` **PASS 8/8** (522 TS tests).
- Out of scope by design: global tools, manifest creation/removal, tool vulnerability badges,
  cross-manifest consolidation. `.ai/plans/local-tools.md` lists them as follow-ups.

### Follow-up fix (2026-11-04): cached manifests under `.ai/tmp`
User report: the Repo tools list showed
`.ai/tmp/catalog-cache/maui-labs-main-260043eb/.config/dotnet-tools.json`. The locator only skipped
`bin`/`obj`/`node_modules`/`.git`/`.vs`, so a cached checkout inside the workspace was walked.
Plan `.ai/plans/local-tools-exclusions.md`; record `.ai/completed/local-tools-exclusions.md`.

- `LocalToolManifestLocator` now skips every hidden directory during traversal (the direct
  `<dir>/.config/dotnet-tools.json` check still runs, so real manifests are found), and the
  project walk-up skips candidates whose owner directory is under a hidden segment. The whole
  `.ai` tree is ignored, matching the rule project discovery already used.
- `isInternalExcludedPath` / `applyExcludeGlobs` moved to
  `utilities/workspace-exclusions.ts`; `ReadLocalToolsAsync` applies both to the manifest's owner
  directory (not the manifest path, since `.config` is hidden and the default `**/.*/**` would
  otherwise drop everything), so `nugetpackagemanager.excludeGlobs` is honoured too.
- Verified: `dotnet build` clean, 17 + 38 focused C# tests, typecheck/lint clean, 43 focused TS
  tests, `npm run quality` **PASS 8/8** (525 TS tests).
- Local test artifact: `releases/nugetpackagemanager-2026.11103.12309.vsix`.

### Follow-up (2026-11-04): SonarCloud findings on PR #56

PR #56 (`feat/local-dotnet-tools` → `main`) opened with 5 leak-period issues, all in the new C#:
S3776 on `LocalToolManifestReader.ReadTools`, `LocalToolManifestWriter.LocateVersion` and
`Compare`, and `ToolchainAnalysis.EvaluateLocalTools`, plus S1066 in the writer. Each method was
split into named helpers (`ReadTool`/`RecordCommands`, `TryReadContainerToken`/`PopContainer`,
`CompareObject`/`CompareArray`, `AddInvalidManifestIssue`/`CollectMissingTools`/
`AddNotRestoredIssue`) with no behaviour change and no suppressions. `npm run quality` PASS 8/8
(57 + 108 + 225 C# tests, 525 TS tests); commit `438943d` pushed and SonarCloud re-analysis
reports **0 open issues** for the PR. Plan `.ai/plans/local-tools-sonar.md`; record
`.ai/completed/local-tools-sonar.md`.

## Completed: Installed row update arrow (2026-11-03)

User report (screenshot): the circled up arrow next to an installed package version did nothing —
it was a decorative `<span>`, so clicking only selected the row. Plan:
`.ai/plans/installed-row-update-button.md`; record:
`.ai/completed/installed-row-update-button.md`.

- `package-row` renders the arrow as a real button (`.update-indicator`, title/aria-label naming
  the target version), swaps it for a spinner while `updating`, and dispatches
  `package-update-requested` with `stopPropagation()` so selection does not also fire.
- `packages-view.UpdateInstalledPackageAsync` resolves targets from the same project scope the
  Installed list used (`selectedProjectPaths`, else all), groups framework-scoped rows by the
  matching `CpmResolutions` condition (`CpmCondition` + `CpmTfm` + `Scope: group`) and shared rows
  as `Scope: unconditional`, skips pinned `[x.y.z]` references, and runs one
  `runBatchUpdateJobAsync({ Transactional: true })`. Success reloads the workspace and the child
  tabs; failure, cancellation and rollback surface in a status line under the Installed header.
- Verification: `npm run typecheck` and `npm run lint` clean, `npm test` 484 passing,
  `npm run quality` 7/8 — only `C# build` fails on this machine's missing
  `C:\Program Files (x86)\Microsoft SDKs\NuGetPackages\` source (NU1301), unrelated to the change.

## Completed: large-workspace scans (2026-11-03)

Trigger: on the `aspire` workspace (1 solution, 463 projects) the sidecar stopped answering
inside its 60 s per-RPC deadline — `getProjects` failed with
`CoreError: The .NET sidecar did not answer request N in time`, and three
`getOutdatedPackages` calls died on the same second. Plan and rationale:
`.ai/plans/large-workspace-scan-performance.md`; finished record:
`.ai/completed/large-workspace-scan-performance.md`.

- **Host parse pipeline.** `utilities/project-parse-batch.ts` (`parseProjectsBatchedAsync`)
  replaces every all-at-once `getProjects` call: sequential chunks sized from the previous
  chunk's duration (target 15 s), halve-and-retry on `CoreError` code `timeout`, and a
  single project that still times out is reported in `failedPaths` instead of failing the load.
- **Core parallelism.** `WorkspaceModelService.GetProjectsAsync` parses distinct paths through
  `Parallel.ForEachAsync` (default `Math.Clamp(ProcessorCount, 2, 16)`, configurable); the
  old sequential loop is gone. `Infrastructure/MsBuildProcessGate.cs` is one process-wide
  gate shared by `CpmEvaluator`, `TargetFrameworkResolver` and `CpmPropertyLocator`, so the
  three spawn paths can no longer combine into 48 concurrent `dotnet msbuild` processes.
- **Outdated single flight.** `utilities/outdated-scan-coordinator.ts` (module singleton
  `outdatedScans`) keys on the scan cache key: the badge, `packages-view` and `updates-view`
  attach to one run, progress fans out to every `ScanId`, a 5-minute per-key memo answers a
  repeat call, and `ForceReload` starts a new generation. A caller abort detaches only that
  caller.
- **Workspace snapshot.** `utilities/workspace-snapshot.ts` (module singleton
  `workspaceSnapshot`) holds one parsed workspace; the project tree, outdated scan,
  inconsistencies, vulnerabilities, cleanup report and CPM prune all read it and filter by
  path. Invalidated by `ForceReload`, by a debounced watcher on project/props/targets files
  (ignoring `bin`/`obj`/`node_modules`/`.git`), and by every successful mutation.
- **Contract unchanged** — no new RPC methods, no request/response change; all of this stays
  host-side plus the core parse loop.

Verification: `npm run quality` PASS (8/8); `npm test` 432 passing; `dotnet test` 303 passing
(57 + 89 + 157); `npm run lint` clean.

**Known follow-up.** Measure how many `dotnet msbuild` evaluations a cold aspire parse still
performs. The gate bounds them, but CPM versions could be read from `obj/project.assets.json`
(the target-framework resolver already does) and skip most of the spawns.

## Completed: workspace parse as a job (2026-11-03)

Phase 1 of the previous plan was superseded the same day: chunking was a transport workaround,
not a fix. Plan: `.ai/plans/workspace-scan-job.md`; record: `.ai/completed/workspace-scan-job.md`.

- **Protocol progress.** `NdjsonServer` accepts a second, context-aware handler map
  (`ContextRpcHandler`, `Protocol/RpcContext.cs`); `getProjects` reports
  `{"type":"progress","id":N,"stage":"Parsing projects (i/total)…","percent":…,"completed":…,"total":…}`
  per finished project. Every other handler keeps its `RpcHandler` signature.
- **`CoreClient`.** `CallAsync(method, params, signal?, { timeoutMs?, stallTimeoutMs?, onProgress? })`:
  progress lines are routed to the caller without settling the call; the stall guard only applies
  when progress was requested. `parseProjectsAsync` is therefore **one** call with a 15-minute cap
  and a 120 s stall timeout. `project-parse-batch.ts` and its test are deleted.
- **`workspaceScan` job.** `startWorkspaceScanAsync` → `{ JobId }` → `getJobAsync` (kind
  `workspaceScan`), so the project tree has no client deadline and renders
  `Parsing projects (N/M) — P%`. `getProjectsAsync` stays on `HostAPI` and shares the same
  snapshot; cancelling the job stops the job, not the parse.
- **Same-workspace note for future work.** Progress is only defined for `getProjects` today; if
  another long read needs it, add a `ContextRpcHandler` entry and a `CoreCallOptions.onProgress`
  caller — the transport side is already generic.

Verification: `npm run quality` PASS (8/8); `dotnet test` 308 passing; `npm test` 439 passing
inside the gate; real sidecar emits progress before the response.

### Follow-up from the aspire test run (2026-11-03)

The first test VSIX (`2026.11103.11322`) fixed the parse but exposed two defects, both fixed in
`2026.11103.11336` (plan: `.ai/plans/scan-cancellation-and-scope.md`):

- **A webview `rpc-cancel` was logged as a failure.** `RpcHost` aborts the handler signal, the
  coordinator rejects only that caller, and `getOutdatedPackagesAsync` logged the `AbortError` as
  `Failed`. New `utilities/cancellation.ts` (`isCancellation`) makes both
  `getOutdatedPackagesAsync` and `loadWorkspaceProjectsAsync` return
  `fail("The request was cancelled.")` with a debug line.
- **The badge and the tabs did not share a scan.** `BuildScanCacheKey` included `ProjectPaths`;
  the badge sends none, the views send all of them. `prepareOutdatedScanAsync` now canonicalises
  a full-coverage list to `[]` using `WorkspaceSnapshotCache.knownProjectFiles()` (no parse), so
  the views attach to the badge's in-flight run.
- `.vscodeignore` now excludes `coverage/**`: the VSIX had been shipping C# coverage XML from
  local test runs (12.3 MB → 9.5 MB).

Second test VSIX (`2026.11103.11349`, plan: `.ai/plans/tab-refresh-task-args.md`):

- **The tabs aborted their own scans.** `updates-view`, `consolidate-view` and
  `vulnerabilities-view` called `Task.run([..., forceReload])` while `args()` hardcoded `false`.
  `@lit/task` compares the stored run args with `args()` on every host update, so the first
  re-render after a forced load cancelled the request (`rpc-cancel`) and started another; the
  cancelled run rendered as "Failed to check for updates". The flag now lives in a
  `_forceReloadNext` field and `run()` is called with no arguments.
- **Cancellation is not an error in the UI.** `CANCELLED_ERROR`/`isCancelledMessage` live in
  `@/common/rpc/result`; the Updates error card is suppressed for a cancellation and shows the
  host message for a real failure.

Third test VSIX (`2026.11103.11434`, plan: `.ai/plans/aspire-parse-cost.md`) — performance
baseline on the aspire checkout (522 projects, 12 cores):

- **Cold parse 14.1 s, warm 56 ms** (was ~700 s extrapolated, and the cache thrashed so warm was
  as slow as cold). `CpmPropertyResolver` substitutes literal `$(Name)` values from the
  `Directory.Packages.props` import chain, partially and per entry; `WorkspaceModelService`
  decides `needsEvaluation` per project (only ids *this project* references that are still
  expressions). Arcade's `artifacts/obj/<project>/project.assets.json` is now used for target
  frameworks. Cache bounds 500 → 16 384 (a >500-project repo evicted itself mid-scan).
  `MsBuildProcessGate` default 8.
- **Diagnostics.** Every parse writes
  `getProjects: 522 project(s) in 14087ms (14 msbuild evaluation(s), 8 in flight at peak)` to
  stderr (visible in the output channel), so the baseline is reproducible.
- **Outdated scan is a job.** `startOutdatedScanAsync` + `OperationJobs.OutdatedScan`; Updates
  and the packages-view count poll it, so the 120 s RPC deadline can no longer turn a running
  scan into "Failed to check for updates".

### Post-update flash (2026-11-03)

Fixed in the same branch (`.ai/plans/post-update-stale-scan.md`): after a successful update the
Updates tab repainted the pre-update list. The `@lit/task` auto-ran between the project reload and
the forced scan with `forceReload = false`, and the host answered from the 5-minute coordinator
memo / persisted `ScanCacheStore`, both still holding the old scan.

- `scan-cache.ts`: `Epoch` on the entry (schema 2), module-level `InvalidateScanCache()` /
  `CurrentScanCacheEpoch()`; a save carries the epoch the scan started with, so a straddling scan
  cannot make stale data readable.
- `outdated-scan-coordinator.ts`: `Invalidate()` bumps the epoch and clears the memo; an in-flight
  run still answers its caller but cannot memoize.
- `host-api.ts`: every `workspaceSnapshot.invalidate()` call is now `invalidateAfterMutation()`
  (snapshot + scan memo + persisted scan).
- `updates-view.ts`: `_mutationEpoch` discards a scan that finishes after a mutation.

### Batch restore (2026-11-03)`.ai/plans/batch-restore-single-invocation.md`: a 51-package batch on a 152-project solution ran
152 sequential `dotnet restore <csproj>` (~25 min) because `restoreProjectsInternalAsync` loops per
path. It now groups the requested projects by owning solution (discovered `.sln`/`.slnx`) and runs
one `dotnet restore <solution>` per solution; a failure falls back to the per-project loop so the
offending project and its conflicts are still named. `runConsolidateAsync` uses the same helper.

Follow-up to consider: the badge scans the whole workspace (162 projects) while the views scan the
solution (152), so their scan cache keys differ and the single-flight does not merge them.

---

## Current state (2026-11-01) — read this first

The branch `spike/blazor-wasm-webview` carries a large, committed refactor; the older sections
below describe the pre-refactor tree and are history, not current state.

**Layout.** `NugetPackageManager.slnx` at the root; C# projects under `src/` with a test project
each under `tests/`; the TypeScript sources are `src/NugetPackageManager.VSCode.{Common,Host,Webview}`
with their own `tsconfig.json` extending `tsconfig.base.json` (which owns the `@/common`, `@/host`,
`@/web` aliases); TS tests live in `tests/NugetPackageManager.VSCode.Tests`; the shared C# test
helpers and MSBuild fixtures live in `tests/NugetPackageManager.TestUtilities` (`TestPaths`,
`TemporaryDirectory`, `Fixtures/`). Central package management is at the root and opts out of
`Fixtures`. `NugetPackageManager.slnx` lists the TypeScript entry points and configs under
`/TypeScript*/` solution folders so Visual Studio shows both halves; they are solution items, not
MSBuild projects.

**The .NET core.** A sidecar process (`dist/core`, launched by `nuget/core-process.ts`) now owns
the NuGet source client (search, registration, dependency groups, advisories), `nuget.config`
discovery/parsing/merging, the project model (csproj reading, CPM resolution per framework,
target-framework evaluation, and the CPM writer), the dependency operations (restored-graph
analysis, requirement closure, apply order), `dotnet` failure classification, and toolchain
detection (SDK checks, pin satisfaction, orphaned manifest bands, `global.json` writes). `nuget/api.ts`, `utilities/project-parser.ts`,
`utilities/project-framework-resolver.ts`, `utilities/dependency-graph.ts`,
`utilities/requirement-closure.ts`, `utilities/restore-diagnostics.ts` and the parsing halves of
`utilities/global-json.ts`/`toolchain-health.ts`/`sdk-check.ts` are gone.

**Tests.** `dotnet test` 201/201 across three MSTest projects; `npm test` 358 passing;
`npm run quality` (8 steps) includes the C# build and tests.

**Migration state.** Waves A–F of `.ai/plans/ts-to-csharp-migration.md` are complete. What
remains in TypeScript is deliberate host plumbing: `vscode` activation/RPC jobs/status bar,
`nuget/local-feed.ts` (reads `.nupkg` from disk), `utilities/sdk-install.ts` (downloads and runs
Microsoft's install script — the trust boundary), `utilities/workload-commands.ts`,
`utilities/sdk-locations.ts` and `utilities/dotnet-context.ts` (synchronous spawn context),
`utilities/version.ts` (used by host loops and comparators), and the thin core adapters
(`cpm-reader.ts`, `cpm-writer.ts`, `dotnet-failure.ts`, `global-json.ts`,
`nuget-config-resolver.ts` + `nuget/config-client.ts`). Blazor-vs-sidecar
decision: `.ai/analysis/2026-11-01-blazor-wasm-webview-review.md`.

**Test seam.** `host-api.test.ts` no longer bridges the core's write methods to a TypeScript
writer. The core stub records the CPM requests and the orchestration tests assert on them; CPM
reads use explicit fixture maps. `utilities/cpm-reader.test.ts` covers the adapter seams.

---

## Completed: effective CPM versions via MSBuild (2026-11-01)

Property-based versions (`<PackageVersion Version="$(FooBarVersion)" />`, and `$(...)` on a
non-CPM `PackageReference`) are now evaluated instead of read as literal text.

- **Read:** `CpmEvaluator` runs `dotnet msbuild -getItem:PackageVersion -getItem:PackageReference`
  (cached, bounded, only when a version contains `$(`). `WorkspaceModelService` uses the flat
  evaluation and one per-TFM evaluation for conditional groups; `CpmPropsReader.ResolveVersions`
  and `ProjectFileReader.Read` gained optional effective-version maps. Failure falls back to the
  raw XML value.
- **Write (scope C):** `CpmPropertyLocator` runs `dotnet msbuild -pp`, parses the import boundary
  comments, and returns the last unconditional property definition and its real file.
  `CpmWriter` edits that property (same props file, `Directory.Build.props`, an import, or the
  project file) when the change addresses only unconditional lines, all projects agree, and the
  file is inside a workspace root. Shared properties are edited deliberately. Embedded
  expressions, conditional definitions, missing roots and per-TFM (`Group`) updates fall back to
  a literal edit.
- **Transactions:** new `resolveCpmWriteTargets` RPC lets the host snapshot the property file
  before writing; batch, project update and `updateCentralVersions` all roll it back on failure.
  `WorkspaceHandlers` invalidates the evaluator cache after every CPM write.
- **Tests:** Core.Workspace 145, Core.Tests 89, Core.NuGet.Tests 39; `npm test` 370; E2E 4/4
  (including a real `Directory.Build.props` variable edit); `npm run quality` PASS.
- **SonarCloud:** the 9 PR #48 findings (shadowed `Stamp`, cognitive complexity in
  `ParsePreprocessed`/`ApplyBoundary`/`ResolvePropertyEditAsync`/`AddressedOccurrences`, the
  8-parameter writer overload, a non-readonly field and a repeated literal) are fixed; a second
  pass cleared the 7 findings the refactor itself introduced. The PR analysis now reports zero
  open issues.
- **Known follow-up:** `WorkspaceModelService.cpmCache` (parsed raw map per props file) is still
  not invalidated after a literal write — pre-existing, unchanged by this slice.

Details: `.ai/completed/cpm-effective-version-evaluation.md`.

## Code-organisation pass (2026-11-01) — one type per file, no `*Dto`

`src/` and `tests/` now honour `.ai/reference/critical-rules.md` rule 10 and the
`{Entity}` naming convention from `.ai/reference/naming-conventions.md`:

- **`*Dto` postfix gone.** `PackageDto` → `Package`, `PackageDetailsDto` → `PackageDetails`,
  `PackageDependencyGroupDto` → `PackageDependencyGroup`, `PackageDependencyDto` →
  `PackageDependency` (all now one file each under `Core.NuGet/Models`), and
  `DependencyIssueDto` → `DependencyIssue` (`Core.Workspace/Dependencies`). The C# package
  shape now matches the `Package` interface the webview already used.
- **One top-level type per file** across 14 C# files plus 6 TypeScript files. `RpcContracts.cs`,
  `ProjectModels.cs`, `PackageDtos.cs` and `NuGetConfigModels.cs` no longer exist; the two
  TypeScript barrels (`VSCode.Webview/types.ts`, `utilities/operation-jobs.ts`) re-export so no
  import path changed. Private nested helpers stay with their owner.
- Verified with `dotnet test` 204/204, `npm test` 358 passing and `npm run quality` PASS.

Details: `.ai/completed/dto-rename-and-one-type-per-file.md`.

## Async audit (2026-11-01) — rules now hold everywhere

Compiler-API audit of `src/` + `tests/` (368 async declarations) plus a C# scan:

- **C#:** compliant — 33 `async` methods and 17 non-async `Task`-returning members all end in
  `Async`; no `async void`, `.Result`, `.Wait()`, `GetAwaiter().GetResult()` or `ContinueWith`.
  Unawaited tasks stay compiler-enforced (`CS4014` + `TreatWarningsAsErrors`).
- **TypeScript:** 6 async functions were missing the suffix (`recordRestoreFailure`,
  `executeRemovePackage`, `executeAddPackage`, `getLatestVersion`, `packages-view.runNext`, and
  `global-json.ts`'s core writer, now `WriteGlobalJsonSdkVersionAsync` — the file already had a
  separate `UpdateGlobalJsonSdkVersionAsync` for the template path) and 7 promise calls were
  fire-and-forget (`logger.ts` shutdown, `rpc-host.ts` postMessage, two `openExternal` calls,
  `globalState.update`, `updateStatusBarAsync`, the debounced reload). All fixed with `void`.
- Accepted exceptions: Lit's `task:` property name, test doubles implementing
  `postMessage`/`writeText`/`update`, and `packages-view.connectedCallback`'s `void` load
  (documented last-resort case).

Details: `.ai/completed/async-audit-remediation.md`.

## SonarCloud PR 46 remediation (2026-11-01)

All 61 open findings from the PR analysis are addressed (S1192 ×14, S6444 ×12, S3776 ×6,
S3358 ×5, S8970 ×5, S2325 ×3, S2583/S2589 ×3, S1118 ×2, S3267 ×2, and singles of S2094, S3218,
S4158, S4036 ×2, S6966, plus four TS/JS findings).

Shape changes worth knowing: `ConditionNode` → `IConditionNode` (an interface, renamed for
CA1715); `CpmPropsReader` collectors return lists instead of pushing through an `Action`;
`TargetFrameworkResolver` runs the same `dotnet` muxer the sidecar was started with instead of
a PATH lookup; `tools/quality-gate.mjs` resolves `dotnet` from known install roots.
`dotnet build`/`dotnet test` (204), `npm run typecheck`, `npm run lint`, `npm test` (358) and
`npm run quality` (8/8) all pass. The issue count itself can only be re-confirmed by the next
CI analysis.

Details: `.ai/completed/sonar-pr46-remediation.md`.

---

## Project Overview

**Extension ID:** `I-Synergy.nugetpackagemanager`
**Purpose:** VS Code extension for browsing, installing, updating, and auditing NuGet packages across .NET projects without leaving the editor.
**Stack:** TypeScript, Node.js (host), Lit (webview), dotnet CLI, typed RPC over postMessage
**Phase:** Active development — post-fork hardening

---

## Recent Work (this session and last)

### Completed: opt-in end-to-end suite (2026-11-01)
- `tests/NugetPackageManager.VSCode.Tests/e2e/dotnet-roundtrip.e2e.ts` drives `createHostAPI()` with the **real** sidecar (`dist/core`) and the **real** `dotnet` CLI against a fixture project under `tests/.../e2e-workspace/` (gitignored, created per test).
- Cases: install → update → uninstall rewrites the `.csproj`; a CPM project writes the version into `Directory.Packages.props` and leaves the reference unpinned; `getOutdatedPackagesAsync` reports the older install against nuget.org.
- New `e2eTests` label in `.vscode-test.js` (`out/tests/**/*.e2e.js`) and `npm run test:e2e`; `npm test` is now scoped to `--label unitTests`, so the 358-test unit suite stays fast and offline.
- Fixtures opt out of CPM with a local `Directory.Packages.props` (`ManagePackageVersionsCentrally=false`) because the fixture folder lives inside this repo, whose root props enable CPM.
- Verified: 3/3 E2E passing (23 s), 358 unit tests, typecheck + lint clean.
- Commit: `2a1a5d6` (the pre-E2E checkpoint) plus this change.

### Completed: UI + process test sweep, two fixes, dev-mock completion (2026-11-01)
- Suites: `npm test` 358 passing, `dotnet test` 204 passing (42 + 89 + 73).
- UI driven with real clicks against `npm run dev`: all seven tabs, search (live nuget.org), prerelease, sort, source, project tree, details panel (Description/Dependencies/Versions), per-row install/update/uninstall/consolidate/cleanup, error alerts, copy diagnostics — no console errors.
- Sidecar driven over NDJSON with `dist/core`: ping, classifyDotnetFailure (NU1107 → RestoreConflict), getProjects, getCpmMap, resolveNuGetConfig, evaluateToolchain, getPackages/getPackage/getPackageDetails against nuget.org, getVulnerabilities, and invalid-parameter errors.
- Fix: a 404 on the registration index now maps to `packageNotFound` (`NuGetHttpClient.GetJsonAsync` gained a `notFoundCode`; `ReadRegistrationLeavesAsync` passes it for `GetPackageAsync`). Covered by `PackageLookupFailureTests` (3 cases: 404 → packageNotFound, search 404 → sourceUnreachable, 500 → sourceUnreachable).
- Fix: `updates-view` no longer repeats the update count in the status suffix — `handleSingleSuccessAsync` now takes the target version and reports "Updated <id> to <version>". Asserted in `updates-view.test.ts`.
- Dev tooling: `tools/mock-api.js` implements the job RPCs + scan progress + badge; `tools/dev-server.mjs` sorts search results like the host. Progress, completion and sorting are now exercisable in the browser.
- Not covered: real install/update/consolidate/cleanup writes against a workspace and feed (needs a VS Code instance); no automated browser E2E suite exists.

### Completed: sidecar packaging comparison — framework-dependent stays (2026-11-01)
- Measured `PublishReadyToRun` and `PublishTrimmed` against the current IL build on this machine (`win-arm64`), 12 interleaved cold starts each: baseline 4.4 MB / 67 ms; R2R 11 MB / 67 ms (2.5x size, no gain); trimmed self-contained 29 MB and **does not start** (trimming disables reflection-based `System.Text.Json`, and the protocol serializes anonymous handler payloads).
- Both alternatives are RID-specific, so they would break the single universal VSIX that also covers macOS. Decision (user): keep the framework-dependent build; no R2R/trimmed VSIX was produced.
- Record: `.ai/completed/sidecar-packaging-comparison.md`; decision row added to `.ai/project/tech-stack.md`. Repo, `dist/core` and `package.json` untouched — experiment builds lived in `$TMPDIR`.

### Completed: local test release (2026-11-01)
- `npm run package` → `releases/nugetpackagemanager-2.2.0.vsix` (40 files, 9.47 MB), built from this working tree: bundles + `dist/core` sidecar (15 files).
- Packaging fix: `.vscodeignore` now excludes `.vs/**`, the stale `dist/nuget-core/**` publish output, `.sonarcloud.properties`, `Directory.Packages.props`, `tsconfig.base.json`, `tsconfig.eslint.json` and `social.md` — the first build shipped them (74 files, 11.13 MB).
- `.gitignore` gained `.vs/`.

### Completed: fixtures folder renamed to `Fixtures` (2026-11-01)
- `tests/NugetPackageManager.TestUtilities/__fixtures__` → `tests/NugetPackageManager.TestUtilities/Fixtures` (22 tracked files plus the generated `obj/` artifacts).
- `Directory.Build.props` and `Directory.Packages.props` now match the segment `/Fixtures/` after normalising separators — `IsSidecarProject=false` still applies to every fixture project (verified with `dotnet msbuild -getProperty:IsSidecarProject`: fixture `false`, core `true`).
- Updated: `TestUtilities.csproj` `DefaultItemExcludes`, `TestPaths.FixturesRoot`, `tsconfig.json`, `tsconfig.test.json`, `.vscode-test.js`, `.gitignore`, `.sonarcloud.properties` (which also now points `sonar.tests` at `tests/` instead of the stale `src`), the fixture-local `Directory.Packages.props`, the two C# test comments, `host-api.test.ts` `fixturesRoot()`, AGENTS.md, README, and this file.
- Verification: `dotnet build` + `dotnet test` 201/201, `npm run typecheck`/`lint` clean, `npm test` 358 passing, `validate-agents-md.py`/`validate-prose.py`/`git diff --check` clean.
- Archived records (`.ai/plans/`, `.ai/completed/`, `.ai/analysis/`) still name the old folder on purpose — they describe what happened at the time.

### Completed: NuGet config resolution moved to the C# core (2026-11-01)
- Plan: `.ai/plans/nuget-config-resolver-slice.md`; progress: `.ai/completed/nuget-config-resolver-slice.md`.
- New `src/NugetPackageManager.Core.NuGet/Configuration/`: `NuGetConfigModels`, `NuGetConfigParser`, `NuGetConfigDiscovery`, `NuGetConfigResolver`; new `src/NugetPackageManager.Core/ConfigurationHandlers.cs` with the `resolveNuGetConfig` method.
- TypeScript: new `src/NugetPackageManager.VSCode.Host/nuget/config-client.ts`; `utilities/nuget-config-resolver.ts` shrank from 440 to ~200 lines and keeps only the VS Code half (settings sources, trust gate, `passwordScriptAllowlist` + realpath, password-script execution, local-feed classification, logging).
- Security invariants are now pinned by tests: `%VAR%` expands only above workspace level; a workspace `<clear/>` sets `ClearFound` and a user-level one does not; password scripts still require trust + allowlist + realpath in TS before the spawn.
- Verification: `dotnet build` clean; `dotnet test` 201/201 (was 172); `npm run typecheck`/`lint` clean; `npm test` 358 passing (was 374 — the four parsing/discovery suites moved to MSTest, which gained 29 cases); `validate-agents-md.py`, `validate-prose.py`, `git diff --check` clean.

### Completed: C# test utility layer + fixtures relocation (2026-11-01)
- Plan: `.ai/plans/test-utility-layer.md`; progress: `.ai/completed/test-utility-layer.md`.
- New project `tests/NugetPackageManager.TestUtilities` (net8.0, `IsPackable=false`, no test SDK, `Fixtures/**` excluded from its item globs) referenced by `Core.Workspace.Tests`.
- `TestPaths` — `RepositoryRoot`, `FixturesRoot`, `Fixture(...)`, `ReadFixture(...)`, `Repository(...)`; replaces four byte-identical `FindRepositoryRoot()` copies.
- `TemporaryDirectory` — `IDisposable` temp workspace with `Combine`, `CreateDirectory`, `WriteFile`; replaces ~30 inline `Path.GetTempPath` + create/delete sequences in `CpmPropsReaderTests`, `CpmWriterTests`, `ProjectFileReaderTests`, `WorkspaceModelServiceTests`.
- The 22 tracked fixture files moved to `tests/NugetPackageManager.TestUtilities/Fixtures/`. `host-api.test.ts` `fixturesRoot()` updated; `tsconfig.json`, `tsconfig.test.json`, `.vscode-test.js` now exclude `**/Fixtures/**`.
- AGENTS.md §7, README source tree and this file's layout note updated; solution file lists the new project.
- Verification: `dotnet build` clean under analyzers; `dotnet test` 172/172; `npm run typecheck` / `test-compile` / `lint` clean; `npm test` 374 passing; `validate-agents-md.py`, `validate-prose.py`, `git diff --check` clean.

### Completed: dual-stack documentation alignment (2026-11-01)
- Plan: `.ai/plans/dual-stack-docs-alignment.md`; progress: `.ai/completed/dual-stack-docs-alignment.md`.
- The repo is documented as what it is: a **.NET/C# core** (`src/NugetPackageManager.Core*`, sidecar `dist/core`) plus a **TypeScript extension** (`src/NugetPackageManager.VSCode.*`). AGENTS.md, CLAUDE.md, README.md and `.github/copilot-instructions.md` all carry the dual-stack identity, the sidecar in their architecture maps, and `dotnet build/test` in their command lists.
- AGENTS.md: MANDATORY progress-file wording, `## Subagent Delegation (HARD RULE)`, 9-agent roster including `designer`, `@/common|host|web` aliases, `tests/NugetPackageManager.VSCode.Tests/**/*.test.ts`, C# CPM resolver paths (`Core.Workspace/Cpm/` + `cpm-reader|cpm-writer|cpm-conditional`), `sync-platforms.py`.
- README: new architecture diagram with the sidecar, corrected source/test layout, .NET SDK 8+ prerequisite, `npm run build:core`, `npm run typecheck`, and an **AI Agent Roster** section (no Model column).
- `.ai/reference/task-execution.md` and `critical-rules.md`: no `programmer` agent, no `Sonnet`/`Haiku`/`Pro` names; `.ai/reference/copilot-integration.md` and `templates/rpc-method.ts.txt` updated to junction sync + real paths + `Async` suffix.
- `.ai/project/architecture.md` and `tech-stack.md` gained the `## .NET Sidecar Core` / `## .NET Core Projects` sections; `.ai/project/standards-overrides.md` records the standards demotion re-application step.
- `.ai/progress/async-naming-refactor.md` moved to `.ai/completed/` as `SUPERSEDED`; trailing whitespace fixed in `.ai/skills/design-interrogation/SKILL.md`.
- Verification: settings 6/6, copilot 4/4, agents-md PASS, claude-md PASS, structure 47/47, references 32/32, tokens PASS, skills 80/80, standards PASS, prose PASS, `git diff --check` clean. Pre-existing and unrelated: `validate-upgrade-script.py` 11/13 (expects a `product-discovery` skill this template does not ship).

### Completed: verify-config audit (2026-11-01)
- Ran the `verify-config` audit: 9 hard requirements + 12 documented conventions checked against the tree.
- Fixed (approved): `.ai/ai.json` now selects `claude`, `copilot`, `reasonix`; `python .ai/scripts/sync-platforms.py` recreated `.github/skills`, `.github/agents`, `.reasonix/skills`, `.reasonix/agents`. `validate-copilot.py` 4/4 PASS.
- Fixed (approved): `.ai/reference/standards.md` row 1 `ISO/IEC/IEEE 29119-3:2021` demoted `Evidence` → `Aligned` (no `docs/slices/` or `docs/test-reports/` exist), validator cell `—`, demotion sentence in the row. `validate-standards.py` exits 0.
- Generated both standards surfaces: `COMPLIANCE.md` at the root (8 rows, `Note` = `—`) and the `## Standards Compatibility` block appended to `README.md` (last section, between the markers). Provenance: `generated=2026-11-01 revision=389efd0 validators=none`.
- All other findings from this audit were resolved in the entry above (settings hook name, copilot Session Memory parity, stale paths/aliases/tests/agents, model names, stale progress file, skill whitespace).

### In progress: remaining Sonar findings — PR #41 (2026-10-30)
- Follow-up to PR #40: 17 main-branch findings cleared; PR #41 → `main`: https://github.com/I-Synergy/NugetPackageManager/pull/41

### In progress: SonarCloud remediation + automatic releases — PR #40 (2026-10-30)
- Branch `development/main` pushed; PR #40 → `main`: https://github.com/I-Synergy/NugetPackageManager/pull/40
- Plan: `.ai/plans/sonar-remediation.md`; progress: `.ai/progress/sonar-remediation.md`
- Sonar scope: `.sonarcloud.properties` now drives automatic analysis (`.ai/**` and `docs/**` excluded, `src/**`/`tools/**`/`.github/**` kept). `sonar-project.properties` and the token-based scan step were removed.
- Product findings: all 269 scoped issues addressed, including 13 vulnerabilities; cognitive-complexity hotspots were refactored into helpers, not suppressed. `eslint src` is clean (0 errors, 0 warnings).
- CI hardening: `npm ci --ignore-scripts`, no `npx`, pinned `softprops/action-gh-release`.
- Releases: `release.yml` now derives `YYYY.1MMdd.1HHmm` from the UTC build time, sets it for the build only, runs the quality gate, publishes, tags without `v`, and creates generated notes. `tools/release.mjs`, `RELEASE_NOTES.md` and the manual release workflow were removed.
- Verification: `npm run quality` PASS (434 tests), `.ai/tests/run-all-tests.sh` 11/11, `git diff --check` clean.

### Completed: quality gate (2026-10-30)
- Plan: `.ai/plans/quality-gate.md`; progress: `.ai/progress/quality-gate.md`
- Added `npm run quality` (`tools/quality-gate.mjs`): build, ESLint + SonarJS, `tsc --noEmit`, tests, `npm audit --audit-level=high`; `npm run quality:coverage` also writes `coverage/lcov.info`.
- Added `.github/workflows/quality-gate.yml`, `sonar-project.properties` (`sonar.projectKey=I-Synergy_NugetPackageManager`, org `i-synergy`) and the `Quality Gate` wait flag. The Sonar scan step is skipped when `SONAR_TOKEN` is absent.
- Coverage uses `@vscode/test-cli --coverage` (c8) — a bare `c8` wrapper around `vscode-test` reports 0% because the Electron extension host does not inherit `NODE_V8_COVERAGE`.
- Cleared the SonarJS correctness/security findings; 72 maintainability warnings remain (complexity, nesting, template literals, two duplicate test helpers, five super-linear regexes).
- README badges: CI, quality gate, SonarCloud (alert/security/maintainability/reliability), Marketplace version/installs/downloads/rating, license, VS Code.
- Verification: `npm run quality` PASS (434 tests), `npm run test:coverage` produces lcov at ~68% statements, `git diff --check` clean. Committed locally (`chore: add quality gate with SonarJS, coverage and SonarCloud`), not pushed.
- Follow-up: the SonarCloud project `I-Synergy_NugetPackageManager` now exists; add the `SONAR_TOKEN` repository secret so the scan runs and the badges compute.

### Completed: batch preflight, single restore, attributed retry, live progress + cancel (2026-10-28)
- Plan: `.ai/plans/batch-preflight-retry-progress.md`; progress: `.ai/completed/batch-preflight-retry-progress.md`
- `checkBatchUpdateAsync` → `findBatchUpdateConflictsAsync` checks the whole selection before a write: the target version's own dependency ranges against the effective graph (installed versions + selected overrides) and the ranges installed packages declare on the selected packages (skipping blockers that are in the batch). Needs `obj/project.assets.json`; otherwise restore stays the authority.
- `updates-view` runs the preflight before a multi-row update, shows the conflicts in a confirmation dialog and skips those rows when the user proceeds.
- Non-CPM `dotnet add` calls inside a transactional batch now pass `--no-restore`; exactly one `dotnet restore` covers the batch.
- A failed restore is attributed back to batch rows (`attributeRestoreConflicts` → `BatchUpdateResponse.ConflictingPackages`); the tab offers "Retry without …" once.
- `TaskExecutor.ExecuteCommandAsync` accepts an `onProgress` callback; `restoreProjectsInternalAsync` forwards per-project `dotnet` stages, which the batch maps into its 80–95 % band.
- `BatchUpdateResponse.Cancelled` + `onStarted(jobId)` in `src/NugetPackageManager.VSCode.Webview/jobs.ts` back a **Cancel** button in the Updates progress banner (`cancelJobAsync`), which rolls back.
- Cancel is wired into every job-triggering UI: `project-row` (busy row), `consolidate-view` (per-card), `cleanup-view`, and `packages-view` "remove from all projects" (stops the per-project loop). Each runner reports cancellation with a message saying what was rolled back or left applied.
- Tests: **434 passing**; `npm run esbuild`, `npm run lint`, `npm run test-compile` clean.
- Version bumped 2.1.0 → **2.2.0** (package.json/package-lock, CHANGELOG, RELEASE_NOTES);
  committed on `feat/update-jobs-and-cancel` with a PR to `main`.

### Completed: every long mutation is a host job (2026-10-28)
- Plan: `.ai/plans/mutation-jobs-project-consolidate-cleanup.md`; progress: `.ai/completed/mutation-jobs-project-consolidate-cleanup.md`
- Builds on the detach fix: `updateProjectAsync`, `consolidatePackagesAsync` and `cleanupUnusedPackagesAsync` no longer hold a request open for the length of a repo-wide write/restore, so a slow run neither times out nor loses its result.
- `src/NugetPackageManager.VSCode.Host/utilities/operation-jobs.ts` replaces `batch-update-jobs.ts`: a generic `JobRegistry<T>` (bounded retention, running jobs never pruned, explicit cancel wins over the abort failure) plus `OperationJobs` for `batchUpdate`, `projectUpdate`, `consolidate` and `cleanup`.
- RPC surface is now `startBatchUpdateAsync` / `startProjectUpdateAsync` / `startConsolidateAsync` / `startCleanupAsync` → `{ JobId }`, `getJobAsync` → a `GetJobResponse` union discriminated by `Kind`, and `cancelJobAsync`. The legacy single-call RPCs remain and delegate to the same implementations.
- Host implementations moved to `runBatchUpdateAsync`, `runProjectUpdateAsync`, `runConsolidateAsync`, `runCleanupAsync` with stage/percent reporting.
- `src/NugetPackageManager.VSCode.Webview/jobs.ts` adds `waitForJobAsync` (poll 250 ms, optional `AbortSignal`, no stray timers) and typed runners; `updates-view`, `project-row`, `packages-view`, `consolidate-view` and `cleanup-view` use them.
- Tests: **421 passing**; `npm run esbuild`, `npm run lint`, `npm run test-compile` clean.
- Not converted: `restoreProjectsAsync` (never writes versions; only its result can be lost) and `getOutdatedPackagesAsync` (already uses `ScanProgress` + `ScanId`).

### Completed: RPC deadline detach + job-based batch updates (2026-10-28)
- Plan: `.ai/plans/rpc-timeout-detach-and-batch-jobs.md`; progress: `.ai/completed/rpc-timeout-detach-and-batch-jobs.md`
- Root cause of the "slow update reverted my packages" reports: `RPC_TIMEOUT_MS` (120 s) was a client deadline on calls whose runtime scales with the repo, and the timeout handler posted `rpc-cancel`. The host aborted the request signal, and `batchUpdatePackagesAsync` / `updateProjectAsync` treated that abort as a failure and ran `rollbackFilesAsync` over files they had just written.
- `rpc-client.ts`: the deadline now drops the pending call and fails with "still running in the extension host" — it never sends `rpc-cancel`. Explicit cancellation via `AbortSignal` still cancels. Slow work is no longer reverted for any method, including single-package `updateProjectAsync`.
- New job registry (same bounded/prunable idiom as `ScanProgress`) + RPCs `startBatchUpdateAsync`, `getBatchUpdateJobAsync`, `cancelBatchUpdateAsync`. The job runs detached from the request signal, streams stage/percent, and only one job may run at a time. **Superseded by the entry above**: the registry is now `operation-jobs.ts` and the batch-specific get/cancel were replaced by `getJobAsync` / `cancelJobAsync`.
- `updates-view` starts a job and polls it (immediate + 250 ms) with a determinate progress bar; polling stops on completion, error, cancel and disconnect.
- A cancel now rolls back the versions already written (`transactionFailed = transactional` when the signal aborted).
- Tests: **410 passing**; `npm run esbuild`, `npm run lint`, `npm run test-compile` clean.
- Follow-up: convert `updateProjectAsync`, `consolidatePackagesAsync` and `cleanupUnusedPackagesAsync` to the same job registry — they currently inherit only the detach fix, so a client that timed out loses the final outcome until it refreshes.

### Completed: Prerelease-aware update badge + live scan progress (2026-10-26)
- Plan: `.ai/plans/prerelease-badge-and-scan-progress.md`; progress: `.ai/completed/prerelease-badge-and-scan-progress.md`
- Root cause of the stale badge: `UpdatePackagesFiltersAsync` never refreshed the update count on a Prerelease change. Only a mounted `updates-view` reported `count-changed`, and no scan ever called `updateBadgeAsync` for the Activity Bar badge.
- `packages-view` now clears the count immediately (`…` in the tab badge), re-scans when no Updates tab is mounted, and keeps the tree badge in sync through a new `badge-changed` event (count + blocked count).
- New `ScanId` on `GetOutdatedPackagesRequest` + `getOutdatedScanProgressAsync` RPC backed by `src/NugetPackageManager.VSCode.Host/utilities/scan-progress.ts`. The host reports resolving sources → parsing projects (n/N) → latest versions (n/N) → dependency constraints (n/N) → preparing results.
- `updates-view` polls progress every 400 ms while loading and renders the stage, item counts and a determinate progress bar; polling stops on completion, error, cancellation and disconnect.
- Tests: **395 passing**; `npm run esbuild` and `npm run lint` clean.
- Version bumped 2.0.0 → **2.1.0**; `CHANGELOG.md` and `RELEASE_NOTES.md` updated; local test build at
  `releases/nugetpackagemanager-2.1.0.vsix` (24 files, 8.26 MB, manifest 2.1.0). Not committed.

### Completed: Rename to TheNugetPackageManager + faster Updates (2026-10-26)
- Plan: `.ai/plans/rename-and-faster-updates.md`; progress: `.ai/completed/rename-and-faster-updates.md`
- Extension identity renamed to `nugetpackagemanager` / `TheNugetPackageManager`; repository URLs now point at `I-Synergy/TheNugetPackageManager`
- All internal IDs migrated: commands, webview panel, views, settings (`nugetpackagemanager.*`), global state, telemetry
- Legacy namespace removed completely: no `i-synergy-nugetpackagemanager.*` settings, no `nugetpackage.*` command aliases, no legacy panel ID/activation event; existing settings/keybindings must be recreated
- Updates warm start: last scan persisted in `workspaceState`, painted immediately, live refresh in the background, selections preserved
- NuGet metadata: registration dependency groups reused; on-disk HTTP cache (30 min, `globalStorage/nuget-http`); concurrency configurable (`updateCheckConcurrency`, default 8)
- Verification: `npm test` — **388 passing**, lint/esbuild clean, VSIX `nugetpackagemanager-1.2.14.vsix` inspected
- Deferred: persisting TFM resolution (only helps unrestored trees; current workspaces resolve from XML/assets)

### Prepared: 2.0.0 local release (2026-10-26)
- Version bumped 1.2.14 → **2.0.0** (breaking rename + dependency-aware updates) in `package.json`/`package-lock.json`
- User-facing name is **NuGet Package Manager** (displayName, command titles, settings title, panel/HTML title, output channel, README); machine identity stays `nugetpackagemanager` / `theNuGetPackageManager.*`
- `CHANGELOG.md` now has an empty `## Unreleased` followed by `## 2.0.0 (2026-10-26)`; `RELEASE_NOTES.md` rewritten for the GitHub Release
- `.vscodeignore` excludes `docs/images/social-preview.png` (GitHub-only asset, keeps the VSIX lean)
- Built `releases/nugetpackagemanager-2.0.0.vsix` (24 files, 8.25 MB); manifest: Id `nugetpackagemanager`, Version `2.0.0`, Publisher `I-Synergy`
- Verification: `npm run package` clean, `npm test` — **385 passing**
- Nothing committed, tagged, pushed or published; the user commits and releases

### Completed: Folder-rename follow-up (2026-10-26)
- Local folder renamed to `TheNugetPackageManager` and the VS Code workspace reimported
- Regenerated `.claude|.github|.reasonix/{skills,agents}` junctions; they still pointed at `I-Synergy.NugetPackageManager`
- `sync-skills.py` now detects dangling junctions with `os.path.lexists` and repairs them (verified in a temp sandbox); previously it reported FAIL and left them broken
- `.claude/settings.json` docs hook no longer hardcodes the old absolute path (uses `${CLAUDE_PROJECT_DIR:-.}`)
- `origin` now points at `https://github.com/I-Synergy/NugetPackageManager.git` (the repository was renamed twice; GitHub 301s the older URLs)
- Verification: `npm run esbuild`, `npm run lint` clean; `npm test` — **385 passing**

### Completed: NU1107 conflict handling and dependency-aware updates (2026-10-26)
- Plan: `.ai/plans/nuget-version-conflict-handling.md`; progress: `.ai/completed/nuget-version-conflict-handling.md`
- Restore diagnostics parse `NU1107`/`NU1605`/`NU1608`/`NU1102`/`NU1109` and report the constraint chain
- Single-package updates snapshot and roll back on restore failure; restore-only, never `dotnet build` (regression test)
- Updates caps suggestions to versions accepted by directly installed dependencies; blocked versions are visible in a **Dependency conflicts** section
- Not committed yet; the working tree also contains the rename changes.

### Completed: Consolidation respects framework lines (2026-10-24)
- Plan: `.ai/plans/consolidate-multi-framework.md`; progress: `.ai/completed/consolidate-multi-framework.md`
- Host groups inconsistencies by `packageId + condition + TFM`; no cross-framework collapse
- Consolidate cards grouped under Shared/netX; each card sends only its own line's projects/condition
- `Consolidate all` is sequential and only for visible cards; blanket `Scope: all`/`first` is refused
- Tests: **321 passing**, including grouping, per-line write scope and same-condition cards

### Completed: Native UI polish (2026-10-24)
- Progress: `.ai/completed/native-ui-polish.md`; design: `docs/design/native.html`
- Review comparison: native polish vs marketplace style; native direction chosen
- Installed/Updates grouped by Shared/netX with inline TFM chips and sticky group headers
- Every tab now has a list header, context count and primary action
- Consolidate and Vulnerabilities use card rows with chips, severity and project metadata
- Details panel: package header (verified/TFM/source), labeled version selector, empty state
- Project tree: selected/total count, TFM metadata; search bar spacing and source label clarified
- Tests: **315 passing**; `npm run lint`/`npm run esbuild` clean; screenshots regenerated

### Completed: Whole-application review remediation (2026-10-24)
- Progress: `.ai/completed/review-remediation.md`; plan: `.ai/plans/whole-application-review-remediation.md`
- All 4 Blockers fixed: workspace trust + password-script allowlist; unconditional CPM scope; realpath-based path containment on all path RPCs; no `%VAR%` expansion for workspace `nuget.config`
- Security hardening: credential origin scoping, package/version validation before XML writes, atomic CPM writes, vulnerability key normalization + complete-only cache, SemVer latest selection, CSP, opt-in telemetry, `openExternal` scheme allowlist
- CPM correctness: `unconditional` scope, consolidate result handling/row keys, per-project TFM context, element-level `PackageVersion` conditions, document-order precedence
- Reliability/UI: RPC timeout posts `rpc-cancel`, dotnet abort/timeout, lazy tabs, visible update failures, working Sort, project-tree selection preservation, dialog focus/Escape
- Packaging/release: `.vscodeignore` excludes `.ai`/`.reasonix`/`AGENTS.md`; publish gated on a new version; `pretest`; OTel deps declared; dead cache/settings/type removed
- Verification: `npm run esbuild`, `npm run lint`, `npm test` — **313 passing**; framework e2e unchanged; `vsce ls` shows 18 files with no agent content; `.ai/tests` 11/11
- Residual follow-ups are listed in `.ai/completed/review-remediation.md` (flaky test timers, some logger-only assertions, full Tab trap, remaining component/host coverage)

### Completed: Whole-application review (2026-10-24)
- Report: `.ai/analysis/whole-application-review-2026-10-24.md`
- 4 parallel reviewers (architecture, security, web UI, tests/maintainability) + direct verification of every Blocker
- Result: 4 Blockers, 16 Majors, 20 Minors; 277 tests still passing, tsc/lint clean
- Blockers: workspace-controlled `passwordScriptPath` RCE; unconditional CPM row sends `Scope:"all"` and rewrites framework lines; path containment broken on Linux/macOS and bypassable on Windows; workspace `nuget.config` `%VAR%` credential expansion to attacker feed
- Highest-priority Majors: consolidate ignores RPC result and removes all rows by Id; RPC timeout does not cancel host work; per-project update loses TFM context; element-level `PackageVersion` conditions ignored; unvalidated version written into XML; vulnerability key casing + partial cache; latest-version relies on feed ordering; Basic auth forwarded to feed-supplied URLs; `.vscodeignore` ships 12 MB `.ai/`; publish job runs on every `main` push
- No code was changed by the review

### Completed: AI template upgrade — `.claude/` → `.ai/` (2026-10-24)
- Migrated all AI context to `.ai/` with the template migration script; `.claude/` now holds only `settings.json` + `settings.local.json` (plus generated junctions)
- Applied the updated template: `.ai/agents` (9), `.ai/skills` (80), `.ai/patterns`, `.ai/reference`, `.ai/checklists`, `.ai/scripts`, `.ai/tests`
- Rewrote `AGENTS.md` for this TypeScript/VS Code extension project; `CLAUDE.md` remains the detailed engineering guide and points to `AGENTS.md`
- Updated `.github/copilot-instructions.md` with the `.ai/session-context.md` convention and session-memory section
- `sync-skills.py` created junctions: `.claude|.github|.reasonix/{skills,agents}` → `.ai/{skills,agents}` (gitignored)
- `.claude/settings.json`: `.ai/plans` plansDirectory, SessionStart sync + session-context hooks, skill/agent sync hooks, npm esbuild/lint Stop hook (the .NET build hook was removed)
- Validation: `.ai/tests/run-all-tests.sh` — **11/11 suites passed**
- Project-owned content preserved: `session-context`, `project/`, `plans/`, `progress/`, `completed/`, `analysis/`

### Completed: Multi-framework CPM version management (2026-10-24)
- New `cpm-condition.ts`: parses/evaluates MSBuild conditions (`!`, `StartsWith/EndsWith/Contains`, `==`/`!=`, `And`/`Or`, parentheses); labels negation distinctly (`not net11.0`)
- New `project-framework-resolver.ts`: resolves real project TFMs via `dotnet msbuild -getProperty`, with mtime cache, XML fallback, manual overrides and a 16-way evaluation limiter
- `CpmResolver`: `ResolveVersions` (one version line per condition), `UpdateCpmVersionsAsync` (single read/write per props file, verification before write, group/all/first scopes)
- `host-api.ts`: Installed/Updates/Consolidate/Vulnerabilities now share per-TFM resolution; aligned latest version per TFM major; deduplicated NuGet lookups; `packageSourceMapping`-aware source selection; bin/obj exclusions
- UI: per-TFM rows and framework filter, **Update all TFMs**, explicit latest-overall action, TFM badges for vulnerabilities
- Tests: 277 passing; fixtures in `src/NugetPackageManager.VSCode.Host/utilities/__fixtures__/cpm` and `.../projects`; host integration covers net10/net11/multi/platform projects
- Verified against `D:\Projects\I-Synergy\I-Synergy.Framework`: 69 unconditional + 2×31 conditional groups, net10 → 10.0.13, net11 → 11.0.0-rc.2, scoped writes only touch the addressed `ItemGroup`
- Screenshots: `docs/images/screenshot-{installed,updates}-frameworks.png`, `...-net9.png`

### Completed: Framework-aware CPM updates (feature/framework-aware-cpm-updates)
- `CpmResolver`: new `CpmFrameworkEntry`/`CpmPackageMap` types; `GetFrameworkPackageMapAsync` reads conditional ItemGroups; `UpdatePackageVersionAsync` accepts optional `condition` for scoped regex updates
- `OutdatedPackage`/`OutdatedPackageViewModel`: optional `CpmCondition`/`CpmFramework` fields
- `BatchUpdateRequest.Updates`: optional `CpmCondition` field forwarded to `CpmResolver.UpdatePackageVersionAsync`
- `host-api.ts`: composite key `"packageId\0condition"` in `getOutdatedPackagesAsync`; per-project `CpmPackageMap` cached; `CpmCondition`/`CpmFramework` emitted on `OutdatedPackage`
- `updates-view.ts`: `_selectedFramework` state; `frameworkOptions` getter (empty → no selector shown); `visiblePackages` filters by framework + text query; `toggleSelectAll`/`allVisibleSelected` scoped to visible; framework `<select>` dropdown (only when conditional packages exist); framework badge on each row in "All" view; `CpmCondition` passed in update calls; reset on load
- Tests: 9 new tests in `cpm-resolver.test.ts` covering `GetFrameworkPackageMapAsync` + condition-scoped updates; 226 total passing

### Completed: NU1605 Batch Update Fixes (v1.1.0, released)
- `DotnetError` class with `output: string` carrying full stdout
- `restoreProjectsAsync`: per-project error isolation, collects all failures
- `restoreWithConflictResolutionAsync`: auto-fixes NU1605 transitive conflicts, retries (max 2 attempts)
- `parseNu1605Conflicts`: regex parser for NU1605 error lines

### Completed: Real-time Progress Bar
- Migrated `executeAddPackage` / `executeRemovePackage` from `vscode.Task` → `child_process.spawn`
- `TaskExecutor.ExecuteCommand` parses dotnet stdout for stage keywords, stores in `Map<operationId, OperationProgress>`
- Added `getOperationProgress` RPC method; webview polls every 300ms
- `project-row` shows animated progress bar (stage label + fill bar) during operations
- Polling stopped in `disconnectedCallback` and when `Active=false`

### Completed: Tab Auto-refresh
- Updates, Consolidate, Vulnerabilities tabs auto-refresh when switched to
- `setTab()` guards with `if (tab === this.activeTab) return` to avoid redundant reloads
- Removed per-tab refresh buttons (they were redundant)

### Completed: Security Hardening (commit 537a330)
- `nonce.ts`: `globalThis.crypto.randomUUID()` — no Node.js import, works in browser too
- `host-api.ts`: workspace path validation + URL validation in `updateProject`
- `password-script-executor.ts`: explicit allowlist for `.ps1/.bat/.cmd/.sh`, reject others
- `task-executor.ts`: proper `await mutex.acquire()`, 120s timeout, `clearTimeout` on success
- `project-row.ts`: stop polling on `Active=false`, cleanup in `disconnectedCallback`
- `search-bar.ts`: sort option whitelist validation
- `main.ts`: stored event listeners + `disconnectedCallback` cleanup

### Completed: Documentation & Assets
- Official NuGet logo as extension icon (`docs/images/icon.png`, `docs/raw/icon.svg`)
- README updated with Real-time Progress feature, auto-refresh notes, retry button
- CHANGELOG.md updated with full Unreleased section

### Completed: Dependency Updates
- Updated 16 packages (skipped eslint 9→10, opentelemetry version pin)

---

## Established Patterns

### RPC Pattern
All host↔webview calls use typed RPC (`src/NugetPackageManager.VSCode.Common/rpc/types.ts`). Every method returns `Result<T>`. Add new methods by:
1. Adding request/response types to `types.ts`
2. Adding the method signature to `HostAPI` interface in `types.ts`
3. Implementing in `host-api.ts`
4. Calling via `hostApi.methodName(request)` from webview

### Error Handling
RPC methods use `ok(value)` / `fail(message)` helpers. Never throw — always return `fail()`.

### Progress Operations
For long-running operations:
1. Generate `operationId = \`${type}-${packageId}-${Date.now()}\``
2. Pass to `TaskExecutor.ExecuteCommand`
3. Start polling `getOperationProgress` every 300ms
4. Stop polling when `Active=false` or component disconnected

---

## Known Issues / Decisions

### RPC Timeout
Increased from 30s → 120s (`RPC_TIMEOUT_MS` in `types.ts`) to handle large solution restores. This is intentional.

### OpenTelemetry
Used for anonymous usage telemetry (operation counts, error rates). Connects to an OTLP endpoint configured in `host-api.ts`. No PII is sent. The endpoint is hardcoded to the project's own collector.

### ESLint Version
Staying on ESLint 9.x — ESLint 10 has breaking config changes that aren't worth migrating now.

### src/NugetPackageManager.VSCode.Common/ Isomorphism
Files in `src/NugetPackageManager.VSCode.Common/` are bundled into BOTH the host (Node.js) and web (browser) bundles. They must not import Node.js-only modules. Use `globalThis.crypto` instead of `import { randomBytes } from "crypto"`.

---

## Open Plan

### Completed: Sequential transactional updates (2026-10-24)
- `Update all` / `Update all TFMs` no longer use `Promise.allSettled`
- Each package is written, restored and verified before the next one starts
- Per-package progress in the status line; first failure stops the batch and keeps the failed row
- **321 tests passing**; VSIX repackaged


### Completed: NuGet view visibility (2026-10-24)
- Activity Bar entry is guarded by `nuget.hasSupportedProjects`
- Context is set from discovered `.csproj`/`.fsproj`/`.vbproj` files and refreshed on folder/project changes
- **321 tests passing**; VSIX repackaged


### Completed: Full-page marketplace UI (2026-10-24)
- Plan `.ai/plans/full-page-marketplace.md`; progress `.ai/completed/full-page-marketplace.md`
- UI moved from the terminal/panel view to a full-page `WebviewPanel`; activity-bar icon opens it
- Sidebar container is a compact launcher; panel restores after reload via `WebviewPanelSerializer`
- Marketplace card language applied across all tabs and the details panel
- **321 tests passing**; VSIX repackaged and force-installed


None. The review remediation and native UI polish plans are implemented; residual follow-ups
are recorded in `.ai/completed/review-remediation.md`. The `.claude/` → `.ai/` migration plan
was completed on 2026-10-24 and archived to `.ai/completed/`.

---

## Next Session Checklist

1. **If releasing**: Update `package.json` version, run `npm run package`, verify `.vsix`
2. **If adding RPC method**: types.ts → host-api.ts → webview call
3. **If editing `src/NugetPackageManager.VSCode.Common/`**: Ensure no Node.js-only imports (test with `npm run esbuild`)
4. **Before any commit**: `npm run quality` (build + lint with SonarJS + type check + tests + audit; 0 errors required)
5. **After changing AI context**: `bash .ai/tests/run-all-tests.sh` (11 suites) and regenerate junctions with `python .ai/scripts/sync-skills.py`
