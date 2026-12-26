# NuGet Package Manager for Visual Studio Code

**A full-featured NuGet package manager for Visual Studio Code** — browse, install, update, and audit packages across all your .NET projects without leaving the editor.

[![Release](https://img.shields.io/github/v/release/I-Synergy/NugetPackageManager?color=6366f1)](https://marketplace.visualstudio.com/items?itemName=I-Synergy.nugetpackagemanager) [![CI](https://img.shields.io/github/actions/workflow/status/I-Synergy/NugetPackageManager/ci.yml?label=CI)](https://github.com/I-Synergy/NugetPackageManager/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![VS Code](https://img.shields.io/badge/VS%20Code-1.110%2B-blue)](https://code.visualstudio.com/)

[![SonarQube Cloud](https://sonarcloud.io/api/project_badges/measure?project=I-Synergy_NugetPackageManager&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=I-Synergy_NugetPackageManager) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=I-Synergy_NugetPackageManager&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=I-Synergy_NugetPackageManager) [![Maintainability](https://sonarcloud.io/api/project_badges/measure?project=I-Synergy_NugetPackageManager&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=I-Synergy_NugetPackageManager) [![Reliability](https://sonarcloud.io/api/project_badges/measure?project=I-Synergy_NugetPackageManager&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=I-Synergy_NugetPackageManager)

[![VS Marketplace](https://vsmarketplacebadges.dev/version-short/I-Synergy.nugetpackagemanager.svg)](https://marketplace.visualstudio.com/items?itemName=I-Synergy.nugetpackagemanager) [![Installs](https://vsmarketplacebadges.dev/installs-short/I-Synergy.nugetpackagemanager.svg)](https://marketplace.visualstudio.com/items?itemName=I-Synergy.nugetpackagemanager) [![Downloads](https://vsmarketplacebadges.dev/downloads-short/I-Synergy.nugetpackagemanager.svg)](https://marketplace.visualstudio.com/items?itemName=I-Synergy.nugetpackagemanager) [![Rating](https://vsmarketplacebadges.dev/rating-short/I-Synergy.nugetpackagemanager.svg)](https://marketplace.visualstudio.com/items?itemName=I-Synergy.nugetpackagemanager)

---

![Demo](docs/images/demo.gif)

---

## Table of Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Getting Started](#getting-started)
- [Tabs and Workflows](#tabs-and-workflows)
  - [Browse](#browse)
  - [Installed](#installed)
  - [Updates](#updates)
  - [Consolidate](#consolidate)
  - [Vulnerabilities](#vulnerabilities)
  - [Cleanup](#cleanup)
  - [Toolchain](#toolchain)
- [Activity Bar and Background Checks](#activity-bar-and-background-checks)
- [Project Tree](#project-tree)
- [Commands](#commands)
- [Configuration](#configuration)
- [Private Feed Authentication](#private-feed-authentication)
- [Central Package Management](#central-package-management)
  - [Multi-framework version management](#multi-framework-version-management)
  - [Property-based versions](#property-based-versions)
- [Inline Version Decorations](#inline-version-decorations)
- [Troubleshooting: SDK and Workload Errors](#troubleshooting-sdk-and-workload-errors)
- [Contributing](#contributing)
- [Architecture](#architecture)
- [Performance and Memory](#performance-and-memory)
- [Credits](#credits)
- [License](#license)
- [Standards Compatibility](#standards-compatibility)

---

## Features

| | Feature | Description |
|---|---|---|
| 📦 | **Browse & Install** | Search nuget.org and private feeds, install into one or multiple projects at once |
| 🖥️ | **Full-page workspace** | Opens in an editor tab from the NuGet Activity Bar icon, with a compact sidebar launcher and restored panel state |
| 🔔 | **Update badge** | The Activity Bar icon shows the available-update count, and its tooltip also reports updates blocked by dependency conflicts; it refreshes from the extension host every 15 minutes |
| 📊 | **Real-time Progress** | Animated spinner during install/update operations, showing which package is being processed |
| 🔄 | **Transactional updates** | Packages are written one at a time, restored once after the complete set, and rolled back if a write or restore fails |
| 🛡️ | **Vulnerability Scanning** | Critical / High / Medium / Low severity, advisory links, transitive dependencies and a yellow banner across every tab |
| 🗑️ | **Remove from Solution** | Remove a package reference from one project or from every project in the solution at once |
| 🔀 | **Version Consolidation** | Finds and fixes version inconsistencies per framework line, never merging netX versions |
| 🧰 | **Toolchain** | Selected SDK, `global.json` pin, workload repair, `dotnet sdk check` status, install and diagnostics — plus the workspace's local tools (`.config/dotnet-tools.json`) with per-tool updates and a toolchain problem banner across every tab |
| 🧭 | **Update plan** | The preflight explains which package versions must move, in dependency order, and writes per-TFM `PackageVersion` groups when target frameworks disagree |
| 🧹 | **Cleanup** | Find and remove unused `PackageVersion` entries from `Directory.Packages.props`, with automatic backups — plus direct references that the graph already provides transitively |
| 🌲 | **Project Tree** | Checkbox-based project selector — scope every operation to exactly the projects you want |
| 🔐 | **Private Feeds** | Reads `NuGet.config`, supports Azure Artifacts Credential Provider and custom password scripts |
| 📌 | **CPM Support** | Full Central Package Management — detects `Directory.Packages.props`, tracks version sources, and resolves `$(...)` version properties through MSBuild |
| ✏️ | **Inline Decorations** | Optional gutter hints in `.csproj` files showing available updates right in the editor |
| ⌨️ | **Keyboard Accessible** | Full keyboard navigation and ARIA support across all interactive elements |

---

## Requirements

- Visual Studio Code **1.110** or later
- A workspace containing `.csproj`, `.fsproj`, `.vbproj`, `.sln`, or `.slnx` files
- **.NET SDK 10 or newer** installed and on `PATH` (for install / update / restore operations, and to run the extension's .NET sidecar; it targets `net10.0` and rolls forward to the .NET 11 runtime)

---

## Installation

### From the Marketplace (recommended)

1. Open VS Code
2. Press `Ctrl+Shift+X` to open the Extensions panel
3. Search for **NuGet Package Manager for Visual Studio Code**
4. Click **Install**

Or install directly from the command line:

```bash
code --install-extension I-Synergy.nugetpackagemanager
```

### From a .vsix file

Download the latest `.vsix` from the [Releases page](https://github.com/I-Synergy/NugetPackageManager/releases), then:

```bash
code --install-extension nugetpackagemanager-x.x.x.vsix
```

Or via the Extensions panel: click **···** → **Install from VSIX…**

---

## Getting Started

1. Open a folder or workspace that contains `.csproj` / `.fsproj` / `.vbproj` / `.sln` / `.slnx` files — the extension activates automatically.
2. Click the **NuGet** icon in the Activity Bar. The full-page workspace opens in an editor tab; the sidebar icon stays available as a launcher.
3. Your projects appear in the **project tree** on the left. All are selected by default.
4. Use the **Browse** tab to search for and install packages.
5. Run **Updates** to check for outdated packages, **Vulnerabilities** for security issues, **Consolidate** for version drift, and **Cleanup** for unused CPM entries.
6. The Activity Bar badge shows how many updates are available; it refreshes in the background every 15 minutes while the icon is visible.

> **Tip:** Use the Command Palette (`Ctrl+Shift+P`) and type `NuGet Package Manager for Visual Studio Code` to jump directly to any feature.

---

<a id="tabs-and-workflows"></a>
## Tabs and Workflows

### Browse

![Browse](docs/images/screenshot-browse.png)

Search nuget.org (or any configured feed) and install packages into your projects.

- **Search bar** at the top — results update as you type
- **Source dropdown** — filter to a specific feed or search across all
- **Prerelease toggle** — include pre-release versions in results
- **Package list** (left pane) — click any row to load full details
- **Detail panel** (right pane) — description with total and current-version downloads, authors, license, tags, dependency groups, a **Frameworks** tab listing declared and compatible target frameworks, version picker, and per-project install/uninstall buttons
- **Project rows** — show the currently installed version per project; install, update to a specific version, or uninstall individually
- **Spinner** — while an install or update runs, an animated spinner replaces the action button, making it clear which package is being processed
- **Error recovery** — if the package feed fails to load, a retry button appears inline

### Installed

Shows every package installed across all selected projects. Select a package to open its details:

- **Per-project uninstall** — use the remove action on an individual project row
- **Remove from all projects** — removes the package reference from every project in the solution, confirms the project list first, and restores once after the removals
- **CPM cleanup** — when the last project reference is removed, the matching `PackageVersion` entry is deleted from `Directory.Packages.props` so no stale global reference remains
- **Version changes** — install, update, or change a package version per project without leaving the package list
- **Update from the row** — the up arrow next to a row's version updates the package to that version across every project that uses it (a framework-scoped row updates only its framework line, and framework-aligned rows stay on that line's major version)
- **Framework filter** — collapses platform TFMs (windows, android, ios) to their base `.NET` line. **Shared** is a separate option, so unconditional versions are never mixed into a `.NET`-specific update run.


### Updates

![Updates](docs/images/screenshot-updates.png)

Lists all packages where a newer version is available on the configured sources.

- Each row shows the **installed version → latest version** with source attribution
- **Select individual packages** with checkboxes, then click **Update selected** or **Update all**
- Installed versions are **effective versions**: a `Version="$(FooBarVersion)"` in `Directory.Packages.props`, or a property-based `PackageReference`, is evaluated through MSBuild before the comparison, so rows never show a literal `$(...)` reference
- Packages are written **one at a time**, with per-package progress; the Activity Bar badge updates as rows clear
- `dotnet restore` runs **once after all selected versions are written**, so dependent packages resolve against the complete set
- If a write or the final restore fails, the host restores the affected file snapshots and reports a rollback. Single-package installs, updates and uninstalls take the same snapshot and roll back when their restore fails.
- Updates run as a **host-side job** with live stage/percentage progress, so a large solution that takes minutes to restore is never interrupted by a webview request deadline. The same applies to single installs, updates, uninstalls, consolidation and cleanup. A job keeps running if the tab is closed, and only one batch update runs at a time so two transactions cannot overwrite each other.
- A webview request deadline no longer cancels host work: timeouts report that the operation is still running instead of reverting packages that were written successfully. A rollback happens only for a real write/restore failure or an explicit cancel.
- Before writing, a multi-package update is checked against the restored dependency graph. Selections that would break a pin are listed in a confirmation dialog and the conflicting rows are skipped, so one incompatible package does not fail the other 63. If the final restore still fails, the rollback names the packages involved and offers to retry without them.
- When the selection cannot be applied as one update, the preflight builds a **change plan**: the requirement closure (a new version requires a sibling, which requires another package), grouped into **`Step 1`, `Step 2`, …** so dependencies move first. The plan is also rendered as a colour-coded panel in the tab (`DIRECT`, `CENTRAL`, `CONDITIONAL`, `UNRESOLVED`), and a package that needs different versions per target framework is written as conditional `<PackageVersion>` groups instead of one wrong unconditional pin.
- The restore phase reports `dotnet`'s own stages per project, and the progress banner has a **Cancel** button that rolls back what was already written. Cancel is also available on a busy project row, on a consolidating card, during cleanup, and during "remove from all projects" (which stops before touching the remaining projects).
- The extension **never runs `dotnet build`**. After writing versions it runs `dotnet restore` only; building or rebuilding is left to your own build task or `dotnet build`.
- Restore failures report the actual `dotnet` diagnostics. For `NU1107` the message names the contested package and the dependency chains, for example `Npgsql.EntityFrameworkCore.PostgreSQL 11.0.0-rc.2 requires = 11.0.0-rc.2.26504.105`.
- **Dependency-aware suggestions** — when an installed package pins a version of another package (for example an EF Core provider pinning `Microsoft.EntityFrameworkCore.Relational`), the suggested update is capped to a version those ranges accept. Unsafe versions are listed under **Dependency conflicts** with the installed version, the blocked version, and the packages/ranges that block it; the row's lock icon carries the same detail, and the separate latest-overall action still lets you override the pin deliberately.
- **Warm start** — the last scan is persisted per workspace. The tab paints those rows immediately (marked as cached, with update actions disabled) and refreshes in the background, so switching to Updates does not wait for the network.
- **Local metadata cache** — NuGet registration/search responses are cached on disk for 30 minutes under the extension's global storage. **Reload** bypasses the in-memory caches and clears the HTTP cache.
- Per-row **update button** for single-package updates
- **Framework selector** — choose **All frameworks**, **Shared**, or a base `.NET` line such as `net10.0` / `net11.0`. Platform variants are grouped under the base line; selecting a `.NET` line excludes shared packages.
- **Framework lanes** — framework-aligned packages stay on the row's target-framework major line. In a multi-.NET-major scope an `11.x` version is never offered to a `net10.0` row, and the *latest overall* action is hidden unless `nugetpackagemanager.allowMajorVersionOverride` is enabled (see [Multi-framework version management](#multi-framework-version-management)).
- **Framework compatibility** — a version is only offered when its declared target frameworks can actually serve the row's target framework. This is proven from the package's own metadata through NuGet's compatibility rules, so a `net10.0` row is never offered a `12.0.0` that only ships `net11.0` assets. The check applies to cross-major candidates and fails open — a version whose framework data is unknown is never hidden.
- Tab data refreshes automatically every time you switch to it

### Consolidate

![Consolidate](docs/images/screenshot-consolidate.png)

Detects packages that are installed at different versions across your projects.

- Groups packages by ID, shows which project uses which version (latest highlighted in orange, older in yellow)
- **Version dropdown** per package — pick the target version to consolidate to
- **Consolidate** button applies to a single package; **Consolidate all** processes each framework line separately
- **Framework selector** — review **Shared** separately from the base `.NET` lines; platform TFMs are grouped under their base line
- Respects Central Package Management and never merges one framework's version into another
- Tab data refreshes automatically every time you switch to it

### Vulnerabilities

![Vulnerabilities](docs/images/screenshot-vulnerabilities.png)

Scans installed packages against the NuGet vulnerability database, including dependencies.

- **Direct and transitive packages** are scanned; transitive rows come from `project.assets.json`
- Transitive entries are marked **transitive** and show **Via:** direct package(s) that pull them in
- Severity badges: **CRITICAL** · **HIGH** · **MEDIUM** · **LOW**
- Affected version range and affected projects are shown for each entry
- **Advisory** link opens the GitHub Security Advisory in your browser
- A **yellow vulnerability banner is shown across every tab** and links directly to Vulnerabilities
- Tab data refreshes automatically every time you switch to it

---

### Cleanup

Finds `PackageVersion` entries in `Directory.Packages.props` that no project references and removes them safely — and direct references that the dependency graph already provides transitively.

**Transitive duplicates** are computed per target framework from `obj/project.assets.json`, with the chain that brings the package (`Parent -> … -> Package`):

- **redundant** — removing the reference does not lower the resolved version → **Remove** / **Remove all non-pinned** (confirmed, through the normal snapshot + restore + rollback job). The bulk action sits in the section header, so it is reachable without scrolling through the whole list;
- **pinned — kept** — the direct reference raises the version above what the graph requires (security pins, framework alignment), so it is listed but never offered for removal.

Opening Cleanup restores any project whose `project.assets.json` is missing or stale (shown as "Restoring N projects…"), then analyses the fresh graph; a failed restore is reported with **Restore again** instead of guessing. Only projects the extension manages are considered — when the workspace has a solution, its projects; otherwise the workspace projects minus `excludeGlobs` and hidden folders such as `.ai/tmp`, so vendored samples and cached trees are never restored or analysed. At most 20 projects are restored in one pass; the rest are reported and can be continued with **Restore again**.

The Cleanup tab badge counts both kinds of cleanup: unused `PackageVersion` entries plus removable duplicates.

- Compares global CPM versions against every `PackageReference` in the workspace
- Groups unused entries by props file
- Shows **used but not defined** references and offers **Add definitions** (per row or all at once) when the version is already known — from `project.assets.json` or the reference itself. It writes the `<PackageVersion>` into the governing props file, removes a literal inline `Version` from the project, backs up every file, and restores the affected projects; rows without a concrete version (or with a conditional/property/pinned reference) stay visible with the reason instead of guessing. Packages used only by projects that do not use CPM stay listed as **Used without CPM — no definition needed**, so the used-vs-defined difference is always explainable, but no Add action is offered for them.
- Creates a timestamped backup of each props file before removing anything
- Removes all conditional groups for a package when the package is unused

![Cleanup](docs/images/screenshot-cleanup.png)

Use **Remove unused** after reviewing the list. This replaces the PowerShell `Remove-UnusedPackages.ps1` workflow with an in-editor report and confirmation.

### Toolchain

![Toolchain](docs/images/screenshot-toolchain.png)

The last tab reports the .NET SDK the extension will actually use, and lets you change it without leaving the editor.

- Selected SDK from `dotnet --version`, plus `NETCoreSdkVersion` as **MSBuild actually resolves it** (the authoritative value; a mismatch is flagged)
- SDK patch/out-of-support status from the official `dotnet sdk check` (cached for 10 minutes, and reported as unavailable when offline)
- The `global.json` pin and whether the selected SDK satisfies it
- Which `dotnet` host runs the commands (PATH, or the SDK the extension installed)
- Installed SDKs in a selector — pick one to pin it for this workspace, or **Automatic** to follow the project's `global.json`
- **Install `<version>`** when the pinned SDK is missing
- Per-issue cause + hint, with the raw `dotnet` output behind **Show output**
- **Repo tools** — every `.config/dotnet-tools.json` in the workspace, grouped by manifest, with each tool's command names, pinned version and the latest available version. **Update** bumps one tool at a time and then runs `dotnet tool restore` in that manifest's folder; a failed restore keeps the manifest change and says so. Deliberate pins (`rollForward: false`) are marked, malformed manifests and tools missing from the global packages folder are reported as toolchain issues, and there is no "update all". Hidden folders (the whole `.ai` tree, `.git`, …) and paths matching your `excludeGlobs` are skipped, so cached checkouts under `.ai/tmp` never appear
- **Re-check** and **Copy diagnostics** (the report includes the manifests, tool versions and restore state)

The same selector is available in *Settings → dotnet toolchain* and in a warning banner that appears above the package list whenever the toolchain cannot serve a restore.

---

<a id="activity-bar-and-background-checks"></a>
## Activity Bar and Background Checks

![NuGet sidebar and full-page workspace](docs/images/screenshot-sidebar.png)

- The NuGet entry is hidden in workspaces without a supported .NET project
- Clicking it opens the full-page workspace in an editor tab; the sidebar launcher remains available
- The icon badge shows the number of available updates; its tooltip also reports updates blocked by dependency conflicts
- Update checks run from the extension host **every 15 minutes** while the extension is active and the workspace contains a supported project, even when the page is closed
- Background scans and timers stop when the workspace has no supported project or the extension deactivates

---

## Project Tree

The collapsible project tree on the left of the main view lets you scope operations:

- **Check / uncheck** individual projects to include or exclude them from searches and batch operations
- **Selected/total project count** and target-framework metadata are shown in the tree header and rows
- Supports C# (`.csproj`), F# (`.fsproj`), and VB.NET (`.vbproj`) project files
- Projects discovered recursively from the workspace root, excluding `node_modules`, `bin`, `obj`

---

## Commands

Access these from the Command Palette (`Ctrl+Shift+P`):

| Command | ID | Description |
|---|---|---|
| **NuGet Package Manager for Visual Studio Code: Open Packages** | `nugetpackagemanager.open` | Open or reveal the full-page NuGet editor tab |
| **NuGet Package Manager for Visual Studio Code: Add Package** | `nugetpackagemanager.install` | Prompt for a package ID and open Browse with it pre-searched |
| **NuGet Package Manager for Visual Studio Code: Update Package** | `nugetpackagemanager.update` | Open the editor tab and switch to Updates |
| **NuGet Package Manager for Visual Studio Code: Remove Package** | `nugetpackagemanager.remove` | Open the editor tab and switch to Installed |
| **Settings** | `nugetpackagemanager.openSettings` | Open the NuGet Package Manager for Visual Studio Code settings view |
| **Report Problem** | `nugetpackagemanager.reportProblem` | Open a new GitHub issue |
| **Copy dotnet Toolchain Diagnostics** | `nugetpackagemanager.copyToolchainDiagnostics` | Copy the resolved SDK, `global.json` pin and per-project toolchain status to the clipboard (credentials redacted) |

---

## Configuration

Open VS Code Settings (`Ctrl+,`) and search for **NuGet Package Manager for Visual Studio Code**, or edit `settings.json` directly.

| Setting | Type | Default | Description |
|---|---|---|---|
| `nugetpackagemanager.sources` | `string[]` | `[nuget.org]` | List of NuGet feed URLs to search and update from. Each entry is a JSON string `{"name":"...","url":"..."}`. |
| `nugetpackagemanager.prerelease` | `boolean` | `false` | Include pre-release versions when checking for updates. |
| `nugetpackagemanager.skipRestore` | `boolean` | `false` | Skip the restore preview and compatibility check when installing/updating packages. |
| `nugetpackagemanager.enablePackageVersionInlineInfo` | `boolean` | `false` | Show inline gutter decorations in `.csproj` files with available update versions. |
| `nugetpackagemanager.statusBarLoadingIndicator` | `boolean` | `false` | Show a loading progress indicator in the VS Code status bar. |
| `nugetpackagemanager.logLevel` | `"DEBUG"` \| `"INFO"` \| `"WARN"` \| `"ERROR"` | `"INFO"` | Minimum log level written to the NuGet Package Manager for Visual Studio Code output channel. |
| `nugetpackagemanager.frameworkAlignedPackages` | `string[]` | `["Microsoft.Extensions.*", "Microsoft.AspNetCore.*", "Microsoft.EntityFrameworkCore.*", "Microsoft.Maui.*", "System.*"]` | Package patterns whose major version follows the target framework (net10.0 → 10.x). Keeps framework-scoped update suggestions on the matching major line. |
| `nugetpackagemanager.allowMajorVersionOverride` | `boolean` | `false` | Allow framework-aligned packages to be updated across their target framework's major version in multi-.NET-major workspaces. |
| `nugetpackagemanager.extraTargetFrameworks` | `string[]` | `[]` | Target frameworks added when MSBuild evaluation is unavailable or incomplete (for example `net11.0`). |
| `nugetpackagemanager.excludeGlobs` | `string[]` | `["**/bin/**", "**/obj/**", "**/TestResults/**", "**/packages/**", "**/.git/**"]` | Glob patterns excluded from project discovery. |
| `nugetpackagemanager.passwordScriptAllowlist` | `string[]` (machine scope) | `[]` | Directories from which password scripts may run. Workspace-provided script paths outside this list are refused; scripts also require a trusted workspace. |
| `nugetpackagemanager.enableTelemetry` | `boolean` | `false` | Opt in to anonymous OTLP telemetry (requires VS Code telemetry and `TELEMETRY_ADDRESS`). |
| `nugetpackagemanager.updateCheckConcurrency` | `number` | `8` | Number of packages whose latest version is checked concurrently in the Updates tab (1–32). |

> **Breaking rename:** this release uses only the `nugetpackagemanager.*` settings and commands. Settings from the previous `i-synergy-nugetpackagemanager.*` namespace are not migrated (old keys may appear as unknown settings in `settings.json`), and the old `nugetpackage.*` command IDs are no longer registered.

> **Security:** the extension declares `capabilities.untrustedWorkspaces.supported: false` and refuses password scripts unless the workspace is trusted. `%VAR%` expansion in a workspace `nuget.config` is deliberately not performed, so a repository cannot read your environment variables.

### Example `settings.json`

```jsonc
{
  "nugetpackagemanager.sources": [
    "{\"name\": \"nuget.org\", \"url\": \"https://api.nuget.org/v3/index.json\"}",
    "{\"name\": \"My Feed\",   \"url\": \"https://pkgs.dev.azure.com/my-org/_packaging/my-feed/nuget/v3/index.json\"}"
  ],
  "nugetpackagemanager.prerelease": false,
  "nugetpackagemanager.enablePackageVersionInlineInfo": true,
  "nugetpackagemanager.skipRestore": false,
  "nugetpackagemanager.logLevel": "INFO"
}
```

---

## Private Feed Authentication

NuGet Package Manager for Visual Studio Code supports private package feeds out of the box.

### NuGet.config (automatic)

The extension reads credentials stored in any `NuGet.config` file in your workspace or the global `%APPDATA%\NuGet\NuGet.Config`. If your feed credentials are already configured there, no extra setup is needed.

### Local folder feeds

Local folder sources are supported as well. A `nuget.config` source whose value is a directory is scanned recursively for `.nupkg` files; package metadata and versions come from the embedded `.nuspec`. Flat folders and the standard `package-id/version/*.nupkg` layout both work. Local sources have no vulnerability endpoint, so vulnerability results are empty for those packages.

```xml
<packageSources>
  <add key="Local packages" value="D:\LocalNuGetPackages" />
</packageSources>
```

### Azure Artifacts Credential Provider

Install the [Microsoft Artifacts Credential Provider](https://github.com/microsoft/artifacts-credprovider) and authenticate once via the .NET CLI:

```bash
dotnet restore --interactive
```

The credential provider handles token refresh automatically.

### Custom Password Script

For non-standard authentication flows, configure a script path per source. The script receives the feed URL as an argument and must print the password to stdout:

```jsonc
// settings.json
{
  "nugetpackagemanager.sources": [
    "{\"name\": \"Internal\", \"url\": \"https://my.internal.feed/v3/index.json\", \"passwordScriptPath\": \"/path/to/get-token.sh\"}"
  ]
}
```

---

<a id="central-package-management"></a>
<a id="central-package-management-cpm"></a>
## Central Package Management

NuGet Package Manager for Visual Studio Code has first-class support for [Central Package Management](https://learn.microsoft.com/en-us/nuget/consume-packages/central-package-management).

- **Auto-detection** — projects using `Directory.Packages.props` are detected and labelled in the project tree
- **Version source tracking** — each installed package shows whether its version comes from `project`, `central`, or `override`
- **Framework-scoped versions** — conditional `<ItemGroup Condition="...">` groups are evaluated per target framework, so the same package can show and update different versions for `net10.0` and `net11.0`
- **Property-based versions** — a version written as `$(FooBarVersion)` is resolved through MSBuild's object model instead of being read as literal text; updates keep the variable and edit the property where it is defined (see [Property-based versions](#property-based-versions))
- **Aligned updates** — for runtime-aligned packages (`Microsoft.Extensions.*`, `Microsoft.AspNetCore.*`, `Microsoft.EntityFrameworkCore.*`, `Microsoft.Maui.*`, `System.*`), the primary update stays on the row's target-framework major line. When the projects in scope target more than one .NET major, aligned rows are offered only versions on their own major line — previews of the next major included — in both Updates and the Installed up arrow. A single-major scope (for example every project `net8.0`) keeps the historical fallback to the overall latest, and non-aligned packages are never restricted. Enable `nugetpackagemanager.allowMajorVersionOverride` (or the **Settings** checkbox *Allow framework-aligned packages to cross their target framework's major version*) to restore the explicit cross-major action.
- **Consolidate** — understands CPM boundaries and applies consolidation correctly, scoped to the same framework group
- **Restore handling** — uses the correct `dotnet` invocation for CPM workspaces
- **Source mapping** — `<packageSourceMapping>` in `nuget.config` is honoured when looking up package versions

### Multi-framework version management

A `Directory.Packages.props` file can define several version lines for the same package:

```xml
<ItemGroup>
  <PackageVersion Include="Common.Library" Version="1.0.0" />
</ItemGroup>
<ItemGroup Condition="!$(TargetFramework.StartsWith('net11.0'))">
  <PackageVersion Include="Microsoft.Extensions.Logging" Version="10.0.13" />
</ItemGroup>
<ItemGroup Condition="$(TargetFramework.StartsWith('net11.0'))">
  <PackageVersion Include="Microsoft.Extensions.Logging" Version="11.0.0-rc.2.26504.105" />
</ItemGroup>
```

The extension evaluates each condition against the project's real target frameworks (using `dotnet msbuild -getProperty`), then:

1. shows one row per framework line in **Installed**, **Updates** and **Consolidate**;
2. labels negated groups distinctly (`not net11.0`) so positive and negated conditions do not collapse;
3. writes only inside the `ItemGroup` that produced the row;
4. batches all changes for a shared props file into a single read/write cycle.

Use the framework dropdown to focus on one base `.NET` line, **Shared** for unconditional versions, or **All frameworks**; platform TFMs (windows/android/ios) are grouped under their base `.NET` line. Selecting a `.NET` line excludes shared packages, so shared versions are updated in a separate run. **Update all TFMs** remains an explicit cross-framework action.

**Keeping aligned packages in their lane.** The projects *in scope* (the current selection, or the whole workspace when nothing is selected) decide whether lanes are enforced. When they target more than one .NET major, a framework-aligned row is offered only versions on its TFM's major line — a `net10.0` row is never offered `11.x`, not even a preview — in **Updates** and on the **Installed** up arrow, and the *latest overall* action is hidden. A **shared** (unconditional) row is capped at the lowest major among the projects that carry it, because one version must satisfy the most constrained framework. A scope with a single .NET major (for example every project `net8.0`) keeps the historical fallback: when the lane has no newer version, the overall latest is offered. Non-aligned packages are unaffected.

Enable `nugetpackagemanager.allowMajorVersionOverride` (or the **Settings** checkbox *Allow framework-aligned packages to cross their target framework's major version*) to intentionally cross a major boundary; it restores the *latest overall* action in Updates and the overall-latest target on the Installed arrow.

![Installed packages grouped per target framework](docs/images/screenshot-installed-frameworks.png)

![Updates with per-framework rows and the Update all TFMs action](docs/images/screenshot-updates-frameworks.png)

### Property-based versions

Versions are often centralised in an MSBuild property instead of a literal:

```xml
<!-- Directory.Build.props, an imported .props, the project file, or the props file itself -->
<PropertyGroup>
  <FooBarVersion>1.2.3</FooBarVersion>
</PropertyGroup>

<!-- Directory.Packages.props -->
<ItemGroup>
  <PackageVersion Include="Foo.Bar" Version="$(FooBarVersion)" />
</ItemGroup>
```

The extension asks MSBuild for the evaluated `PackageVersion` / `PackageReference` items (`dotnet msbuild -getItem:…`) instead of reading the XML text, so:

- **Installed**, **Updates**, **Consolidate** and **Vulnerabilities** compare `1.2.3` — a row never shows `$(FooBarVersion)` or reports a false `$(FooBarVersion) != 1.4.0`;
- conditional groups are evaluated **per target framework**, so a property-based version still produces one row per framework line;
- a non-CPM `<PackageReference Include="Foo.Bar" Version="$(FooBarVersion)" />` is resolved the same way;
- no restore is required, and evaluation only starts when a version actually contains `$(`.

Updating a package that uses a **whole-value** reference keeps the reference: the property definition is rewritten in the file that declares it — `Directory.Packages.props`, `Directory.Build.props`, an imported `.props`/`.targets`, or the project file. A property shared by several `PackageVersion` entries moves all of them together, which is the point of the variable. A **per-framework** update is the exception: it writes a literal version into that condition's `PackageVersion`, so the other framework lines do not move.

The extension falls back to a literal edit (leaving the property untouched) whenever the definition is not safely editable:

| Situation | Behaviour |
|---|---|
| `Version="1.0.$(Minor)"` — a property embedded in other text | literal version on that `PackageVersion` |
| A conditional `<FooBarVersion Condition="...">` | literal version |
| More than one definition of the property | literal version |
| The defining file is outside the workspace | literal version |
| Projects sharing the props file resolve the property differently | literal version |

Every file the update will touch — including the property file — is snapshotted before the first write, and a failed restore rolls it back with the rest of the transaction. Evaluations are cached per project and target framework and invalidated after a CPM write, so the next refresh sees the new value.

Because the tabs and the write path use the same evaluation, this works with the existing [multi-framework rows](#multi-framework-version-management), transactional batch updates, **Consolidate** and **Cleanup** without a separate code path.

---

## Inline Version Decorations

Enable `nugetpackagemanager.enablePackageVersionInlineInfo` to see available updates directly in your project files:

```xml
<PackageReference Include="Newtonsoft.Json" Version="12.0.3" />  ← 13.0.3 available
```

Decorations appear in the gutter next to `<PackageReference>` entries whenever a newer version exists on your configured sources. They are informational.

---

## Troubleshooting: SDK and Workload Errors

The extension runs `dotnet` **in the directory that owns the project's nearest `global.json`**, because that is where the `dotnet` host selects its SDK from. A project pinning `10.0.403` therefore restores with `10.0.403` even if a newer SDK is installed.

When something in the toolchain is wrong, the extension says so instead of showing raw MSBuild output:

- A banner above the package list appears when the selected SDK does not satisfy the `global.json` pin, the pinned SDK is missing, or a real `dotnet msbuild -getProperty` evaluation fails.
- When a selection cannot be applied, the preflight computes a **change plan** and shows it in one dialog:

- **Ordered steps** — every change is grouped into `Step 1`, `Step 2`, … by dependency depth, so a set that cannot go in at once can be applied across sessions: step 1 never needs anything a later step installs.
- **Direct references to update** — rows the Updates tab already knows, each at the exact version the conflict asks for.
- **`Directory.Packages.props` changes** — raised centrally in one write (then one restore) when every target framework agrees on the version.
- **Needs conditional `<PackageVersion>` groups** — when the preview set requires different versions per TFM (`Microsoft.AspNetCore.Identity.EntityFrameworkCore` is `10.0.14` for `net10.0` but `11.0.0-rc.3…` for `net11.0`), a single unconditional version cannot satisfy both, so nothing is written and the dialog names each TFM and version.
- **Requirements without a resolvable version** — listed so they can be pinned by hand.

If the plan contains conditional or unresolved items, the update stops before writing anything. Otherwise it applies the central raises, includes the direct updates and re-runs the preflight. Requirements come from the package's dependency group for each project's target framework, and the check follows the closure: if a raised sibling itself requires a newer package, that requirement is part of the plan too (bounded to 250 inspected packages). The conclusion therefore matches what `dotnet restore` would enforce, not just the first level.

This is the normal shape of a coordinated preview release: the new package versions require their siblings at the same preview version, and Central Package Management still pins the previous one.

A failed update or restore shows the **cause**, a suggested fix, and a collapsed **Show output** section with the raw diagnostics. A promoted vulnerability audit (`NU1900`–`NU1905` in `WarningsAsErrors`) is reported as such — with the affected packages, severity and an **Open advisory** action — instead of being described as a version conflict.
- Version conflicts (`NU1107`, `NU1605`, `NU1608`) carry their dependency chains and a **Pin `<Package>` to `<version>`** action: the suggested version is written to the `Directory.Packages.props` group (CPM) or the project's `PackageReference`, then restored through the same job, with the outcome reported in the card.
- **Copy diagnostics** (in the banner, in the error card, and in *Settings → dotnet toolchain*) copies a redacted report: selected SDK, pin, nearest `global.json`, per-project working directory, `dotnet --list-sdks` and `dotnet --info`. The same report is written to the *NuGet Package Manager for Visual Studio Code* output channel, and is available from the Command Palette as **Copy dotnet Toolchain Diagnostics**.

The most common case is a **workload manifest conflict**, which looks like this:

```
error MSB4242: SDK Resolver Failure: ... WorkloadManifestCompositionException:
Workload pack 'Microsoft.NET.Runtime.Emscripten.Node.net10' in manifest
'microsoft.net.workload.emscripten.net10' conflicts with manifest
'microsoft.net.workload.emscripten.current'
```

That is a machine-level SDK problem, not a package problem: two installed manifests declare the same workload pack at different versions, so every SDK resolution fails before restore starts.

The Toolchain tab offers **Update workloads** and **Repair workloads** for this issue, which run `dotnet workload update` / `dotnet workload repair` for the selected SDK and show the raw output. On MSI-based .NET installs these commands usually need an elevated terminal; the extension says so when it detects an access-denied failure.

If the conflict mentions a band you no longer have installed, the hint names the left-over folder and the tab lists it under **left-over manifest bands (no installed SDK)**. `sdk-manifests\<band>` entries are not removed when an SDK is uninstalled, and neither `workload update` nor `repair` cleans them up — a newer SDK still composes them, which is enough to break every restore. **Copy cleanup command** puts an elevated `Rename-Item` (rename, not delete, so it is reversible) on the clipboard; run it, then press **Re-check**.

Only stable band folders (`10.0.100`, `9.0.100`, …) are reported. Prerelease bands such as `11.0.100-rc.2` are routinely installed by Visual Studio and referenced by active workloads, so they are deliberately left out of the list.

### Choosing a different SDK

The Toolchain tab, the toolchain banner and *Settings → dotnet toolchain* show an **SDK** selector listing every SDK found by `dotnet --list-sdks` plus any SDK the extension installed itself.

Picking a version writes it into the workspace's `global.json` — the file `dotnet` itself reads — so the pin is versioned with the repository instead of living in `settings.json`. The edit is surgical (comments, key order and unrelated sections survive) and keeps the rest of the file consistent with the pin:

- `sdk.version` is the exact installed SDK, and `sdk.rollForward` is set to `disable` so the build uses that SDK rather than a newer patch.
- `sdk.allowPrerelease` is set to `true` when the chosen SDK is a prerelease (otherwise the pin can never resolve).
- `sdk.workloadVersion` is removed when it pins a workload set for a **different feature band** — a `10.0.400` workload set under an `11.0.100` SDK is inconsistent by construction.
- `tools.dotnet` is kept in step with the pinned SDK.

When the workspace has no `global.json`, it is created with Microsoft's template (`dotnet new globaljson --sdk-version <v> --roll-forward disable`); an existing file is never handed to the template, since that would drop sections such as `tools` and `test`.

### Installing the pinned SDK

When `global.json` pins an SDK that is not installed, the selector offers **Install `<version>`**. After you confirm, the extension downloads Microsoft's official `dotnet-install` script (`https://dot.net/v1/dotnet-install.<ps1|sh>`), installs that SDK under your user profile (`~/.dotnet`), pins it in `global.json`, and re-runs the health check. The action requires a trusted workspace and is the only place the extension executes downloaded code; credentials in the session are never sent with it.

---

## Contributing

Contributions are welcome — bug reports, feature requests, documentation improvements, and pull requests.

### Reporting Issues

Please use the [GitHub Issues](https://github.com/I-Synergy/NugetPackageManager/issues) tracker. Include:
- VS Code version
- Extension version
- Steps to reproduce
- Relevant output from the **NuGet Package Manager for Visual Studio Code** output channel (set `logLevel` to `DEBUG`)

### Development Setup

**Prerequisites:** Node.js 19+, npm, and exactly **.NET SDK 11.0.101** — `global.json` pins it with `rollForward: disable`, so no other SDK version will build this repository. The `NugetPackageManager.Core*` projects still target `net10.0`; their tests roll forward to the .NET 11 runtime that ships with the SDK, so no separate .NET 10 runtime is needed.

```bash
# 1. Clone the repository
git clone https://github.com/I-Synergy/NugetPackageManager.git
cd NugetPackageManager

# 2. Install dependencies
npm install

# 3. Build the extension bundles
npm run esbuild

# 4. Publish the .NET sidecar to dist/core
npm run build:core

# 5. Start the UI dev server (browser, no VS Code needed)
npm run dev
```

### Running & Debugging

Press **F5** in VS Code to launch a new Extension Development Host window with the extension loaded. The host reloads automatically after `npm run esbuild`.

To iterate on the UI without a full VS Code instance, use the **Run Mock Extension (Browser)** launch configuration. It builds the web bundle and starts the dev server at `http://localhost:3729`, loading the UI with realistic mock NuGet data (packages, projects, vulnerabilities, etc.) injected via `tools/mock-api.js`. No `.csproj` files or dotnet CLI required.

Alternatively, run it directly from the terminal:

```bash
npm run dev
```

### Code Style

```bash
npm run lint          # Check for lint errors (ESLint 9)
npm run lint:fix      # Auto-fix fixable issues
npm run typecheck     # tsc over src and the TS test project
dotnet build NugetPackageManager.slnx -c Release   # C# core
```

- **TypeScript strict mode** — `any` is a warning, avoid it
- **C#** — `net10.0`, nullable enabled, warnings are errors, analyzers on (`Directory.Build.props`)
- Unused variables: prefix with `_` to suppress the warning
- CSS in Lit components uses the `css` tagged template literal and VS Code CSS variables (`--vscode-*`)
- All written content in English: code comments, commit messages, JSDoc, documentation

### Running Tests

```bash
npm test              # Full test suite (VSCode Test CLI + Mocha)
npm run test-compile  # Compile tests to out/ (required before npm test)
npm run test:e2e      # End-to-end: real sidecar + real dotnet against a fixture project
```

TypeScript tests live in `tests/NugetPackageManager.VSCode.Tests/**/*.test.ts`, mirroring the
`src/NugetPackageManager.VSCode.*` layout; C# tests are the MSTest projects under
`tests/NugetPackageManager.Core*.Tests`. The TypeScript runner opens a headless VS Code Extension
Host; `dotnet test NugetPackageManager.slnx` runs the C# suites.

### Quality Gate

The same checks run locally and in CI (`.github/workflows/ci.yml`):

```bash
npm run quality            # bundles, lint (ESLint + SonarJS), typecheck, C# build + tests, TS tests, npm audit
npm run quality:coverage   # same, and writes coverage/lcov.info for SonarCloud
```

`npm run quality` must pass before a commit is pushed. The gate treats correctness and
security findings from `eslint-plugin-sonarjs` as errors and reports known
maintainability debt (complexity, nesting, regex cost) as warnings. The workflow also
runs a SonarQube Cloud scan and waits for the server-side quality gate
(`sonar.qualitygate.wait=true`) when the `SONAR_TOKEN` repository secret is configured;
without it, the scan step is skipped with a warning.


### Updating Screenshots

After UI changes, regenerate the screenshots and animated GIF automatically:

```bash
npm run esbuild          # Rebuild bundles first
npm run docs             # Generates docs/images/*.png and docs/images/demo.gif
```

The script (`tools/generate-docs.mjs`) starts a local HTTP server, loads the UI with mock data in a headless Chromium browser via Playwright, captures each tab, and assembles the animated GIF.

### Building a .vsix Package

```bash
npm run package
# → releases/nugetpackagemanager-x.x.x.vsix
```

### Releasing

Versions are automatic — do not bump `package.json` by hand. A push to `main`
runs `.github/workflows/release.yml`. It publishes only when something users install
changed since the last release: a file in its `SHIPPED_PATHS` list, an npm package in the
bundle or a NuGet package of the sidecar. Documents, tests, workflows and development
packages wait for the next real release (`tools/release-needed.mjs`). It derives `YYYY.1MMdd.1HHmm` from the UTC
build time (the same scheme as the AI repo), sets it for the build only, runs the
quality gate, publishes the same `.vsix` to the **VS Code Marketplace** and to
**Open VSX** (GitHub trusted publishing, no stored token), and creates a tag (no `v`
prefix) plus a GitHub Release with generated notes. `main` is never modified and no
changelog or release-notes file is committed. See [`docs/publishing.md`](docs/publishing.md).

### Pull Request Guidelines

1. Fork the repository and create a feature branch from `main`
2. Make your changes — small, focused PRs are easier to review
3. Add or update tests for changed behaviour
4. Run `npm run quality` — it must pass
5. Write a clear PR description explaining the **why**, not just the **what**
6. Reference any related issues with `Closes #123`

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/):
`feat:`, `fix:`, `refactor:`, `chore:`, `docs:`, `test:`, `perf:`

### AI Agent Roster

AI-assisted work in this repository is orchestrated from `AGENTS.md` and delegated to the agents in
`.ai/agents/` (mirrored into `.claude/agents`, `.github/agents` and `.reasonix/agents`):

| Agent | Use for |
|---|---|
| `architect` | Feature design, pattern selection, component boundaries, architecture analysis |
| `designer` | Visual design — colour, typography, spacing, branding, design tokens, contrast |
| `reviewer` | Code quality, TypeScript/Lit and C# review, security review, architecture audit |
| `security` | Blast-radius and exposure analysis, threat modelling, OWASP review, dependency and secret audits |
| `tester` | Mocha/Sinon and MSTest test design, integration strategy |
| `developer` | TypeScript and C# implementation — host, RPC, core handlers, adapters, refactoring, builds |
| `ui-developer` | Lit components, layouts, CSS, UX patterns |
| `ui-tester` | Playwright E2E tests, accessibility checks, visual regression |
| `writer` | READMEs, CHANGELOG, ADRs, technical prose |

---

## Architecture

The extension has two isolated contexts that communicate via a typed RPC layer over `postMessage`, and delegates the NuGet domain to a .NET sidecar process:

```
┌─────────────────────────────────────────────┐   ┌──────────────────────────────────────────────┐
│  VS Code Extension Host  (Node.js)           │   │  Webview  (Browser / Lit)                    │
│                                             │   │                                              │
│  src/NugetPackageManager.VSCode.Host/       │   │  src/NugetPackageManager.VSCode.Webview/     │
│  extension.ts, host-api.ts, utilities/      │◄──►│  main.ts  →  packages-view                    │
│  nuget/  (core-process, core-client)        │   │  components/*  (@state, @property)           │
└─────────────────────────────────────────────┘   └──────────────────────────────────────────────┘
         postMessage RPC: { type, id, method, params } / { type, id, result }
                    │
                    │ sidecar JSON-RPC over stdio
                    ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│  .NET core  (dist/core, net10.0) — src/NugetPackageManager.Core*                            │
│  Core: protocol + handlers      Core.NuGet: source client, config, advisories               │
│  Core.Workspace: csproj model, CPM resolution, target frameworks, dependency graph          │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Key design decisions:**

- **Typed RPC** — `HostAPI` interface in `src/NugetPackageManager.VSCode.Common/rpc/types.ts` is the single source of truth for all IPC. Every method returns `Result<T>` (a discriminated union), so error paths are always explicit.
- **.NET sidecar** — NuGet access, the project model, CPM resolution, dependency analysis and toolchain detection live in C# (`NugetPackageManager.slnx`) and are reached over a stdio JSON protocol. A missing or failing core surfaces as a structured error, never a crashed host.
- **MSBuild-evaluated versions** — `dotnet msbuild -getItem:PackageVersion` supplies effective package versions, and `dotnet msbuild -pp` maps a property definition to the file that really declares it. Both live in `Core.Workspace/Cpm/` (`CpmEvaluator`, `CpmPropertyLocator`), are cached in the sidecar, and the write path snapshots a property file alongside `Directory.Packages.props`.
- **Marketplace-style full-page UI** — the entire interface opens in an editor tab with framework-grouped cards, a sidebar launcher and VS Code theme-aware surfaces.
- **Lit web components** — built with LitElement + native HTML elements styled via VS Code CSS variables. No frameworks, no heavy dependencies in the webview bundle.
- **Dual bundle + sidecar** — esbuild produces two bundles, `dist/extension.js` (Node.js CommonJS for the host) and `dist/web.js` (ESM for the webview); `npm run build:core` publishes the C# sidecar to `dist/core`.
- **One solution, both languages** — `NugetPackageManager.slnx` lists the TypeScript entry points and configs under `/TypeScript*/` solution folders so Visual Studio shows both halves; those are solution items, and `dotnet build` ignores them.

**Source layout:**

```
src/
├── NugetPackageManager.Core/            # .NET sidecar entry point, protocol, handlers
├── NugetPackageManager.Core.NuGet/      # NuGet source client, nuget.config, advisories
├── NugetPackageManager.Core.Workspace/  # csproj model, CPM + property evaluation, target frameworks, dependencies
├── NugetPackageManager.VSCode.Common/   # Shared between host and web (RPC protocol, types)
│   └── rpc/                             # RpcHost, RpcClient, types, Result<T>
├── NugetPackageManager.VSCode.Host/     # Extension host (Node.js context)
│   ├── extension.ts                     # Activation, full-page WebviewPanel, activity-bar launcher
│   ├── host-api.ts                      # HostAPI implementation
│   ├── nuget/                           # Core bridge (core-process, core-client), source adapters
│   └── utilities/                       # CPM adapters, task executor, jobs, SDK, decorator
└── NugetPackageManager.VSCode.Webview/  # Webview UI (browser context)
    ├── main.ts                          # Root element, routing
    ├── components/                      # LitElement components (packages-view, updates-view, …)
    ├── styles/                          # Shared CSS (VS Code variables, codicons, scrollbars)
    └── registrations.ts                 # Module-level singletons (hostApi, router, configuration)

tests/
├── NugetPackageManager.VSCode.Tests/    # TypeScript tests (Mocha + Sinon)
├── NugetPackageManager.Core.Tests/      # MSTest — sidecar protocol and handlers
├── NugetPackageManager.Core.NuGet.Tests/
├── NugetPackageManager.Core.Workspace.Tests/
└── NugetPackageManager.TestUtilities/   # Shared C# test helpers (TestPaths, TemporaryDirectory)
    └── Fixtures/                        # MSBuild/CPM fixtures evaluated at runtime
```

---

## Performance and Memory

The NuGet domain was moved out of the extension host into the .NET sidecar on purpose: the host
keeps only what the VS Code API requires (activation, webview, commands, spawning, progress,
cancellation), and everything that parses or resolves runs in C#. This section records what that
trade measured, rather than asserting that "C# is faster".

Both implementations were benchmarked against each other before the TypeScript code was deleted —
`CpmResolver` (TypeScript, commit `389efd0`) versus `CpmPropsReader` (C#, commit `db15414`) — on
identical inputs, with all 13 CPM fixtures producing identical output.

### Reading `Directory.Packages.props`

| Workload | TypeScript in the host | C# in the core | C# end-to-end (through the sidecar) |
|---|---|---|---|
| 1,000 packages / 128.5 KiB props file | 24.1 ms | 4.2 ms | **2.3 ms** |
| Typical 3-package fixture | 0.160 ms | 0.094 ms | 0.25 ms |
| Transient heap per parse (large file) | 922 KiB | 230 KiB host + 933 KiB core | — |
| Retained memory per parsed map | ~127 KiB | ~1 KiB | — |

### Sidecar footprint

| State | Resident memory |
|---|---|
| Idle after start | 28.3 MiB |
| After 50 reads of the large file | 51.1 MiB |
| After a 200-read burst (peak / settled) | 59.8 MiB / ~50.5 MiB |
| After 50 reads of a 3-package file | 45.6 MiB |

The footprint plateaus rather than growing without bound, and it does **not** scale with the size
of the props file — the cost is the .NET process plus per-request garbage, not the parsed document.

### What this means in practice

- **Large projects get faster.** Reading a 1,000-package props file is roughly 10× faster
  end-to-end, and the extension host no longer builds DOM trees or blocks on the parse.
- **Small projects are at parity.** A 3-package file takes 0.25 ms through the sidecar versus
  0.16 ms in-process; the round trip is the floor, and no user can perceive the difference.
- **Total allocation is unchanged.** About 1.1 MiB is allocated per parse in both designs. The port
  moved the work between processes; it did not remove it.
- **Memory went up, not down.** The extension gains a second process at ~28 MiB idle and
  ~45–60 MiB under load, while the host pays ~4× less garbage per parse.
- **The first call in a session pays the start.** The sidecar announces readiness in ~0.1 s, after
  which calls are warm. It is stopped when the extension deactivates.
- **Version resolution** (`ResolveVersions`, 1,000 packages × 2 frameworks) is 1.4× faster in C#
  (18.7 ms vs 25.9 ms) but allocates substantially more per call (44.4 MiB vs 0.8 MiB); that
  allocation is tracked as a follow-up.

### Packaging

The sidecar ships as a **framework-dependent .NET 10 build** (~4.9 MB, 23 files) and is launched with
the `dotnet` already on `PATH`, so one VSIX serves every OS and architecture. `PublishReadyToRun`
was measured at 2.5× the size with **no** startup gain (67 ms either way), and a trimmed,
self-contained build does not start at all because the protocol relies on reflection-based
`System.Text.Json`. Neither is shipped.

### How these numbers were produced

Three interleaved paired rounds of 5 warm-up plus 30 measured iterations, medians reported, on
Windows 11 arm64 with Node.js 26.12.1 and .NET SDK 11.0.100-rc.3 (the core runs on runtime 8.0.33).
The large workload is synthetic and deliberately larger than a typical `Directory.Packages.props`;
the real fixture is reported alongside it for exactly that reason. These are single-machine
relative measurements — treat the deltas as engineering evidence, not portable absolutes. The full
report, including the parity comparison and method: [`.ai/completed/memory-cpm-ts-vs-cs.md`](.ai/completed/memory-cpm-ts-vs-cs.md).

---

## Credits

NuGet Package Manager for Visual Studio Code builds on the work of:

- [nuget-workbench](https://github.com/nuget-workbench/nuget-workbench-vscode) - the original vscode extension from which we forked
- [pcislo/vscode-nuget-gallery](https://github.com/pcislo/vscode-nuget-gallery) by [Patryk Cislo](https://github.com/pcislo) — the original extension this project descends from
- [shis91/vscode-nuget-gallery](https://github.com/shis91/vscode-nuget-gallery) by [shis91](https://github.com/shis91) — major feature additions including CPM, authentication, and test infrastructure

---

## License

[MIT](LICENSE)

<!-- BEGIN standards-status -->
## Standards Compatibility

Engineering artifacts produced by this repository correspond to published standards, and their status
is computed from validator runs rather than asserted. The full view — what is produced, what is
aligned in practice only, and what stays outside a code repository's reach — is in
[`COMPLIANCE.md`](COMPLIANCE.md).

| Compatibility | Meaning | Standards |
|---|---|---|
| **Evidence** | An artifact a certification auditor can sample directly | *(none)* |
| **Aligned** | Engineering practice follows the standard's model; no audit artifact is produced | ISO/IEC/IEEE 29119-3:2021, ISO/IEC 25010:2023 |
| **Organizational** | Certifiable only at organization level; this repository supplies nothing for it | ISO/IEC 27001, ISO/IEC 27701 / ISO/IEC 27017 / ISO/IEC 27018, ISO 9001, ISO/IEC 15504 / ISO/IEC 33001, IEC 62304, ISO/IEC 42001 |

**This is not a certification and it asserts no conformity with any standard.** Certification is
issued by an accredited third-party body after auditing an organizational management system; it
cannot be established by a code repository.

<!-- standards-status: source=.ai/reference/standards.md generated=2026-11-01 revision=389efd0 validators=none -->
<!-- END standards-status -->
