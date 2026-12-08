import * as vscode from "vscode";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  HostAPI,
  CacheControl,
  GetProjectsResponse,
  GetPackagesRequest,
  GetPackagesResponse,
  GetPackageRequest,
  GetPackageResponse,
  GetPackageDetailsRequest,
  GetPackageDetailsResponse,
  GetPackageFrameworksRequest,
  GetPackageFrameworksResponse,
  UpdateProjectRequest,
  UpdateProjectResponse,
  GetConfigurationResponse,
  UpdateConfigurationRequest,
  OpenUrlRequest,
  UpdateStatusBarRequest,
  GetOutdatedPackagesRequest,
  GetOutdatedPackagesResponse,
  BatchUpdateRequest,
  BatchUpdateResponse,
  BatchUpdateConflict,
  CheckBatchUpdateResponse,
  JobRequest,
  GetJobResponse,
  StartJobResponse,
  RestoreProjectsRequest,
  UpdateBadgeRequest,
  GetInconsistentPackagesRequest,
  GetInconsistentPackagesResponse,
  ConsolidateRequest,
  CleanupReport,
  MissingDefinitionReason,
  AddMissingDefinitionsRequest,
  AddMissingDefinitionsResponse,
  CleanupUnusedRequest,
  CleanupUnusedResponse,
  GetVulnerablePackagesRequest,
  GetVulnerablePackagesResponse,
  ShowConfirmationRequest,
  ShowConfirmationResponse,
  GetOperationProgressRequest,
  GetOperationProgressResponse,
  GetOutdatedScanProgressRequest,
  GetOutdatedScanProgressResponse,
  GetToolchainHealthRequest,
  GetToolchainHealthResponse,
  RunToolchainDiagnosticsRequest,
  RunToolchainDiagnosticsResponse,
  SetWorkspaceSdkRequest,
  SetWorkspaceSdkResponse,
  InstallSdkRequest,
  InstallSdkResponse,
  RunWorkloadCommandRequest,
  RunWorkloadCommandResponse,
  GetDependencyIssuesRequest,
  GetDependencyIssuesResponse,
  FixRestoreConflictRequest,
  FixRestoreConflictResponse,
  UpdateCentralVersionsRequest,
  UpdateCentralVersionsResponse,
  DependencyIssue,
  RestoreConflictInfo,
  ToolchainHealth,
  GetLocalToolsRequest,
  GetLocalToolsResponse,
  UpdateLocalToolRequest,
  UpdateLocalToolResponse,
  LocalToolManifest,
} from "@/common/rpc/types";
import type { Result } from "@/common/rpc/result";
import { ok, fail, CANCELLED_ERROR } from "@/common/rpc/result";
import CpmReader, { type CpmFrameworkEntry, type CpmPackageMap } from "./utilities/cpm-reader";
import CpmWriter, { type CpmVersionChange } from "./utilities/cpm-writer";
import { findPathOutsideWorkspaceAsync } from "./utilities/workspace-path";
import {
  parseAssetsGraph,
  resolutionFrameworks,
  selectParentReferences,
  targetMatchesTfms,
  type AssetsFile,
  type AssetsProjectGraph,
  type ParentReference,
  type ProjectGraphEntry,
  type RowConstraintScope,
} from "./utilities/assets-graph";
import { compareVersions, isVersionInRange, satisfiesVersionRange } from "./utilities/version";
import { isValidNuGetVersion, isValidPackageId } from "./utilities/nuget-identifier";
import nugetApiFactory, { ReadProxyUrl } from "./nuget/api-factory";
import coreProcess from "./nuget/core-process";
import type { CoreProgress } from "./nuget/core-client";
import { SetUpdateBadge } from "./view-badge";
import NuGetConfigResolver from "./utilities/nuget-config-resolver";
import TaskExecutor, { CreateDotnetOptions, DotnetError } from "./utilities/task-executor";
import { ClassifyDotnetFailureAsync, type DotnetFailure } from "./utilities/dotnet-failure";
import {
  BuildToolchainDiagnosticsAsync,
  ProbeToolchainAsync,
  type ToolchainLocalToolProbe,
} from "./utilities/toolchain-health";
import {
  BuildLocalToolProbeSlice,
  ReadLocalToolsAsync,
  UpdateLocalToolAsync,
} from "./utilities/local-tools";
import { GetSdkInstallRoot } from "./utilities/sdk-locations";
import { applyExcludeGlobs } from "./utilities/workspace-exclusions";
import {
  IsValidSdkVersion as IsValidGlobalJsonSdkVersion,
  UpdateGlobalJsonSdkVersionAsync,
  WriteGlobalJsonSdkVersionAsync,
} from "./utilities/global-json";
import { InstallSdkAsync, IsValidSdkVersion, SdkInstallError } from "./utilities/sdk-install";
import { ResolveDotnetCommand, ResolveDotnetContext, ResolveWorkingDirectory } from "./utilities/dotnet-context";
import { RunWorkloadCommandAsync } from "./utilities/workload-commands";
import { ScopeProjectFiles } from "./utilities/project-scope";
import { ApplyConditionalPackageVersions } from "./utilities/cpm-conditional";
import {
  AddUnconditionalPackageVersions,
  InspectPackageReference,
  RemoveInlinePackageVersion,
  type PackageVersionEntry,
} from "./utilities/cpm-definitions";
import StatusBarUtils from "./utilities/status-bar-utils";
import { Logger } from "@/common/logger";
import { getConfiguration, getSetting } from "@/common/configuration";
import { BuildScanCacheKey, CurrentScanCacheEpoch, InvalidateScanCache, ScanCacheStore } from "./scan-cache";
import { isCancellation } from "./utilities/cancellation";
import { ScanProgress } from "./utilities/scan-progress";
import { workspaceSnapshot, type ParseBatchResult } from "./utilities/workspace-snapshot";
import { outdatedScans, type ScanReporter } from "./utilities/outdated-scan-coordinator";
import { OperationJobs, type JobReporter } from "./utilities/operation-jobs";
import { AxiosError } from "axios";

/**
 * A package version changed: every cached view of the workspace is stale.
 *
 * Kept in one place so no mutation path can forget one of the three: the parsed-workspace
 * snapshot, the coordinator's memo and the scan persisted in `workspaceState`. Forgetting the last
 * two is what repainted the pre-update Updates list after a successful batch update.
 */
function invalidateAfterMutation(): void {
  workspaceSnapshot.invalidate();
  outdatedScans.Invalidate();
  InvalidateScanCache();
}

/**
 * Parses a .sln or .slnx file and returns the absolute paths of all project files it references.
 * Returns null if the file cannot be read or parsed.
 */
/** Flattens an SDK install failure into one line: message plus script output. */
interface CentralUpdatePlan {
  Applied: string[];
  Skipped: string[];
  Changes: CpmVersionChange[];
  Conditional: Array<{ PackageId: string; Version: string; Condition: string }>;
}

/** Splits the requested raises into unconditional, conditional and ignored ones. */
function PlanCentralUpdates(
  updates: UpdateCentralVersionsRequest["Updates"],
  defined: Set<string>
): CentralUpdatePlan {
  const plan: CentralUpdatePlan = { Applied: [], Skipped: [], Changes: [], Conditional: [] };
  for (const update of updates) {
    if (!isValidPackageId(update.PackageId) || !isValidNuGetVersion(update.Version)) {
      plan.Skipped.push(update.PackageId);
      continue;
    }
    if (update.Condition) {
      // Per-TFM requirement: written into its own conditional group, even when
      // no unconditional entry exists.
      plan.Conditional.push({
        PackageId: update.PackageId,
        Version: update.Version,
        Condition: update.Condition,
      });
      plan.Applied.push(update.PackageId);
      continue;
    }
    const definedId = [...defined].find((id) => id.toLowerCase() === update.PackageId.toLowerCase());
    if (!definedId) {
      // Transitive requirement without a PackageVersion entry: NuGet resolves
      // it on its own, nothing to raise.
      plan.Skipped.push(update.PackageId);
      continue;
    }
    plan.Changes.push({ packageId: definedId, version: update.Version, scope: "all" });
    plan.Applied.push(update.PackageId);
  }
  return plan;
}

async function WriteCentralVersionsAsync(
  propsFile: string,
  plan: CentralUpdatePlan,
  projectPaths: string[],
  workspaceRoots: string[]
): Promise<void> {
  if (plan.Changes.length > 0) {
    await CpmWriter.UpdateCpmVersionsAsync(propsFile, plan.Changes, projectPaths, workspaceRoots);
  }
  if (plan.Conditional.length === 0) return;

  const before = await fs.readFile(propsFile, "utf8");
  const written = ApplyConditionalPackageVersions(before, plan.Conditional, {
    // Two PackageVersion items for one package (unconditional + conditional)
    // make NuGet use the unconditional one, so it has to be replaced.
    ReplaceUnconditional: [...new Set(plan.Conditional.map((entry) => entry.PackageId))],
  });
  if (written.Changed) {
    await fs.writeFile(propsFile, written.Content, "utf8");
  }
  if (written.CreatedGroups.length > 0) {
    Logger.info(`updateCentralVersions: created conditional group(s) ${written.CreatedGroups.join(", ")}`);
  }
}

/** Flattens an SDK install failure into one line: message plus script output. */
function DescribeSdkInstallFailure(err: unknown): string {
  if (err instanceof SdkInstallError) {
    return [err.message, err.output].filter(Boolean).join(" ");
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

async function parseSolutionProjectPathsAsync(slnPath: string): Promise<string[] | null> {
  try {
    const content = await fs.readFile(slnPath, "utf-8");
    const slnDir = path.dirname(slnPath);
    const projectPaths: string[] = [];
    const ext = path.extname(slnPath).toLowerCase();

    if (ext === ".slnx") {
      // .slnx is XML: <Project Path="relative/path/to/Project.csproj" />
      const re = /<Project\s[^>]*\bPath="([^"]+\.(?:csproj|fsproj|vbproj))"/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(content)) !== null) {
        const rel = m[1]!.replace(/\\/g, path.sep);
        projectPaths.push(path.resolve(slnDir, rel));
      }
    } else {
      // .sln text format: Project("...") = "Name", "relative\path.csproj", "{GUID}"
      const re = /^Project\([^)]+\)\s*=\s*"[^"]+",\s*"([^"]+\.(?:csproj|fsproj|vbproj))"/gm;
      let m: RegExpExecArray | null;
      while ((m = re.exec(content)) !== null) {
        const rel = m[1]!.replace(/\\/g, path.sep);
        projectPaths.push(path.resolve(slnDir, rel));
      }
    }

    return projectPaths;
  } catch {
    return null;
  }
}

const DEFAULT_FRAMEWORK_ALIGNED_PATTERNS = [
  "Microsoft.Extensions.*",
  "Microsoft.AspNetCore.*",
  "Microsoft.EntityFrameworkCore.*",
  "Microsoft.Maui.*",
  "System.*",
];

function getCpmSettings(): {
  alignedPatterns: string[];
  extraTargetFrameworks: string[];
  excludeGlobs: string[];
  allowMajorOverride: boolean;
} {
  return {
    alignedPatterns: getSetting<string[]>("frameworkAlignedPackages", DEFAULT_FRAMEWORK_ALIGNED_PATTERNS),
    extraTargetFrameworks: getSetting<string[]>("extraTargetFrameworks", []),
    excludeGlobs: getSetting<string[]>("excludeGlobs", []),
    allowMajorOverride: getSetting<boolean>("allowMajorVersionOverride", false),
  };
}

function matchesPackagePattern(pattern: string, packageId: string): boolean {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, String.raw`\$&`)
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(packageId);
}

function isFrameworkAlignedPackage(packageId: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesPackagePattern(pattern, packageId));
}

/**
 * Cap for one whole-workspace parse. A cold 400+ project workspace parses for minutes, and the
 * stall guard below - not this cap - is what detects a sidecar that stopped working.
 */
const PROJECT_PARSE_TIMEOUT_MS = 15 * 60_000;
/** How long the core may go without reporting a parsed project before the call is failed. */
const PROJECT_PARSE_STALL_TIMEOUT_MS = 120_000;

/**
 * Parses projects through the .NET core, which owns csproj reading, CPM resolution and
 * target-framework evaluation. Discovery stays here: which files belong to the workspace is a
 * VS Code question, and duplicating that globbing in the core would drift.
 *
 * This is one request for the whole list: the core streams `progress` lines per parsed project,
 * so a large workspace needs neither chunking nor a short flat deadline.
 */
async function parseProjectsAsync(
  projectPaths: string[],
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void
): Promise<Project[]> {
  if (projectPaths.length === 0) {
    return [];
  }

  return coreProcess.CallAsync<Project[]>(
    "getProjects",
    {
      projectPaths,
      extraTargetFrameworks: getCpmSettings().extraTargetFrameworks,
      reportProgress: true,
    },
    signal,
    {
      timeoutMs: PROJECT_PARSE_TIMEOUT_MS,
      stallTimeoutMs: PROJECT_PARSE_STALL_TIMEOUT_MS,
      ...(onProgress !== undefined && {
        onProgress: (progress: CoreProgress) => onProgress(progress.completed, progress.total),
      }),
    }
  );
}

async function parseProjectAsync(projectPath: string, signal?: AbortSignal): Promise<Project> {
  const projects = await parseProjectsAsync([projectPath], signal);
  const project = projects[0];
  if (!project) {
    throw new Error(`The .NET core returned no project model for ${projectPath}`);
  }

  return project;
}

/**
 * Project discovery for the shared workspace snapshot.
 *
 * Discovery stays host-side: which files belong to the workspace is a VS Code question
 * (workspace globbing plus the configured exclude globs), and duplicating it in the core would
 * drift. The solution restriction is applied afterwards, by the callers that need it.
 */
async function discoverWorkspaceProjectFilesAsync(): Promise<string[]> {
  const settings = getCpmSettings();
  const files = await vscode.workspace.findFiles(
    "**/*.{csproj,fsproj,vbproj}",
    "**/node_modules/**"
  );
  return applyExcludeGlobs(files, settings.excludeGlobs).map((file) => file.fsPath);
}

/**
 * The parse the snapshot runs: one `getProjects` call for the whole discovered list, with the
 * core's own progress forwarded to the snapshot's listeners.
 *
 * `failedPaths` is still reported - it is "discovered minus parsed" - because the cleanup and CPM
 * cleanup callers must refuse to act on an incomplete picture.
 */
async function parseWorkspaceProjectsAsync(
  projectPaths: string[],
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void
): Promise<ParseBatchResult> {
  const projects = await parseProjectsAsync(projectPaths, signal, onProgress);
  const returned = new Set(projects.map((project) => path.normalize(project.Path)));
  const failedPaths = projectPaths.filter((projectPath) => !returned.has(path.normalize(projectPath)));
  return { projects, failedPaths };
}

type SnapshotProjectsRequest = {
  /** Restrict the answer to these project files; absent means the whole workspace. */
  projectPaths?: string[];
  forceReload?: boolean;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
};

type SnapshotProjects = {
  projects: Project[];
  /** Discovered project files inside the requested subset. */
  projectFiles: string[];
  /** Requested project files the core could not parse at all. */
  failedPaths: string[];
};

/**
 * Projects read from the shared workspace snapshot.
 *
 * A `ProjectPaths`-scoped request filters the snapshot; it never starts a second full parse. The
 * parse failures are reported per request so conservative callers (cleanup, CPM cleanup) can
 * still refuse to act on an incomplete picture.
 */
async function loadSnapshotProjectsAsync(request: SnapshotProjectsRequest): Promise<SnapshotProjects> {
  const snapshot = await workspaceSnapshot.GetAsync({
    discover: discoverWorkspaceProjectFilesAsync,
    parse: parseWorkspaceProjectsAsync,
    ...(request.forceReload !== undefined && { forceReload: request.forceReload }),
    ...(request.signal !== undefined && { signal: request.signal }),
    ...(request.onProgress !== undefined && { onProgress: request.onProgress }),
  });

  const requested = request.projectPaths;
  if (!requested?.length) {
    return {
      projects: snapshot.projects,
      projectFiles: snapshot.projectFiles,
      failedPaths: snapshot.failedPaths,
    };
  }

  const wanted = new Set(requested.map((projectPath) => path.normalize(projectPath)));
  const inScope = (candidate: string): boolean => wanted.has(path.normalize(candidate));
  return {
    projects: snapshot.projects.filter((project) => inScope(project.Path)),
    projectFiles: snapshot.projectFiles.filter(inScope),
    failedPaths: snapshot.failedPaths.filter(inScope),
  };
}

/**
 * The project set a solution in the workspace roots restricts management to, or `null` when the
 * workspace has no usable `.sln`/`.slnx`.
 *
 * Only the workspace roots are searched: a solution nested in a subfolder describes a sample or a
 * vendored copy, not the workspace, and scoping to it would silently drop most of the projects.
 */
async function findSolutionProjectPathsAsync(): Promise<Set<string> | null> {
  const slnFiles = await vscode.workspace.findFiles("*.{sln,slnx}", "**/node_modules/**");
  if (slnFiles.length === 0) return null;

  const allPaths = (
    await Promise.all(slnFiles.map((file) => parseSolutionProjectPathsAsync(file.fsPath)))
  ).flat().filter((candidate): candidate is string => candidate !== null);
  if (allPaths.length === 0) return null;

  const solutionProjectPaths = new Set(allPaths.map((candidate) => path.normalize(candidate)));
  Logger.info(
    `Project discovery: Found ${slnFiles.length} solution file(s), ${solutionProjectPaths.size} project(s) referenced`
  );
  return solutionProjectPaths;
}

/**
 * The workspace's projects, restricted to the solution when the workspace has one.
 *
 * `getProjectsAsync` and the `workspaceScan` job share this: the job is only a detached way to run
 * the same read, so a second copy of the discovery/restriction logic would drift on the next
 * change. `label` prefixes the log lines so a request and a job read apart.
 */
async function loadWorkspaceProjectsAsync(
  label: string,
  options: SnapshotProjectsRequest
): Promise<Result<GetProjectsResponse>> {
  Logger.info(`${label}: Handling request`);

  // The .NET core owns project parsing, CPM resolution and framework evaluation. VS Code keeps
  // discovery: workspace globbing, solution restriction and exclude settings are host concerns,
  // and duplicating them in the core would drift. Both happen once per workspace change and every
  // tab reads the same snapshot.
  const solutionProjectPaths = await findSolutionProjectPathsAsync();

  try {
    const parseStarted = Date.now();
    const snapshot = await loadSnapshotProjectsAsync(options);

    const projectFiles = ScopeProjectFiles(
      snapshot.projectFiles.map((fsPath) => ({ fsPath })),
      solutionProjectPaths
    ).map((file) => file.fsPath);
    Logger.info(`${label}: Found ${projectFiles.length} project files`);

    if (projectFiles.length === 0) {
      return ok({ Projects: [] });
    }

    const inScope = new Set(projectFiles.map((file) => path.normalize(file)));
    const projects = snapshot.projects.filter((project) => inScope.has(path.normalize(project.Path)));
    const failedPaths = snapshot.failedPaths.filter((file) => inScope.has(path.normalize(file)));

    if (failedPaths.length > 0) {
      Logger.warn(
        `${label}: ${failedPaths.length} of ${projectFiles.length} project(s) timed out while parsing` +
        ` (for example ${failedPaths[0]})`
      );
    }
    if (projects.length === 0 && projectFiles.length > 0) {
      return fail(`The .NET core could not parse any of the ${projectFiles.length} project(s)`);
    }

    Logger.info(`${label}: Parsed ${projects.length} project(s) in ${Date.now() - parseStarted}ms`);
    return ok({ Projects: projects });
  } catch (error) {
    if (isCancellation(error) || options.signal?.aborted) {
      // The caller went away (an `rpc-cancel` from a re-rendering view). The shared parse keeps
      // running and still fills the snapshot, so nothing failed here.
      Logger.debug(`${label}: Cancelled by the caller`);
      return fail(CANCELLED_ERROR);
    }
    Logger.error(`${label}: The .NET core could not parse the workspace`, error);
    return fail(formatApiError(error));
  }
}

/**
 * The `workspaceScan` job runner.
 *
 * A full discovery + parse of a large repository outgrew the RPC deadline, so the project tree
 * starts this job and polls it instead of waiting on a request. Discovery and parsing are the same
 * code `getProjectsAsync` runs; the job only detaches them from the request signal and forwards the
 * core's own per-project progress.
 *
 * Cancelling stops this job, not the parse: the shared snapshot parse keeps running and warms the
 * cache, so the next read answers instantly instead of starting over.
 */
async function runWorkspaceScanAsync(
  request: CacheControl,
  signal: AbortSignal,
  report: JobReporter
): Promise<Result<GetProjectsResponse>> {
  return loadWorkspaceProjectsAsync("workspaceScan", {
    ...(request.ForceReload !== undefined && { forceReload: request.ForceReload }),
    signal,
    onProgress: (completed, total) => report(
      `Parsing projects (${completed}/${total})…`,
      total > 0 ? Math.round((100 * completed) / total) : 0
    ),
  });
}

function sortPackages(packages: Package[], sort?: string): Package[] {
  if (!sort || sort === "relevance" || sort === "recent") return packages;
  const copy = [...packages];
  if (sort === "downloads") {
    return copy.sort((a, b) => (b.TotalDownloads ?? 0) - (a.TotalDownloads ?? 0));
  }
  if (sort === "name-asc") {
    return copy.sort((a, b) => a.Id.localeCompare(b.Id));
  }
  return packages;
}

function getWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

/** Returns the first path outside the workspace, or null when every path is safe. */
async function findOutsideWorkspaceAsync(paths: string[]): Promise<string | null> {
  return findPathOutsideWorkspaceAsync(paths, getWorkspaceRoots());
}

function extractResponseDetail(data: unknown): string {
  if (!data) return "";
  if (typeof data === "string") return data;
  if (typeof data === "object") {
    const obj = data as Record<string, unknown>;
    // GitLab: { error: "invalid_token", error_description: "Token is expired..." }
    if (typeof obj.error_description === "string") return obj.error_description;
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.message === "string") return obj.message;
  }
  return "";
}

function formatApiError(err: unknown): string {
  if (err instanceof AxiosError) return formatAxiosError(err);
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function formatAxiosError(err: AxiosError): string {
  const status = err.response?.status;
  const url = err.config?.url ?? "unknown URL";
  const detail = extractResponseDetail(err.response?.data);
  const suffix = detail ? ` (${detail})` : "";
  if (status === 401) {
    return `Authentication failed (401) for ${url}.${suffix || " Check your credentials or access token."}`;
  }
  if (status === 403) {
    return `Access denied (403) for ${url}.${suffix || " Your token may lack the required permissions."}`;
  }
  if (status === 404) {
    return `Source not found (404): ${url}${suffix}`;
  }
  if (status) {
    return `HTTP ${status} from ${url}: ${err.message}${suffix}`;
  }
  if (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND") {
    return `Cannot connect to ${url} (${err.code}). Check your network or source URL.`;
  }
  return `Network error for ${url}: ${err.message}`;
}

/**
 * Shared implementation of the direct `batchUpdatePackagesAsync` RPC and the
 * background batch update job. `report` streams stage/percent to the job
 * registry so the webview can render progress without holding a request open.
 */
async function runBatchUpdateAsync(
  request: BatchUpdateRequest,
  signal?: AbortSignal,
  report: JobReporter = () => {}
): Promise<Result<BatchUpdateResponse>> {
  Logger.info(`batchUpdatePackages: Updating ${request.Updates.length} packages`);
  report("Preparing update…", 2);

  const outsideWorkspace = await findOutsideWorkspaceAsync(
    request.Updates.flatMap((update) => update.ProjectPaths)
  );
  if (outsideWorkspace) {
    return fail(`Project path is outside the workspace: ${outsideWorkspace}`);
  }

  const transactional = request.Transactional === true;
  const skipRestore = request.SkipRestore === true || getSetting<boolean>("skipRestore", false);
  const allProjectPaths = [...new Set(request.Updates.flatMap((update) => update.ProjectPaths))];

  // Build the CPM map cache and context before snapshotting: the snapshot set now depends on the
  // same plan the write uses, so a property file returned by `resolveCpmWriteTargets` can be
  // captured before the first edit.
  const context: BatchUpdateContext = {
    cpmMapCache: new Map<string, Promise<CpmPackageMap>>(),
    skipRestore,
    transactional,
    signal,
    workspaceRoots: getWorkspaceRoots(),
  };

  report("Snapshotting files…", 3);
  const snapshots = transactional
    ? await snapshotFilesAsync(await collectBatchFilesAsync(request.Updates, allProjectPaths, context))
    : undefined;

  report("Updating packages…", 5);
  const results: BatchUpdateRow[] = [];

  let transactionFailed = false;
  for (const [i, update] of request.Updates.entries()) {
    if (signal?.aborted) break;
    report(
      `Updating ${update.PackageId} (${i + 1}/${request.Updates.length})…`,
      5 + (i / Math.max(1, request.Updates.length)) * 70
    );
    StatusBarUtils.ShowText(
      `Updating ${update.PackageId} to ${update.Version} (${i + 1}/${request.Updates.length})...`
    );

    const row = await applyBatchUpdateAsync(update, context);
    results.push(row);
    if (!row.Success && transactional) {
      transactionFailed = true;
      break;
    }
  }

  if (signal?.aborted) {
    // An explicit cancel rolls back whatever the transaction already wrote; it
    // never leaves a partially applied update behind.
    transactionFailed = transactional;
  }

  if (transactional) {
    return finalizeTransactionalBatchAsync({
      request,
      allProjectPaths,
      snapshots,
      results,
      transactionFailed,
      skipRestore,
      signal,
      report,
    });
  }

  StatusBarUtils.hide();
  report("Completed", 100);
  invalidateAfterMutation();
  const response: BatchUpdateResponse = { Results: results };
  if (signal?.aborted) response.Cancelled = true;
  return ok(response);
}

type BatchUpdateRow = { PackageId: string; Success: boolean; Error?: string };

type BatchUpdateContext = {
  cpmMapCache: Map<string, Promise<CpmPackageMap>>;
  skipRestore: boolean;
  transactional: boolean;
  signal: AbortSignal | undefined;
  workspaceRoots: string[];
};

async function collectBatchFilesAsync(
  updates: BatchUpdateRequest["Updates"],
  allProjectPaths: string[],
  context: BatchUpdateContext
): Promise<string[]> {
  const affectedFiles = new Set<string>(allProjectPaths);
  for (const update of updates) {
    for (const projectPath of update.ProjectPaths) {
      const cpmFilePath = await CpmReader.FindCpmFilePathAsync(projectPath);
      if (cpmFilePath) affectedFiles.add(cpmFilePath);
    }

    // A property-based version is written into the file that declares the property
    // (e.g. Directory.Build.props), not the props file, so those targets must be snapshotted too.
    for (const target of await resolveBatchWriteTargetsAsync(update, context)) {
      affectedFiles.add(target);
    }
  }
  return [...affectedFiles];
}

/**
 * The files the CPM write for one batch update would edit, resolved read-only before snapshotting.
 * Planning is best-effort: a failure for one update must not abort the batch, so the write path
 * reports the real error per update.
 */
async function resolveBatchWriteTargetsAsync(
  update: BatchUpdateRequest["Updates"][number],
  context: BatchUpdateContext
): Promise<string[]> {
  if (!isValidPackageId(update.PackageId)) return [];
  if (update.Version && !isValidNuGetVersion(update.Version)) return [];

  try {
    const { changesByFile, projectsByFile } = await resolveCpmChangesForUpdateAsync(
      update,
      context.cpmMapCache
    );
    const targets: string[] = [];
    for (const [propsFilePath, changes] of changesByFile) {
      const resolved = await CpmWriter.ResolveWriteTargetsAsync(
        propsFilePath,
        changes,
        projectsByFile.get(propsFilePath) ?? [],
        context.workspaceRoots
      );
      targets.push(...resolved);
    }
    return targets;
  } catch {
    // The snapshot stays as-is; the write path surfaces the error.
    return [];
  }
}

async function applyBatchUpdateAsync(
  update: BatchUpdateRequest["Updates"][number],
  context: BatchUpdateContext
): Promise<BatchUpdateRow> {
  if (!isValidPackageId(update.PackageId)) {
    return { PackageId: update.PackageId, Success: false, Error: `Invalid NuGet package ID: ${update.PackageId}` };
  }
  if (update.Version && !isValidNuGetVersion(update.Version)) {
    return { PackageId: update.PackageId, Success: false, Error: `Invalid NuGet version: ${update.Version}` };
  }

  try {
    const { changesByFile, nonCpmProjects, projectsByFile } = await resolveCpmChangesForUpdateAsync(
      update,
      context.cpmMapCache
    );
    for (const [propsFilePath, changes] of changesByFile) {
      await CpmWriter.UpdateCpmVersionsAsync(
        propsFilePath,
        changes,
        projectsByFile.get(propsFilePath) ?? [],
        context.workspaceRoots
      );
    }
    for (const projectPath of nonCpmProjects) {
      // A transactional batch restores once at the end; letting `dotnet add`
      // restore here would turn one restore into one per package.
      await executeAddPackageAsync(
        update.PackageId,
        projectPath,
        update.Version,
        context.skipRestore || (context.transactional && !context.skipRestore),
        undefined,
        undefined,
        context.signal
      );
    }
    Logger.info(`batchUpdatePackages: Updated ${update.PackageId} to ${update.Version}`);
    return { PackageId: update.PackageId, Success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    Logger.error(`batchUpdatePackages: Failed to update ${update.PackageId}`, err);
    return { PackageId: update.PackageId, Success: false, Error: message };
  }
}

async function resolveCpmChangesForUpdateAsync(
  update: BatchUpdateRequest["Updates"][number],
  cpmMapCache: Map<string, Promise<CpmPackageMap>>
): Promise<{
  changesByFile: Map<string, CpmVersionChange[]>;
  nonCpmProjects: string[];
  projectsByFile: Map<string, string[]>;
}> {
  const changesByFile = new Map<string, CpmVersionChange[]>();
  const nonCpmProjects: string[] = [];
  const projectsByFile = new Map<string, string[]>();

  for (const projectPath of update.ProjectPaths) {
    const cpmFilePath = await CpmReader.FindCpmFilePathAsync(projectPath);
    const cpmMap = cpmFilePath ? await loadBatchCpmMapAsync(cpmFilePath, cpmMapCache) : null;

    if (!cpmMap || !CpmReader.HasPackage(cpmMap, update.PackageId)) {
      nonCpmProjects.push(projectPath);
      continue;
    }
    if (!update.Version) {
      throw new Error(`Version is required for CPM package update: ${update.PackageId}`);
    }

    const { condition, scope } = resolveCpmScope(update, cpmMap);
    const change: CpmVersionChange = {
      packageId: update.PackageId,
      version: update.Version,
      scope,
    };
    if (condition !== undefined) change.condition = condition;
    addCpmChange(changesByFile, cpmFilePath!, change);

    // Track every project governed by this props file so the property locator can confirm they
    // agree on where the property is defined.
    const projects = projectsByFile.get(cpmFilePath!) ?? [];
    if (!projects.includes(projectPath)) projects.push(projectPath);
    projectsByFile.set(cpmFilePath!, projects);
  }

  return { changesByFile, nonCpmProjects, projectsByFile };
}

async function loadBatchCpmMapAsync(
  cpmFilePath: string,
  cpmMapCache: Map<string, Promise<CpmPackageMap>>
): Promise<CpmPackageMap> {
  if (!cpmMapCache.has(cpmFilePath)) {
    cpmMapCache.set(cpmFilePath, CpmReader.ParseCpmFileAsync(cpmFilePath));
  }
  return cpmMapCache.get(cpmFilePath)!;
}

function resolveCpmScope(
  update: BatchUpdateRequest["Updates"][number],
  cpmMap: CpmPackageMap
): { condition: string | undefined; scope: NonNullable<CpmVersionChange["scope"]> } {
  if (update.CpmCondition !== undefined) {
    return { condition: update.CpmCondition, scope: update.Scope ?? "group" };
  }

  const unconditional = cpmMap.unconditional.has(update.PackageId)
    || [...cpmMap.unconditional.keys()].some(
      (id) => id.toLowerCase() === update.PackageId.toLowerCase()
    );
  const conditionalGroups = cpmMap.conditional.filter((entry) =>
    [...entry.versions.keys()].some(
      (id) => id.toLowerCase() === update.PackageId.toLowerCase()
    )
  );

  if (!unconditional && conditionalGroups.length === 1 && conditionalGroups[0]) {
    return { condition: conditionalGroups[0].condition, scope: update.Scope ?? "group" };
  }
  if (unconditional) {
    return { condition: undefined, scope: update.Scope ?? "unconditional" };
  }
  throw new Error(
    `Package ${update.PackageId} has multiple framework-scoped versions; specify CpmCondition.`
  );
}

function addCpmChange(
  changesByFile: Map<string, CpmVersionChange[]>,
  propsFilePath: string,
  change: CpmVersionChange
): void {
  const list = changesByFile.get(propsFilePath) ?? [];
  const existing = list.find(
    (item) => item.packageId === change.packageId && item.condition === change.condition
  );
  if (existing && existing.version !== change.version) {
    throw new Error(
      `Conflicting versions requested for ${change.packageId} in ${propsFilePath}: ${existing.version} vs ${change.version}`
    );
  }
  list.push(change);
  changesByFile.set(propsFilePath, list);
}

async function finalizeTransactionalBatchAsync(params: {
  request: BatchUpdateRequest;
  allProjectPaths: string[];
  snapshots: Map<string, FileSnapshot> | undefined;
  results: BatchUpdateRow[];
  transactionFailed: boolean;
  skipRestore: boolean;
  signal: AbortSignal | undefined;
  report: JobReporter;
}): Promise<Result<BatchUpdateResponse>> {
  const { request, allProjectPaths, snapshots, results, transactionFailed, skipRestore, signal, report } = params;
  let restoreFailure: RestoreFailure | null = null;

  if (!transactionFailed && !skipRestore) {
    report("Restoring updated projects…", 80);
    StatusBarUtils.ShowText("Restoring updated projects...");
    restoreFailure = await restoreProjectsInternalAsync(
      allProjectPaths,
      signal,
      true,
      ({ projectPath, index, total, stage, percent }) => {
        // One long static bar makes a slow solution look hung; dotnet's own
        // stage keeps it moving and names the project being restored.
        const projectName = path.basename(projectPath);
        report(
          `${stage} — ${projectName} (${index + 1}/${total})`,
          80 + (15 * (index + percent / 100)) / Math.max(1, total)
        );
      }
    );
  }

  const failedRestore = restoreFailure?.message;
  if (!transactionFailed && !failedRestore) {
    StatusBarUtils.hide();
    report("Completed", 100);
    invalidateAfterMutation();
    const response: BatchUpdateResponse = { Results: results };
    if (signal?.aborted) response.Cancelled = true;
    return ok(response);
  }

  report("Rolling back…", 90);
  const conflictingPackages = attributeRestoreConflicts(restoreFailure, request.Updates);
  const rollbackError = await rollbackFilesAsync(snapshots);
  let rollbackRestoreError: string | undefined;
  if (!skipRestore) {
    rollbackRestoreError = (await restoreProjectsInternalAsync(allProjectPaths, signal, false))?.message;
  }
  // The files were written and then reverted: whatever the snapshot holds may be from the middle
  // of that transaction, so it cannot be trusted either.
  invalidateAfterMutation();
  StatusBarUtils.hide();
  Logger.error("batchUpdatePackages: Transaction rolled back", failedRestore ?? "write failure");

  const response: BatchUpdateResponse = { Results: results, RolledBack: true };
  if (failedRestore) response.RestoreError = failedRestore;
  if (restoreFailure?.failure) response.Failure = restoreFailure.failure;
  const rollbackMessage = rollbackError ?? rollbackRestoreError;
  if (rollbackMessage) response.RollbackError = rollbackMessage;
  if (conflictingPackages.length > 0) response.ConflictingPackages = conflictingPackages;
  if (signal?.aborted) response.Cancelled = true;
  return ok(response);
}

/**
 * Shared implementation of `updateProjectAsync` and the project update job.
 * `report` streams stage/percent to the job registry.
 */
async function runProjectUpdateAsync(
  request: UpdateProjectRequest,
  signal?: AbortSignal,
  report: JobReporter = () => {}
): Promise<Result<UpdateProjectResponse>> {
  Logger.info(`updateProject: ${request.Type} ${request.PackageId} in ${request.ProjectPath}`);
  report("Preparing update…", 5);

  const validationError = await validateProjectUpdateAsync(request);
  if (validationError) return fail(validationError);
  if (signal?.aborted) return fail("cancelled");

  const cpm = await loadProjectCpmStateAsync(request);
  const cpmScope = resolveProjectCpmScope(request, cpm);
  if ("error" in cpmScope) return fail(cpmScope.error);

  const skipRestore = !!getSetting<boolean>("skipRestore", false) && !cpm.isCpmEnabled;

  // A single-package operation mutates at least the project file and, for CPM,
  // Directory.Packages.props. Uninstall can also prune other props files, so
  // snapshot all of them up front. A failed restore then leaves the workspace
  // exactly as it was, matching the batch path.
  report("Snapshotting files…", 10);
  const snapshots = await snapshotProjectUpdateAsync(request, cpm, cpmScope);

  try {
    report("Writing package reference…", 30);
    await applyProjectUpdateAsync(request, cpm, cpmScope, skipRestore, signal, report);
  } catch (err) {
    return fail(await buildProjectUpdateFailureAsync(err, request, snapshots, skipRestore, signal, report));
  } finally {
    StatusBarUtils.hide();
  }

  nugetApiFactory.ClearCache();
  // The project file (and possibly Directory.Packages.props) changed: the shared snapshot is
  // stale, and the read below must not be served from it.
  invalidateAfterMutation();
  report("Refreshing project…", 95);
  const project = await parseProjectAsync(request.ProjectPath, signal);

  return ok({ Project: project, IsCpmEnabled: cpm.isCpmEnabled });
}

type ProjectCpmState = {
  cpmMap: CpmPackageMap | null;
  isCpmEnabled: boolean;
  isCpmPackage: boolean;
};

type ProjectCpmScope =
  | { error: string }
  | { condition: string | undefined; scope: "group" | "unconditional" };

async function validateProjectUpdateAsync(request: UpdateProjectRequest): Promise<string | null> {
  const outsideWorkspace = await findOutsideWorkspaceAsync([request.ProjectPath]);
  if (outsideWorkspace) return `Project path is outside the workspace: ${outsideWorkspace}`;
  if (!isValidPackageId(request.PackageId)) return `Invalid NuGet package ID: ${request.PackageId}`;
  if (request.Version && !isValidNuGetVersion(request.Version)) {
    return `Invalid NuGet version: ${request.Version}`;
  }
  if (request.SourceUrl && !isHttpUrl(request.SourceUrl)) {
    return `Invalid source URL: ${request.SourceUrl}`;
  }
  return null;
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

async function loadProjectCpmStateAsync(request: UpdateProjectRequest): Promise<ProjectCpmState> {
  const cpmMap = await CpmReader.GetFrameworkPackageMapAsync(request.ProjectPath);
  const isCpmEnabled = cpmMap !== null;
  return {
    cpmMap,
    isCpmEnabled,
    isCpmPackage: isCpmEnabled && CpmReader.HasPackage(cpmMap, request.PackageId),
  };
}

function resolveProjectCpmScope(request: UpdateProjectRequest, cpm: ProjectCpmState): ProjectCpmScope {
  if (request.Type === "UNINSTALL" || !cpm.isCpmPackage || !cpm.cpmMap) {
    return { condition: undefined, scope: "group" };
  }
  if (!request.Version?.trim()) {
    return { error: "An explicit version is required when updating a Centrally Managed (CPM) package." };
  }

  const conditionalGroups = cpm.cpmMap.conditional.filter((entry) =>
    [...entry.versions.keys()].some(
      (id) => id.toLowerCase() === request.PackageId.toLowerCase()
    )
  );
  const unconditional = [...cpm.cpmMap.unconditional.keys()].some(
    (id) => id.toLowerCase() === request.PackageId.toLowerCase()
  );
  const onlyGroup = !unconditional && conditionalGroups.length === 1
    ? conditionalGroups[0]
    : undefined;

  if (request.CpmCondition !== undefined) {
    return { condition: request.CpmCondition, scope: "group" };
  }
  if (unconditional) return { condition: undefined, scope: "unconditional" };
  if (onlyGroup) return { condition: onlyGroup.condition, scope: "group" };
  return {
    error: `Package ${request.PackageId} has multiple framework-scoped versions; update it from the Updates tab.`,
  };
}

async function snapshotProjectUpdateAsync(
  request: UpdateProjectRequest,
  cpm: ProjectCpmState,
  cpmScope: ProjectCpmScope
): Promise<Map<string, FileSnapshot>> {
  const snapshotPaths = new Set<string>([request.ProjectPath]);
  const cpmFilePath = await CpmReader.FindCpmFilePathAsync(request.ProjectPath);
  if (cpmFilePath) snapshotPaths.add(cpmFilePath);
  if (request.Type === "UNINSTALL" && cpm.isCpmEnabled) {
    const propsFiles = await vscode.workspace.findFiles(
      "**/Directory.Packages.props",
      "**/{bin,obj,node_modules,.git}/**"
    );
    for (const file of propsFiles) snapshotPaths.add(file.fsPath);
  }

  // Preflight a CPM UPDATE so the file that declares a property-based version is snapshotted too.
  for (const target of await resolveProjectUpdateTargetsAsync(request, cpm, cpmScope, cpmFilePath)) {
    snapshotPaths.add(target);
  }

  return snapshotFilesAsync([...snapshotPaths]);
}

/**
 * The property file a single CPM UPDATE would edit, resolved read-only before the write.
 * Best-effort: a planning failure only narrows the snapshot; the write reports the real error.
 */
async function resolveProjectUpdateTargetsAsync(
  request: UpdateProjectRequest,
  cpm: ProjectCpmState,
  cpmScope: ProjectCpmScope,
  cpmFilePath: string | null
): Promise<string[]> {
  if (
    request.Type === "UNINSTALL" ||
    !cpm.isCpmEnabled ||
    !cpm.isCpmPackage ||
    !cpmFilePath ||
    !request.Version
  ) {
    return [];
  }

  try {
    const scope = "scope" in cpmScope ? cpmScope.scope : "group";
    const condition = "condition" in cpmScope ? cpmScope.condition : undefined;
    const change: CpmVersionChange = { packageId: request.PackageId, version: request.Version, scope };
    if (condition !== undefined) change.condition = condition;

    return await CpmWriter.ResolveWriteTargetsAsync(
      cpmFilePath,
      [change],
      [request.ProjectPath],
      getWorkspaceRoots()
    );
  } catch {
    return [];
  }
}

async function applyProjectUpdateAsync(
  request: UpdateProjectRequest,
  cpm: ProjectCpmState,
  cpmScope: ProjectCpmScope,
  skipRestore: boolean,
  signal: AbortSignal | undefined,
  report: JobReporter
): Promise<void> {
  if (request.Type === "UNINSTALL") {
    await executeRemovePackageAsync(request.PackageId, request.ProjectPath, request.OperationId, signal);
    if (cpm.isCpmPackage) {
      await cleanupUnusedCpmPackageAsync(request.PackageId, signal);
    }
    return;
  }

  if (cpm.isCpmEnabled && cpm.isCpmPackage) {
    const scope = "scope" in cpmScope ? cpmScope.scope : "group";
    const condition = "condition" in cpmScope ? cpmScope.condition : undefined;
    await CpmWriter.UpdatePackageVersionAsync(
      request.ProjectPath,
      request.PackageId,
      request.Version!,
      condition,
      scope,
      getWorkspaceRoots()
    );
    if (!skipRestore) {
      report("Restoring project…", 60);
      await TaskExecutor.ExecuteCommandAsync(
        "dotnet",
        ["restore", request.ProjectPath.replace(/\\/g, "/")],
        request.OperationId ?? `restore-${request.PackageId}`,
        signal,
        undefined,
        undefined,
        CreateDotnetOptions(request.ProjectPath)
      );
    }
    return;
  }

  await executeAddPackageAsync(
    request.PackageId,
    request.ProjectPath,
    request.Version,
    skipRestore,
    request.SourceUrl,
    request.OperationId,
    signal,
  );
}

async function buildProjectUpdateFailureAsync(
  err: unknown,
  request: UpdateProjectRequest,
  snapshots: Map<string, FileSnapshot>,
  skipRestore: boolean,
  signal: AbortSignal | undefined,
  report: JobReporter
): Promise<string> {
  const message = err instanceof Error ? err.message : String(err);
  const classified = err instanceof DotnetError
    ? err.failure ?? await ClassifyDotnetFailureAsync(err.output, { ProjectPath: request.ProjectPath })
    : undefined;
  const detail = classified ? `${classified.Summary} ${classified.Hint}` : null;

  report("Rolling back…", 90);
  let rollbackError = await rollbackFilesAsync(snapshots);
  if (!skipRestore && !signal?.aborted) {
    // Best effort: bring the restored graph back in line with the rolled-back
    // files. A failure here is reported with the original error rather than
    // masking it.
    const restoreFailure = await restoreProjectsInternalAsync([request.ProjectPath], signal, false);
    if (restoreFailure) {
      rollbackError = [rollbackError, restoreFailure.message].filter(Boolean).join("; ");
    }
  }
  Logger.error(`updateProject: Rolled back ${request.Type.toLowerCase()} of ${request.PackageId}`, err);

  let action = "update";
  if (request.Type === "UNINSTALL") action = "uninstall";
  else if (request.Type === "INSTALL") action = "install";

  const rollbackNote = rollbackError ? ` (rollback incomplete: ${rollbackError})` : " (rolled back)";
  return `Failed to ${action} package: ${detail ?? message}${rollbackNote}`;
}

/**
 * Shared implementation of `cleanupUnusedPackagesAsync` and the cleanup job.
 * `report` streams stage/percent to the job registry.
 */
async function runCleanupAsync(
  signal?: AbortSignal,
  report: JobReporter = () => {}
): Promise<Result<CleanupUnusedResponse>> {
  try {
    report("Scanning projects for unused packages…", 5);
    const cleanupReport = await buildCleanupReportAsync(signal);
    const removed: string[] = [];
    const backups: string[] = [];
    const errors: string[] = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");

    for (const [i, propsFile] of cleanupReport.PropsFiles.entries()) {
      if (propsFile.Unused.length === 0) continue;
      report(
        `Cleaning ${propsFile.Path} (${i + 1}/${cleanupReport.PropsFiles.length})…`,
        10 + (i / Math.max(1, cleanupReport.PropsFiles.length)) * 80
      );
      await cleanupPropsFileAsync(propsFile, stamp, { removed, backups, errors }, signal);
    }

    // Unused PackageVersion entries were removed from the props files: the snapshot that produced
    // this report is already stale.
    invalidateAfterMutation();
    return ok({ Report: cleanupReport, Removed: [...new Set(removed)], Backups: backups, Errors: errors });
  } catch (err) {    return fail(`Failed to clean unused packages: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type CleanupAccumulator = { removed: string[]; backups: string[]; errors: string[] };

async function cleanupPropsFileAsync(
  propsFile: CleanupReport["PropsFiles"][number],
  stamp: string,
  acc: CleanupAccumulator,
  signal: AbortSignal | undefined
): Promise<void> {
  const backupPath = `${propsFile.Path}.backup.${stamp}`;
  try {
    await fs.copyFile(propsFile.Path, backupPath);
    acc.backups.push(backupPath);
  } catch (err) {
    acc.errors.push(`Backup failed for ${propsFile.Path}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  await removeUnusedFromPropsAsync(propsFile, acc, signal);
}

async function removeUnusedFromPropsAsync(
  propsFile: CleanupReport["PropsFiles"][number],
  acc: CleanupAccumulator,
  signal: AbortSignal | undefined
): Promise<void> {
  for (const packageId of propsFile.Unused) {
    if (signal?.aborted) break;
    try {
      const didRemove = await CpmWriter.RemovePackageVersionAsync(propsFile.Path, packageId);
      if (didRemove) acc.removed.push(packageId);
    } catch (err) {
      acc.errors.push(`Failed to remove ${packageId} from ${propsFile.Path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Adds central `PackageVersion` entries for packages that are used by CPM projects but not
 * defined. The report is recomputed here so the webview's ids and versions are never trusted;
 * only entries that are still actionable are written. Every file is snapshotted and backed up
 * first, and any failure (write or restore) rolls them all back so a half-written workspace
 * never survives.
 */
async function runAddMissingDefinitionsAsync(
  request: AddMissingDefinitionsRequest,
  signal?: AbortSignal,
  report: JobReporter = () => {}
): Promise<Result<AddMissingDefinitionsResponse>> {
  let snapshots: Map<string, FileSnapshot> | undefined;
  try {
    report("Scanning projects for missing definitions…", 5);
    const cleanupReport = await buildCleanupReportAsync(signal);
    const { targets, skipped } = selectMissingTargets(cleanupReport.Missing, request.PackageIds);
    if (targets.length === 0) {
      return ok({ Added: [], ChangedFiles: [], Backups: [], Skipped: skipped });
    }

    const plan = await planDefinitionWritesAsync(targets, signal);
    const changedPropsFiles = [...plan.propsWrites.keys()];
    const changedCsprojFiles = [...plan.csprojWrites.keys()];
    const filesToWrite = [...changedPropsFiles, ...changedCsprojFiles];

    report("Snapshotting files…", 20);
    snapshots = await snapshotFilesAsync(filesToWrite);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backups: string[] = [];
    for (const filePath of filesToWrite) {
      const backupPath = `${filePath}.backup.${stamp}`;
      await fs.copyFile(filePath, backupPath);
      backups.push(backupPath);
    }

    const added = await writeMissingDefinitionsAsync(plan, report, signal);

    if (!getSetting<boolean>("skipRestore", false)) {
      report("Restoring updated projects…", 80);
      const affectedProjects = [...new Set(targets.flatMap((entry) => entry.Projects))];
      const restoreFailure = await restoreProjectsInternalAsync(affectedProjects, signal, false);
      if (restoreFailure) throw new Error(`Restore failed: ${restoreFailure.message}`);
    }

    invalidateAfterMutation();
    report("Completed", 100);
    return ok({ Added: added, ChangedFiles: filesToWrite, Backups: backups, Skipped: skipped });
  } catch (err) {
    if (snapshots) await rollbackFilesAsync(snapshots);
    return fail(`Failed to add missing definitions: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type MissingTargets = {
  targets: CleanupReport["Missing"];
  skipped: Array<{ Id: string; Reason: string }>;
};

/** Re-validates the requested ids against the freshly computed report. */
function selectMissingTargets(
  missing: CleanupReport["Missing"],
  requestedIds: string[] | undefined
): MissingTargets {
  const requested = requestedIds ? new Set(requestedIds.map((id) => id.toLowerCase())) : null;
  const targets: CleanupReport["Missing"] = [];
  const skipped: Array<{ Id: string; Reason: string }> = [];

  for (const entry of missing) {
    const key = entry.Id.toLowerCase();
    if (requested && !requested.has(key)) continue;
    requested?.delete(key);
    if (entry.Actionable) targets.push(entry);
    else skipped.push({ Id: entry.Id, Reason: entry.Reason ?? "notActionable" });
  }

  if (requested) {
    const originalById = new Map((requestedIds ?? []).map((id) => [id.toLowerCase(), id] as const));
    for (const id of requested) {
      skipped.push({ Id: originalById.get(id) ?? id, Reason: "unknown" });
    }
  }
  return { targets, skipped };
}

type DefinitionWritePlan = {
  /** Entries to add to each props file. */
  propsWrites: Map<string, PackageVersionEntry[]>;
  /** `PackageReference` files whose literal inline versions must be stripped, with new contents. */
  csprojWrites: Map<string, string>;
};

/** Reads each governing file once and computes the exact writes, without touching disk. */
async function planDefinitionWritesAsync(
  targets: CleanupReport["Missing"],
  signal?: AbortSignal
): Promise<DefinitionWritePlan> {
  const propsWrites = new Map<string, PackageVersionEntry[]>();
  const csprojState = new Map<string, { original: string; current: string }>();
  const contents = new Map<string, Promise<string | null>>();

  for (const entry of targets) {
    if (signal?.aborted) throw new Error("cancelled");
    addPropsEntries(propsWrites, entry);
    await stripInlineVersionForEntryAsync(entry, csprojState, contents);
  }

  return { propsWrites, csprojWrites: collectCsprojWrites(csprojState) };
}

function addPropsEntries(
  propsWrites: Map<string, PackageVersionEntry[]>,
  entry: CleanupReport["Missing"][number]
): void {
  for (const propsFile of entry.PropsFiles) {
    const list = propsWrites.get(propsFile) ?? [];
    list.push({ PackageId: entry.Id, Version: entry.Version });
    propsWrites.set(propsFile, list);
  }
}

async function stripInlineVersionForEntryAsync(
  entry: CleanupReport["Missing"][number],
  csprojState: Map<string, { original: string; current: string }>,
  contents: Map<string, Promise<string | null>>
): Promise<void> {
  for (const projectPath of entry.Projects) {
    const state = await csprojStateFor(projectPath, csprojState, contents);
    if (!state) continue;
    const removal = RemoveInlinePackageVersion(state.current, entry.Id);
    if (removal.Changed) state.current = removal.Content;
  }
}

function collectCsprojWrites(
  csprojState: Map<string, { original: string; current: string }>
): Map<string, string> {
  const writes = new Map<string, string>();
  for (const [projectPath, state] of csprojState) {
    if (state.current !== state.original) writes.set(projectPath, state.current);
  }
  return writes;
}

async function csprojStateFor(
  projectPath: string,
  states: Map<string, { original: string; current: string }>,
  contents: Map<string, Promise<string | null>>
): Promise<{ original: string; current: string } | null> {
  const existing = states.get(projectPath);
  if (existing) return existing;
  const original = await readFileOrNullAsync(projectPath, contents);
  if (original === null) return null;
  const state = { original, current: original };
  states.set(projectPath, state);
  return state;
}

/** Writes the props files (verifying each id lands) and the inline-version removals. */
async function writeMissingDefinitionsAsync(
  plan: DefinitionWritePlan,
  report: JobReporter,
  signal: AbortSignal | undefined
): Promise<Array<{ Id: string; Version: string; PropsFile: string }>> {
  const added: Array<{ Id: string; Version: string; PropsFile: string }> = [];
  const propsEntries = [...plan.propsWrites.entries()];
  for (const [index, [propsFile, entries]] of propsEntries.entries()) {
    if (signal?.aborted) throw new Error("cancelled");
    report(
      `Adding definitions to ${path.basename(propsFile)}…`,
      25 + (index / Math.max(1, propsEntries.length)) * 40
    );

    const original = await fs.readFile(propsFile, "utf8");
    const result = AddUnconditionalPackageVersions(original, entries);
    if (result.Changed) await fs.writeFile(propsFile, result.Content, "utf8");

    const verify = await fs.readFile(propsFile, "utf8");
    for (const entry of entries) {
      if (!hasPackageVersion(verify, entry.PackageId)) {
        throw new Error(`Failed to add ${entry.PackageId} to ${propsFile}`);
      }
      added.push({ Id: entry.PackageId, Version: entry.Version, PropsFile: propsFile });
    }
  }

  report("Stripping inline versions…", 70);
  for (const [projectPath, newContent] of plan.csprojWrites) {
    if (signal?.aborted) throw new Error("cancelled");
    await fs.writeFile(projectPath, newContent, "utf8");
  }

  return added;
}

function hasPackageVersion(content: string, packageId: string): boolean {
  const pattern = /<PackageVersion\b[^>]*?\bInclude\s*=\s*("([^"]*)"|'([^']*)')/gi;
  const wanted = packageId.toLowerCase();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const id = match[2] ?? match[3] ?? "";
    if (id.toLowerCase() === wanted) return true;
  }
  return false;
}
/**
 * Shared implementation of `consolidatePackagesAsync` and the consolidation
 * job. `report` streams stage/percent to the job registry.
 */
async function runConsolidateAsync(
  request: ConsolidateRequest,
  signal?: AbortSignal,
  report: JobReporter = () => {}
): Promise<Result<void>> {
  Logger.info(
    `consolidatePackages: ${request.PackageId} to ${request.TargetVersion} across ${request.ProjectPaths.length} projects`
  );
  report("Preparing consolidation…", 5);

  const validationError = await validateConsolidateAsync(request);
  if (validationError) return fail(validationError);

  try {
    const { changesByFile, nonCpmProjects } = await collectConsolidationChangesAsync(request, signal, report);

    report("Writing package versions…", 60);
    for (const [propsFilePath, changes] of changesByFile) {
      await CpmWriter.UpdateCpmVersionsAsync(
        propsFilePath,
        changes,
        request.ProjectPaths,
        getWorkspaceRoots()
      );
    }

    await applyConsolidationAddsAsync(request, nonCpmProjects, signal);
    await restoreConsolidatedProjectsAsync(request, report);

    StatusBarUtils.hide();
    report("Completed", 100);
    invalidateAfterMutation();
    Logger.info(`consolidatePackages: Done`);
    return ok(undefined as void);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    Logger.error(`consolidatePackages: Failed`, err);
    StatusBarUtils.hide();
    return fail(`Failed to consolidate: ${message}`);
  }
}

async function validateConsolidateAsync(request: ConsolidateRequest): Promise<string | null> {
  const outsideWorkspace = await findOutsideWorkspaceAsync(request.ProjectPaths);
  if (outsideWorkspace) return `Project path is outside the workspace: ${outsideWorkspace}`;
  if (!isValidPackageId(request.PackageId)) return `Invalid NuGet package ID: ${request.PackageId}`;
  if (!isValidNuGetVersion(request.TargetVersion)) return `Invalid NuGet version: ${request.TargetVersion}`;
  return null;
}

async function collectConsolidationChangesAsync(
  request: ConsolidateRequest,
  signal: AbortSignal | undefined,
  report: JobReporter
): Promise<{ changesByFile: Map<string, CpmVersionChange[]>; nonCpmProjects: string[] }> {
  const changesByFile = new Map<string, CpmVersionChange[]>();
  const nonCpmProjects: string[] = [];
  const cpmMapCache = new Map<string, Promise<CpmPackageMap>>();

  for (const [i, projectPath] of request.ProjectPaths.entries()) {
    if (signal?.aborted) break;
    report(
      `Consolidating ${request.PackageId} (${i + 1}/${request.ProjectPaths.length})…`,
      10 + (i / Math.max(1, request.ProjectPaths.length)) * 40
    );
    StatusBarUtils.ShowText(
      `Consolidating ${request.PackageId} (${i + 1}/${request.ProjectPaths.length})...`
    );

    const cpmFilePath = await CpmReader.FindCpmFilePathAsync(projectPath);
    const cpmMap = cpmFilePath ? await loadBatchCpmMapAsync(cpmFilePath, cpmMapCache) : null;
    if (!cpmMap || !CpmReader.HasPackage(cpmMap, request.PackageId)) {
      nonCpmProjects.push(projectPath);
      continue;
    }

    addCpmChange(changesByFile, cpmFilePath!, resolveConsolidationChange(request, cpmMap));
  }

  return { changesByFile, nonCpmProjects };
}

function resolveConsolidationChange(request: ConsolidateRequest, cpmMap: CpmPackageMap): CpmVersionChange {
  const conditionalGroups = cpmMap.conditional.filter((entry) =>
    [...entry.versions.keys()].some(
      (id) => id.toLowerCase() === request.PackageId.toLowerCase()
    )
  );

  // Consolidation is per framework line. A blanket scope would rewrite every
  // framework version of the package to one target, which is exactly what
  // multi-framework CPM files must avoid.
  if (
    (request.Scope === "all" || request.Scope === "first")
    && conditionalGroups.length > 0
  ) {
    throw new Error(
      `Package ${request.PackageId} has framework-scoped versions; consolidate one framework line at a time.`
    );
  }

  const { condition, scope } = resolveConsolidationScope(request, cpmMap, conditionalGroups);
  const change: CpmVersionChange = {
    packageId: request.PackageId,
    version: request.TargetVersion,
    scope,
  };
  if (condition !== undefined) change.condition = condition;
  return change;
}

function resolveConsolidationScope(
  request: ConsolidateRequest,
  cpmMap: CpmPackageMap,
  conditionalGroups: CpmFrameworkEntry[]
): { condition: string | undefined; scope: NonNullable<CpmVersionChange["scope"]> } {
  let condition = request.CpmCondition;
  let scope = request.Scope;

  if (condition === undefined && scope === undefined) {
    const unconditional = [...cpmMap.unconditional.keys()].some(
      (id) => id.toLowerCase() === request.PackageId.toLowerCase()
    );
    if (unconditional) {
      scope = "unconditional";
    } else if (conditionalGroups.length === 1 && conditionalGroups[0]) {
      condition = conditionalGroups[0].condition;
      scope = "group";
    } else {
      throw new Error(
        `Package ${request.PackageId} has multiple framework-scoped versions; specify CpmCondition.`
      );
    }
  }

  return {
    condition,
    scope: scope ?? (condition ? "group" : "unconditional"),
  };
}

async function applyConsolidationAddsAsync(
  request: ConsolidateRequest,
  nonCpmProjects: string[],
  signal: AbortSignal | undefined
): Promise<void> {
  const skipRestoreConfig = getSetting<boolean>("skipRestore", false);
  for (const projectPath of nonCpmProjects) {
    await executeAddPackageAsync(
      request.PackageId,
      projectPath,
      request.TargetVersion,
      skipRestoreConfig,
      undefined,
      undefined,
      signal
    );
  }
}

async function restoreConsolidatedProjectsAsync(
  request: ConsolidateRequest,
  report: JobReporter
): Promise<void> {
  if (getSetting<boolean>("skipRestore", false)) return;

  report("Restoring projects…", 70);
  // The result is ignored on purpose: consolidation reports its own stages, and a restore failure
  // surfaces through the consolidated packages rather than the job state. Batching is shared with
  // the batch update path, so a consolidation restores each owning solution once.
  await restoreProjectsInternalAsync(request.ProjectPaths, undefined, false);
}

/**
 * Maps a restore failure back to the batch rows that most likely caused it.
 *
 * `dotnet restore` names the contested package and the dependency chains that
 * pin it. Any requested package that appears in either place is a suspect, so
 * the UI can offer "retry without these" instead of making the user re-select
 * 60 packages by hand.
 */
function attributeRestoreConflicts(
  failure: RestoreFailure | null,
  updates: BatchUpdateRequest["Updates"]
): string[] {
  if (!failure) return [];

  const requested = new Map(updates.map((update) => [update.PackageId.toLowerCase(), update.PackageId]));
  if (requested.size === 0) return [];

  const named = collectNamedPackages(failure);
  const suspects: string[] = [];
  for (const id of named) {
    const requestedId = requested.get(id);
    if (requestedId && !suspects.includes(requestedId)) suspects.push(requestedId);
  }
  return suspects;
}

function collectNamedPackages(failure: RestoreFailure): Set<string> {
  const named = new Set<string>();
  for (const conflict of failure.conflicts) {
    if (conflict.PackageId) named.add(conflict.PackageId.toLowerCase());
    for (const chain of conflict.Chains) {
      // Chains look like "Project -> Package 1.2.3 -> Other (>= 1.0)".
      for (const match of chain.matchAll(/([A-Za-z][\w.-]{0,99})\s+v?\d+\.\d+/g)) {
        const candidate = match[1] ?? "";
        if (candidate) named.add(candidate.toLowerCase());
      }
    }
  }
  return named;
}

/**
 * Checks the whole selected set against the dependency graph before anything is
 * written.
 *
 * Two directions matter:
 * 1. the ranges declared by each selected package's *new* version, evaluated
 *    against the versions the batch will leave in the graph;
 * 2. the ranges installed packages declare on the selected packages (skipping
 *    blockers that are themselves being updated, since their new metadata is
 *    already covered by (1)).
 *
 * Without a restored project (`project.assets.json`) there is no graph to check
 * against, so no conflict is reported; `dotnet restore` stays the authority.
 */
async function findBatchUpdateConflictsAsync(
  request: BatchUpdateRequest,
  signal?: AbortSignal
): Promise<BatchUpdateConflict[]> {
  const updates = request.Updates.filter((update) => update.Version);
  if (updates.length === 0) return [];

  const sources = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(getWorkspaceRoots());
  const detailsCache = new Map<string, Promise<Record<string, PackageDependency[]> | null>>();
  const conflicts: BatchUpdateConflict[] = [];
  const seen = new Set<string>();
  const addConflict = (conflict: BatchUpdateConflict): void => {
    // The TFM is part of the identity: one package can be required at different
    // versions per target framework, and the plan needs both.
    const key = `${conflict.PackageId.toLowerCase()}|${conflict.BlockedByPackageId.toLowerCase()}|${conflict.RequiredRange}|${conflict.Tfm ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    conflicts.push(conflict);
  };

  for (const [projectPath, selected] of await buildSelectedByProjectAsync(updates)) {
    if (signal?.aborted) break;
    await checkProjectConflictsAsync({ projectPath, selected, sources, detailsCache, signal, addConflict });
  }

  await ApplyRequirementOrderAsync(conflicts);
  return conflicts;
}

interface ProjectConflictInput {
  projectPath: string;
  selected: SelectedUpdate[];
  sources: Array<{ Url: string; Username?: string; Password?: string }>;
  detailsCache: Map<string, Promise<Record<string, PackageDependency[]> | null>>;
  signal: AbortSignal | undefined;
  addConflict: (conflict: BatchUpdateConflict) => void;
}

/** A selected update of one project, with the frameworks its CPM condition covers (empty = all). */
type SelectedUpdate = { id: string; version: string; tfms: string[] };

/** The updates of one project that share a set of frameworks, so they are checked together. */
type SelectionGroup = {
  tfms: string[];
  selected: Map<string, { id: string; version: string }>;
};

async function checkProjectConflictsAsync(input: ProjectConflictInput): Promise<void> {
  const { projectPath } = input;
  const graph = await loadProjectDependencyGraphAsync(projectPath);
  // Without a restored graph there is nothing to compare a single update
  // against; only a multi-package selection can still conflict with itself.
  if (!graph && input.selected.length < 2) return;

  const restored = await coreProcess.CallAsync<RestoredDirectDependenciesWire>(
    "getRestoredDirectDependencies",
    { projectPath },
    input.signal
  );
  const cpmMap = await CpmReader.GetFrameworkPackageMapAsync(projectPath);
  const centralIds = cpmMap ? CpmReader.PackageIds(cpmMap) : new Set<string>();
  const transitivePinning = graph?.transitivePinning ?? isCentralTransitivePinningEnabled(projectPath);

  for (const group of groupSelectionByFrameworks(input.selected, graph)) {
    await checkSelectionGroupAsync({
      projectPath,
      graph,
      group,
      restored,
      centralIds,
      transitivePinning,
      sources: input.sources,
      detailsCache: input.detailsCache,
      signal: input.signal,
      addConflict: input.addConflict,
    });
  }
}

/**
 * Splits a project's selection into one check per framework. Each framework is judged with the
 * updates that reach it (an update without a condition reaches all of them) against that framework's
 * own resolved versions. Frameworks whose selection and resolved versions are identical are checked
 * together. A project with at most one framework, or without a graph, is a single check.
 */
function groupSelectionByFrameworks(
  selected: SelectedUpdate[],
  graph: ProjectDependencyGraph | null
): SelectionGroup[] {
  const frameworks = distinctFrameworks(graph);
  if (frameworks.length <= 1) return [{ tfms: [], selected: selectionMapOf(selected) }];

  const groups = new Map<string, SelectionGroup>();
  for (const framework of frameworks) {
    const targets = (graph?.targets ?? []).filter((target) => target.framework === framework);
    const reaching = selected.filter((update) => targets.some((target) => targetMatchesTfms(target, update.tfms)));
    if (reaching.length === 0) continue;

    const candidate: SelectionGroup = { tfms: [framework], selected: selectionMapOf(reaching) };
    const key = groupKey(candidate, effectiveVersionsFor(graph, candidate));
    const existing = groups.get(key);
    if (existing) existing.tfms.push(framework);
    else groups.set(key, candidate);
  }
  return [...groups.values()];
}

function selectionMapOf(updates: SelectedUpdate[]): Map<string, { id: string; version: string }> {
  const selection = new Map<string, { id: string; version: string }>();
  for (const update of updates) {
    selection.set(update.id.toLowerCase(), { id: update.id, version: update.version });
  }
  return selection;
}

/** Identifies a check by its selection and the resolved versions it judges against. */
function groupKey(group: SelectionGroup, effective: Map<string, string>): string {
  const selection = [...group.selected].map(([id, entry]): [string, string] => [id, entry.version]);
  return JSON.stringify([sortedEntries(selection), sortedEntries(effective)]);
}

function sortedEntries(entries: Iterable<[string, string]>): Array<[string, string]> {
  return [...entries].sort(([a], [b]) => a.localeCompare(b));
}

function distinctFrameworks(graph: ProjectDependencyGraph | null): string[] {
  return [...new Set((graph?.targets ?? []).map((target) => target.framework))];
}

/** The versions a group's selection sees: the first resolution per package in its frameworks, overlaid by the selection. */
function effectiveVersionsFor(graph: ProjectDependencyGraph | null, group: SelectionGroup): Map<string, string> {
  const effective = new Map<string, string>();
  for (const target of graph?.targets ?? []) {
    if (!targetMatchesTfms(target, group.tfms)) continue;
    for (const [id, version] of target.packages) {
      if (!effective.has(id)) effective.set(id, version);
    }
  }
  for (const [id, entry] of group.selected) effective.set(id, entry.version);
  return effective;
}

type SelectionGroupContext = {
  projectPath: string;
  graph: ProjectDependencyGraph | null;
  group: SelectionGroup;
  restored: RestoredDirectDependenciesWire;
  centralIds: Set<string>;
  transitivePinning: boolean;
  sources: Array<{ Url: string; Username?: string; Password?: string }>;
  detailsCache: Map<string, Promise<Record<string, PackageDependency[]> | null>>;
  signal: AbortSignal | undefined;
  addConflict: (conflict: BatchUpdateConflict) => void;
};

async function checkSelectionGroupAsync(context: SelectionGroupContext): Promise<void> {
  const { graph, group } = context;
  const tfms = group.tfms.length > 0 ? group.tfms : distinctFrameworks(graph);
  const shared = {
    projectPath: context.projectPath,
    selected: group.selected,
    effective: effectiveVersionsFor(graph, group),
    ...BuildConflictConstraints(tfms, context.restored, context.centralIds, context.transitivePinning),
    sources: context.sources,
    detailsCache: context.detailsCache,
    signal: context.signal,
    addConflict: context.addConflict,
  };

  await checkSelectedPackageRangesAsync({ ...shared, tfms });
  if (graph) await checkInstalledPackageRangesAsync({ ...shared, graph, tfms });
}

function BuildConflictConstraints(
  tfms: string[],
  restored: RestoredDirectDependenciesWire,
  centralIds: Set<string>,
  transitivePinning: boolean
): Omit<ConflictCheckContext, "projectPath" | "selected" | "effective" | "sources" | "detailsCache" | "signal" | "addConflict"> {
  return {
    directPackages: new Map(
      tfms.map((tfm) => [tfm, new Set(restored.DirectByTfm[tfm] ?? [])])
    ),
    centralIds: new Set([...centralIds].map((id) => id.toLowerCase())),
    centralTransitivePinning: transitivePinning,
    directKnown: restored.HasDirectSection,
  };
}

/** Adds the dependency step to each conflict so the plan can be applied in order. */
async function ApplyRequirementOrderAsync(conflicts: BatchUpdateConflict[]): Promise<void> {
  if (conflicts.length === 0) return;
  const order = await coreProcess.CallAsync<{ orders: Record<string, { Order: number }> }>(
    "orderRequirements",
    {
      conflicts: conflicts.map((conflict) => ({
        packageId: conflict.BlockedByPackageId,
        requiredBy: conflict.PackageId,
        requiredByVersion: conflict.RequestedVersion,
        range: conflict.RequiredRange,
        requiredVersion: conflict.RequiredVersion ?? conflict.RequiredRange,
        tfm: conflict.Tfm ?? "",
      })),
    }
  );
  for (const conflict of conflicts) {
    const entry = order.orders[conflict.BlockedByPackageId.toLowerCase()];
    if (entry) conflict.Order = entry.Order;
  }
}

async function buildSelectedByProjectAsync(
  updates: BatchUpdateRequest["Updates"]
): Promise<Map<string, SelectedUpdate[]>> {
  const selectedByProject = new Map<string, SelectedUpdate[]>();
  const parsedProjects = new Map<string, Promise<Project | null>>();
  for (const update of updates) {
    for (const projectPath of update.ProjectPaths) {
      const selected = selectedByProject.get(projectPath) ?? [];
      selected.push({
        id: update.PackageId,
        version: update.Version,
        tfms: await updateFrameworksAsync(projectPath, update, parsedProjects),
      });
      selectedByProject.set(projectPath, selected);
    }
  }
  return selectedByProject;
}

/**
 * The frameworks an update covers, read from the parsed project's version line: the unconditional
 * line for an unconditional update, the matching condition otherwise. Empty when unknown (all).
 */
async function updateFrameworksAsync(
  projectPath: string,
  update: BatchUpdateRequest["Updates"][number],
  parsedProjects: Map<string, Promise<Project | null>>
): Promise<string[]> {
  const unconditional = update.Scope === "unconditional";
  if (!unconditional && !update.CpmCondition) return [];
  const condition = unconditional ? "" : update.CpmCondition;
  let pending = parsedProjects.get(projectPath);
  if (!pending) {
    pending = parseProjectAsync(projectPath).catch((err: unknown) => {
      Logger.debug(`checkBatchUpdate: could not parse ${projectPath} for update frameworks`, err);
      return null;
    });
    parsedProjects.set(projectPath, pending);
  }
  const project = await pending;
  const packageId = update.PackageId.toLowerCase();
  const resolution = project?.Packages
    .find((pkg) => pkg.Id.toLowerCase() === packageId)
    ?.CpmResolutions?.find((entry) => (entry.Condition ?? "") === condition);
  return resolution ? resolutionFrameworks(resolution) : [];
}

type ConflictCheckContext = {
  projectPath: string;
  /** Direct package ids per target framework (lower-cased). */
  directPackages: Map<string, Set<string>>;
  /** Central `PackageVersion` ids (lower-cased). */
  centralIds: Set<string>;
  /** `CentralPackageTransitivePinningEnabled` in Directory.Packages.props. */
  centralTransitivePinning: boolean;
  /**
   * False when the assets file carries no direct-dependency section, so the
   * direct/transitive split is unknown and every requirement must be reported.
   */
  directKnown: boolean;
  selected: Map<string, { id: string; version: string }>;
  effective: Map<string, string>;
  sources: Array<{ Url: string; Username?: string; Password?: string }>;
  detailsCache: Map<string, Promise<Record<string, PackageDependency[]> | null>>;
  signal: AbortSignal | undefined;
  addConflict: (conflict: BatchUpdateConflict) => void;
};

type RestoredDirectDependenciesWire = {
  DirectByTfm: Record<string, string[]>;
  HasDirectSection: boolean;
};

type ClosureConflictWire = {
  PackageId: string;
  RequiredByVersion: string;
  RequiredBy: string;
  Range: string;
  RequiredVersion: string;
  Tfm: string;
};

type ClosureResultWire = {
  Conflicts: ClosureConflictWire[];
  Planned: Record<string, string>;
};

async function checkSelectedPackageRangesAsync(
  context: ConflictCheckContext & { tfms: string[] }
): Promise<void> {
  // (1) Ranges declared by the selected versions *and* by everything those
  // requirements pull in — a one-level check reports an incomplete plan.
  const constrained: Record<string, string[]> = {};
  for (const tfm of context.tfms) {
    // Only a direct reference or a transitive pin can hold a package back; a
    // purely transitive package is resolved upward by NuGet.
    const ids = new Set(context.selected.keys());
    if (context.directKnown) {
      for (const id of context.directPackages.get(tfm) ?? []) ids.add(id);
      if (context.centralTransitivePinning) {
        for (const id of context.centralIds) ids.add(id);
      }
    }
    constrained[tfm] = [...ids];
  }

  const proxy = ReadProxyUrl();
  const closure = await coreProcess.CallAsync<ClosureResultWire>(
    "computeRequirementClosure",
    {
      selected: [...context.selected.values()].map((entry) => ({
        id: entry.id,
        version: entry.version,
      })),
      tfms: context.tfms,
      effective: Object.fromEntries(context.effective),
      constrained,
      constrainAll: !context.directKnown,
      maxInspected: 250,
      sources: context.sources.map((source) => ({
        url: source.Url,
        ...(source.Username !== undefined && { username: source.Username }),
        ...(source.Password !== undefined && { password: source.Password }),
        ...(proxy !== undefined && { proxy }),
      })),
    },
    context.signal
  );

  for (const conflict of closure.Conflicts) {
    const resolved = context.effective.get(conflict.PackageId.toLowerCase()) ?? conflict.RequiredVersion;
    context.addConflict({
      PackageId: conflict.RequiredBy,
      RequestedVersion: conflict.RequiredByVersion,
      BlockedByPackageId: conflict.PackageId,
      BlockedByVersion: resolved,
      RequiredRange: conflict.Range,
      RequiredVersion: conflict.RequiredVersion,
      Tfm: conflict.Tfm,
      EffectiveVersion: resolved,
      ProjectPath: context.projectPath,
      Reason: `${conflict.RequiredBy} ${conflict.RequiredByVersion} requires ${conflict.PackageId} ${conflict.Range}, but the graph resolves ${resolved}`,
    });
  }
}

async function checkInstalledPackageRangesAsync(
  context: ConflictCheckContext & { graph: ProjectDependencyGraph; tfms: string[] }
): Promise<void> {
  // (2) Ranges the installed packages of this project declare on the selected packages,
  // judged in the selection's frameworks only.
  const displayIds = new Map(
    [...(await buildDirectPackagesAsync(context.projectPath))].map(([id, entry]) => [id, entry.id])
  );
  const contributions = new Map([[context.projectPath, { tfms: context.tfms }]]);

  for (const [candidateId, entry] of context.selected) {
    const constraints = await collectConstraintsAsync({
      scope: { packageId: candidateId, contributions },
      graphs: [{ projectPath: context.projectPath, graph: context.graph }],
      sources: context.sources,
      detailsCache: context.detailsCache,
      displayIds,
      signal: context.signal,
    });
    const resolved = context.effective.get(candidateId) ?? entry.version;

    for (const constraint of constraints) {
      if (context.selected.has(constraint.PackageId.toLowerCase())) continue;
      if (satisfiesVersionRange(resolved, constraint.Range)) continue;
      context.addConflict({
        PackageId: entry.id,
        RequestedVersion: entry.version,
        BlockedByPackageId: constraint.PackageId,
        BlockedByVersion: constraint.InstalledVersion,
        RequiredRange: constraint.Range,
        EffectiveVersion: resolved,
        ProjectPath: context.projectPath,
        Reason: `${constraint.PackageId} ${constraint.InstalledVersion} requires ${entry.id} ${constraint.Range}`,
      });
    }
  }
}

async function buildDirectPackagesAsync(
  projectPath: string
): Promise<Map<string, { id: string; versions: Set<string> }>> {
  const direct = new Map<string, { id: string; versions: Set<string> }>();
  try {
    const parsedProject = await parseProjectAsync(projectPath);
    for (const pkg of parsedProject.Packages) {
      direct.set(pkg.Id.toLowerCase(), { id: pkg.Id, versions: new Set([pkg.Version]) });
    }
  } catch (err) {
    Logger.debug(`checkBatchUpdate: could not parse ${projectPath} for display names`, err);
  }
  return direct;
}

async function searchAcrossSourcesAsync(
  sources: Array<{ Url: string }>,
  request: GetPackagesRequest,
  signal?: AbortSignal
): Promise<Package[]> {
  let completed = 0;
  const promises = sources.map(async (source) => {
    try {
      const api = await nugetApiFactory.GetSourceApiAsync(source.Url);
      const result = await api.GetPackagesAsync(
        request.Filter,
        request.Prerelease,
        request.Skip,
        request.Take,
        signal
      );
      // A search result is shown without a single selected source; carry the source that
      // produced it so the Details panel can load dependencies.
      for (const pkg of result.data) {
        pkg.SourceUrl = source.Url;
      }
      return result;
    } catch (error) {
      Logger.error(`getPackages: Failed to fetch from ${source.Url}`, error);
      return { data: [] as Package[] };
    } finally {
      completed++;
      StatusBarUtils.show((completed / sources.length) * 100, "Loading packages...");
    }
  });

  const results = await Promise.all(promises);
  const keptById = new Map<string, Package>();
  for (const result of results) {
    for (const pkg of result.data) {
      const kept = keptById.get(pkg.Id);
      if (!kept) {
        keptById.set(pkg.Id, pkg);
        continue;
      }

      // The first feed to answer keeps the row; a later one only lends popularity
      // data when the kept copy has none. Versions and description stay put.
      if (kept.TotalDownloads === null) {
        MergePopularityDownloadCounts(kept, pkg);
      }
    }
  }
  return [...keptById.values()];
}

/**
 * Copies popularity metadata from `donor` onto `target` in place, without touching the
 * identity of the row: versions keep their list, and only their per-version counts are
 * filled where the donor knows a version the target already has.
 *
 * Returns false when the donor publishes no total, i.e. it has nothing to lend.
 */
function MergePopularityDownloadCounts(target: Package, donor: Package): boolean {
  if (donor.TotalDownloads === null) return false;

  target.TotalDownloads = donor.TotalDownloads;
  target.Verified = donor.Verified;

  const donorDownloads = new Map<string, number | null>();
  for (const version of donor.Versions) {
    donorDownloads.set(version.Version.toLowerCase(), version.Downloads ?? null);
  }

  for (const version of target.Versions) {
    const downloads = donorDownloads.get(version.Version.toLowerCase());
    if (downloads !== undefined && downloads !== null) {
      version.Downloads = downloads;
    }
  }

  return true;
}

async function fetchPackagesFromUrlAsync(
  url: string,
  request: GetPackagesRequest,
  signal?: AbortSignal
): Promise<{ data: Package[] }> {
  Logger.info(`getPackages: Fetching from ${url} with filter '${request.Filter}'`);
  const api = await nugetApiFactory.GetSourceApiAsync(url);
  const packages = await api.GetPackagesAsync(
    request.Filter,
    request.Prerelease,
    request.Skip,
    request.Take,
    signal
  );
  for (const pkg of packages.data) {
    pkg.SourceUrl = url;
  }
  Logger.info(`getPackages: Successfully fetched ${packages.data.length} packages`);
  return packages;
}

async function fetchPackageFromAnySourceAsync(
  request: GetPackageRequest,
  signal?: AbortSignal
): Promise<Result<GetPackageResponse>> {
  const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
  const sources = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(workspaceRoots);

  let primary: GetPackageResponse | undefined;
  let primaryIndex = -1;

  for (const [index, source] of sources.entries()) {
    try {
      const result = await fetchPackageFromSourceAsync(source.Url, request, signal);
      if (!result.ok) {
        Logger.warn(`getPackage: ${request.Id} not in ${source.Url}, trying next`);
        continue;
      }

      // A feed that publishes popularity data is the whole answer; the source badge
      // and version list stay its own.
      if (result.value.Package.TotalDownloads !== null) return result;
      primary = result.value;
      primaryIndex = index;
      break;
    } catch {
      Logger.warn(`getPackage: ${request.Id} not in ${source.Url}, trying next`);
    }
  }

  if (primary === undefined) {
    return fail("Failed to fetch package from any source");
  }

  // The serving feed has no download data (an offline folder feed, for example):
  // another configured feed that knows the package lends its popularity counts.
  await mergePopularityFromRemainingSourcesAsync(primary, sources, primaryIndex + 1, request, signal);
  return ok(primary);
}

async function mergePopularityFromRemainingSourcesAsync(
  primary: GetPackageResponse,
  sources: Array<{ Url: string }>,
  startIndex: number,
  request: GetPackageRequest,
  signal?: AbortSignal
): Promise<void> {
  for (const source of sources.slice(startIndex)) {
    try {
      const donor = await fetchPackageFromSourceAsync(source.Url, request, signal);
      if (donor.ok && MergePopularityDownloadCounts(primary.Package, donor.value.Package)) {
        return;
      }
    } catch {
      Logger.warn(`getPackage: ${request.Id} has no popularity data in ${source.Url}`);
    }
  }
}

async function fetchPackageFromSourceAsync(
  url: string,
  request: GetPackageRequest,
  signal?: AbortSignal
): Promise<Result<GetPackageResponse>> {
  const api = await nugetApiFactory.GetSourceApiAsync(url);
  if (request.ForceReload) {
    api.ClearPackageCache(request.Id);
  }
  const packageResult = await api.GetPackageAsync(request.Id, request.Prerelease, signal);
  if (packageResult.isError || !packageResult.data) {
    return fail("Failed to fetch package");
  }
  return ok({ Package: packageResult.data, SourceUrl: url });
}

function createScanReporter(scanId: string | undefined): ScanReporter {
  return (stage: string, percent: number, completed = 0, total = 0): void => {
    if (scanId) ScanProgress.Report(scanId, stage, percent, completed, total);
  };
}

async function validateOutdatedRequestAsync(request: GetOutdatedPackagesRequest): Promise<string | null> {
  if (!request.ProjectPaths?.length) return null;
  const outsideWorkspace = await findOutsideWorkspaceAsync(request.ProjectPaths);
  return outsideWorkspace ? `Project path is outside the workspace: ${outsideWorkspace}` : null;
}

/**
 * The `ProjectPaths` list the scan cache key uses.
 *
 * The badge asks for the scan with no project paths and the views ask with every project they
 * discovered, which is the same scan over the same workspace. Keying them apart made the views
 * start a second full metadata walk and then cancel it; a requested list that covers exactly the
 * known project files is therefore keyed as `[]`, so both attach to one run. Anything else - an
 * unknown snapshot, or a genuine subset such as a single project's update - keys unchanged.
 */
function canonicalScanProjectPaths(projectPaths: string[] | undefined): string[] {
  if (!projectPaths?.length) return [];
  const known = workspaceSnapshot.knownProjectFiles();
  if (!known?.length || projectPaths.length !== known.length) return projectPaths;

  const knownFiles = new Set(known.map((file) => path.normalize(file)));
  const coversWorkspace = projectPaths.every((file) => knownFiles.has(path.normalize(file)));
  return coversWorkspace ? [] : projectPaths;
}

type PreparedOutdatedScan =
  | { kind: "empty" }
  | { kind: "cached"; cached: GetOutdatedPackagesResponse }
  | {
      kind: "ready";
      sources: Array<{ Name: string; Url: string; Patterns?: string[] }>;
      settings: ReturnType<typeof getCpmSettings>;
      cacheKey: string;
    };

async function prepareOutdatedScanAsync(
  request: GetOutdatedPackagesRequest,
  scanCache: ScanCacheStore,
  report: ScanReporter
): Promise<PreparedOutdatedScan> {
  const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
  let sources = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(workspaceRoots);
  if (request.SourceUrl) {
    sources = sources.filter((source) => source.Url === request.SourceUrl);
  }
  if (sources.length === 0) return { kind: "empty" };

  const settings = getCpmSettings();
  // The badge sends no project paths while the views send every discovered path; both describe the
  // same scan, so a full-coverage list is keyed as `[]` and the views attach to the badge's run.
  const projectPaths = canonicalScanProjectPaths(request.ProjectPaths);
  const cacheKey = BuildScanCacheKey({
    workspaceRoots,
    projectPaths,
    sourceUrls: sources.map((source) => source.Url),
    prerelease: request.Prerelease,
    excludeGlobs: settings.excludeGlobs,
  });

  if (request.PreferCache && !request.ForceReload) {
    const cached = await scanCache.LoadAsync(cacheKey);
    return { kind: "cached", cached: buildCachedOutdatedResponse(cached) };
  }

  // Discovery itself happens in the shared snapshot; the stage is reported here so a poller sees
  // the scan moving before the first parsed project comes back.
  report("Reading project files…", 4);
  return { kind: "ready", sources, settings, cacheKey };
}

function buildCachedOutdatedResponse(
  cached: Awaited<ReturnType<ScanCacheStore["LoadAsync"]>>
): GetOutdatedPackagesResponse {
  if (!cached) return { Packages: [], FromCache: true };
  const response: GetOutdatedPackagesResponse = {
    Packages: cached.Packages,
    FromCache: true,
    ScannedAt: cached.ScannedAt,
  };
  if (cached.BlockedPackages.length > 0) response.BlockedPackages = cached.BlockedPackages;
  Logger.info(`getOutdatedPackages: Served ${cached.Packages.length} package(s) from the last scan`);
  return response;
}

async function parseOutdatedProjectsAsync(
  request: GetOutdatedPackagesRequest,
  report: ScanReporter,
  signal?: AbortSignal
): Promise<Project[]> {
  const parseStarted = Date.now();
  report("Parsing projects…", 4, 0, 0);

  // One parse for the whole workspace, shared with every other tab. A `ProjectPaths` request
  // filters that snapshot instead of asking the core for the same projects again.
  const { projects, projectFiles, failedPaths } = await loadSnapshotProjectsAsync({
    ...(request.ProjectPaths?.length ? { projectPaths: request.ProjectPaths } : {}),
    ...(signal !== undefined && { signal }),
    onProgress: (completed, total) => {
      report(
        `Parsing projects (${completed}/${total})…`,
        4 + (26 * completed) / Math.max(1, total),
        completed,
        total
      );
    },
  });

  if (failedPaths.length > 0 || projects.length !== projectFiles.length) {
    Logger.debug(
      `getOutdatedPackages: ${projectFiles.length - projects.length} project(s) could not be parsed` +
      ` (${failedPaths.length} timed out)`
    );
  }

  const tfmSources = new Map<string, number>();
  for (const project of projects) {
    const source = project.TfmSource ?? "unknown";
    tfmSources.set(source, (tfmSources.get(source) ?? 0) + 1);
  }
  const tfmSourceSummary =
    [...tfmSources].map(([source, count]) => `${source}=${count}`).join(", ") || "none";
  Logger.info(
    `getOutdatedPackages: Parsed ${projects.length} project(s) in ${Date.now() - parseStarted}ms` +
    ` (TFM sources: ${tfmSourceSummary})`
  );
  return projects;
}

type InstalledState = {
  installedMap: Map<string, InstalledPackageEntry>;
  multiMajor: boolean;
  /** Every scanned project, so a constraint check can read each project's graph once. */
  projectPaths: string[];
  /** Package id (lowercase) to the id as the project files spell it. */
  displayIds: Map<string, string>;
};

function buildInstalledState(projects: Project[]): InstalledState {
  const installedMap = new Map<string, InstalledPackageEntry>();
  const displayIds = new Map<string, string>();
  const majors = new Set<number>();
  for (const project of projects) {
    addProjectMajors(project, majors);
    for (const pkg of project.Packages) {
      const lowerId = pkg.Id.toLowerCase();
      if (!displayIds.has(lowerId)) displayIds.set(lowerId, pkg.Id);
      addInstalledPackage(project, pkg, installedMap);
    }
  }
  return {
    installedMap,
    multiMajor: majors.size > 1,
    projectPaths: projects.map((project) => project.Path),
    displayIds,
  };
}

/** The .NET majors a project targets, from its frameworks and its per-line CPM frameworks. */
function addProjectMajors(project: Project, majors: Set<number>): void {
  const frameworks = [
    ...(project.TargetFrameworks ?? []),
    ...project.Packages.flatMap((pkg) => (pkg.CpmResolutions ?? []).map((resolution) => resolution.Tfm)),
  ];
  for (const framework of frameworks) {
    const major = getTfmMajorVersion(framework);
    if (major !== null) majors.add(major);
  }
}

function addInstalledPackage(
  project: Project,
  pkg: ProjectPackage,
  installedMap: Map<string, InstalledPackageEntry>
): void {
  if (pkg.IsPinned) return;

  // A package with framework-scoped versions intentionally has no single
  // `pkg.Version`; use its per-TFM resolutions instead of dropping it.
  const resolutions = pkg.CpmResolutions?.length
    ? pkg.CpmResolutions
    : [{
        Tfm: "",
        Version: pkg.Version,
        Condition: "",
        ConditionLabel: "",
        Matched: true,
      }];

  for (const resolution of resolutions) {
    if (!resolution.Version) continue;
    mergeInstalledEntry(project, pkg, resolution, installedMap);
  }
}

/** The row's lane major: TFM when present, else the lowest major of the project's TFMs. */
function computeLaneMajor(project: Project, tfm: string): number | null {
  const frameworks = tfm ? [tfm] : (project.TargetFrameworks ?? []);
  const majors = frameworks
    .map((framework) => getTfmMajorVersion(framework))
    .filter((major): major is number => major !== null);
  return majors.length > 0 ? Math.min(...majors) : null;
}

/**
 * The row's target frameworks that parse to a .NET major, for the compatibility gate.
 * Uses the resolution TFM when it is a real framework name, otherwise every parseable
 * `TargetFramework` of the contributing project.
 */
function collectRowFrameworks(project: Project, tfm: string): Set<string> {
  const result = new Set<string>();
  if (tfm && getTfmMajorVersion(tfm) !== null) {
    result.add(tfm);
    return result;
  }
  for (const framework of project.TargetFrameworks ?? []) {
    if (getTfmMajorVersion(framework) !== null) result.add(framework);
  }
  return result;
}

/** Folds one more project into a row that another project already contributed to. */
function addProjectToInstalledEntry(
  existing: InstalledPackageEntry,
  project: Project,
  resolution: CpmResolution,
  projectInfo: { Name: string; Path: string; Version: string }
): void {
  existing.projects.push(projectInfo);
  existing.contributions.set(project.Path, {
    version: resolution.Version,
    tfms: resolutionFrameworks(resolution),
  });
  existing.matched = existing.matched && resolution.Matched;
  if (compareVersions(resolution.Version, existing.version) < 0) {
    existing.version = resolution.Version;
  }
  const incomingLane = computeLaneMajor(project, resolution.Tfm);
  if (incomingLane !== null && (existing.laneMajor === null || incomingLane < existing.laneMajor)) {
    existing.laneMajor = incomingLane;
  }
  for (const framework of collectRowFrameworks(project, resolution.Tfm)) {
    existing.frameworks.add(framework);
  }
}

function mergeInstalledEntry(
  project: Project,
  pkg: ProjectPackage,
  resolution: CpmResolution,
  installedMap: Map<string, InstalledPackageEntry>
): void {
  const key = `${pkg.Id}\0${resolution.Condition}`;
  const existing = installedMap.get(key);
  const projectInfo = { Name: project.Name, Path: project.Path, Version: resolution.Version };
  const contribution = { version: resolution.Version, tfms: resolutionFrameworks(resolution) };

  if (existing) {
    addProjectToInstalledEntry(existing, project, resolution, projectInfo);
    return;
  }

  installedMap.set(key, {
    version: resolution.Version,
    condition: resolution.Condition,
    framework: resolution.Tfm,
    laneMajor: computeLaneMajor(project, resolution.Tfm),
    frameworks: collectRowFrameworks(project, resolution.Tfm),
    conditionLabel: resolution.ConditionLabel,
    matched: resolution.Matched,
    projects: [projectInfo],
    contributions: new Map([[project.Path, contribution]]),
  });
}

type OutdatedCandidateParams = {
  installedMap: Map<string, InstalledPackageEntry>;
  sources: Array<{ Name: string; Url: string; Patterns?: string[] }>;
  request: GetOutdatedPackagesRequest;
  settings: ReturnType<typeof getCpmSettings>;
  multiMajor: boolean;
  signal: AbortSignal | undefined;
  report: (stage: string, percent: number, completed?: number, total?: number) => void;
  /** Shared across rows so two rows of the same package/version set cost one request. */
  compatibilityCache: Map<string, Promise<Map<string, VersionCompatibility> | null>>;
};

async function collectOutdatedCandidatesAsync(params: OutdatedCandidateParams): Promise<OutdatedCandidate[]> {
  const installedKeys = Array.from(params.installedMap.keys());
  const configuredConcurrency = getSetting<number>("updateCheckConcurrency", 8);
  const batchSize = Number.isFinite(configuredConcurrency)
    ? Math.min(32, Math.max(1, Math.trunc(configuredConcurrency)))
    : 8;
  const latestCache = new Map<string, Promise<Awaited<ReturnType<typeof getLatestVersionAsync>>>>();
  const candidates: OutdatedCandidate[] = [];
  const latestStarted = Date.now();
  params.report(`Checking latest versions (0/${installedKeys.length})…`, 30, 0, installedKeys.length);

  for (let i = 0; i < installedKeys.length; i += batchSize) {
    if (params.signal?.aborted) break;
    const batch = installedKeys.slice(i, i + batchSize);
    const checked = i + batch.length;
    const progress = Math.round((checked / installedKeys.length) * 100);
    StatusBarUtils.show(progress, `Checking updates (${checked}/${installedKeys.length})...`);
    params.report(
      `Checking latest versions (${checked}/${installedKeys.length})…`,
      30 + (60 * checked) / Math.max(1, installedKeys.length),
      checked,
      installedKeys.length
    );

    await Promise.allSettled(
      batch.map((key) => buildOutdatedCandidateAsync(key, params, latestCache, candidates))
    );
  }

  Logger.info(
    `getOutdatedPackages: Latest-version checks took ${Date.now() - latestStarted}ms for ${installedKeys.length} package(s)`
  );
  return candidates;
}

async function buildOutdatedCandidateAsync(
  key: string,
  params: OutdatedCandidateParams,
  latestCache: Map<string, Promise<Awaited<ReturnType<typeof getLatestVersionAsync>>>>,
  candidates: OutdatedCandidate[]
): Promise<void> {
  if (params.signal?.aborted) return;
  const installed = params.installedMap.get(key)!;
  // Extract the real package ID from the composite key (before the null-byte separator)
  const packageId = key.split("\0")[0]!;
  const lookupKey = `${packageId}\0${params.request.Prerelease}`;
  if (!latestCache.has(lookupKey)) {
    latestCache.set(
      lookupKey,
      getLatestVersionAsync(packageId, params.request.Prerelease, params.sources, params.signal)
    );
  }
  const latest = await latestCache.get(lookupKey)!;
  if (params.signal?.aborted) return;
  if (!latest || compareVersions(latest.version, installed.version) <= 0) return;

  let available = selectAvailableVersions(latest, installed, packageId, params.settings, params.multiMajor);
  if (available.length === 0) return;
  const suppressOverall = params.multiMajor
    && !params.settings.allowMajorOverride
    && installed.laneMajor !== null
    && isFrameworkAlignedPackage(packageId, params.settings.alignedPatterns);
  let overallVersion: string | undefined = suppressOverall ? undefined : latest.version;

  const gated = await applyCompatibilityGateAsync(
    packageId,
    installed,
    latest.sourceUrl,
    available,
    overallVersion,
    params.compatibilityCache,
    params.signal
  );
  if (gated.aborted) return;
  available = gated.available;
  overallVersion = gated.overallVersion;

  if (available.length === 0) return;
  candidates.push({
    packageId,
    installed,
    latest,
    available,
    ...(overallVersion !== undefined ? { overallVersion } : {}),
  });
}

/**
 * The Updates-scan side of the framework gate: only cross-major candidates are checked, and only
 * when the row's frameworks are known. A version whose declared TFM cannot serve the row is
 * dropped; a known-incompatible overall version is suppressed. Fails open (leaves the candidate
 * set unchanged) when there is nothing to prove or the feed has no framework data.
 */
async function applyCompatibilityGateAsync(
  packageId: string,
  installed: InstalledPackageEntry,
  sourceUrl: string,
  available: string[],
  overallVersion: string | undefined,
  cache: Map<string, Promise<Map<string, VersionCompatibility> | null>>,
  signal: AbortSignal | undefined
): Promise<{ available: string[]; overallVersion: string | undefined; aborted: boolean }> {
  const installedMajor = getVersionMajor(installed.version);
  if (installedMajor === null || installed.frameworks.size === 0) {
    return { available, overallVersion, aborted: false };
  }

  const crossMajor = new Set<string>();
  for (const version of available) {
    const major = getVersionMajor(version);
    if (major !== null && major > installedMajor) crossMajor.add(version);
  }
  if (overallVersion !== undefined) {
    const major = getVersionMajor(overallVersion);
    if (major !== null && major > installedMajor) crossMajor.add(overallVersion);
  }
  if (crossMajor.size === 0) {
    return { available, overallVersion, aborted: false };
  }

  const frameworks = Array.from(installed.frameworks);
  const versions = Array.from(crossMajor).sort(compareVersions);
  const compatibility = await getCachedCompatibilityAsync(cache, sourceUrl, packageId, frameworks, versions, signal);
  if (signal?.aborted) return { available, overallVersion, aborted: true };
  if (!compatibility) return { available, overallVersion, aborted: false };

  const nextAvailable = available.filter((version) => !isKnownIncompatible(compatibility, version));
  const nextOverall = overallVersion !== undefined && isKnownIncompatible(compatibility, overallVersion)
    ? undefined
    : overallVersion;
  return { available: nextAvailable, overallVersion: nextOverall, aborted: false };
}

function selectAvailableVersions(
  latest: { version: string; versions: string[] },
  installed: InstalledPackageEntry,
  packageId: string,
  settings: ReturnType<typeof getCpmSettings>,
  multiMajor: boolean
): string[] {
  const laneMajor = installed.laneMajor;
  const aligned = laneMajor !== null && isFrameworkAlignedPackage(packageId, settings.alignedPatterns);
  // Search results occasionally omit the version list; the reported latest
  // version must still be considered.
  const allVersions = latest.versions.length > 0 ? latest.versions : [latest.version];
  if (!aligned) {
    return allVersions
      .filter((version) => compareVersions(version, installed.version) > 0)
      .sort(compareVersions);
  }
  const laneVersions = allVersions.filter((version) => getVersionMajor(version) === laneMajor);
  const newerLane = laneVersions.filter((version) => compareVersions(version, installed.version) > 0);
  // Strict lanes: in a multi-.NET-major scope with no override, only the row's
  // own major line is offered - no fallback to the overall latest.
  if (multiMajor && !settings.allowMajorOverride) {
    return newerLane.sort(compareVersions);
  }
  // Single-major scope or explicit override: keep the historical fallback - when
  // the lane has no newer version, the overall latest is still offered.
  const pool = newerLane.length > 0 ? laneVersions : allVersions;
  return pool
    .filter((version) => compareVersions(version, installed.version) > 0)
    .sort(compareVersions);
}

type OutdatedConstraintParams = {
  candidates: OutdatedCandidate[];
  projectPaths: string[];
  displayIds: ReadonlyMap<string, string>;
  sources: Array<{ Url: string }>;
  signal: AbortSignal | undefined;
  report: (stage: string, percent: number, completed?: number, total?: number) => void;
};

async function applyOutdatedConstraintsAsync(
  params: OutdatedConstraintParams
): Promise<{ outdated: OutdatedPackage[]; blocked: NonNullable<GetOutdatedPackagesResponse["BlockedPackages"]> }> {
  const outdated: OutdatedPackage[] = [];
  const blocked: NonNullable<GetOutdatedPackagesResponse["BlockedPackages"]> = [];
  const detailsCache = new Map<string, Promise<Record<string, PackageDependency[]> | null>>();

  const constraintStarted = Date.now();
  const graphs = await loadScanGraphsAsync(params.projectPaths);
  const total = params.candidates.length;
  let completed = 0;
  params.report(`Checking dependency constraints (0/${total})…`, 90, 0, total);

  for (const candidate of params.candidates) {
    if (params.signal?.aborted) break;
    const constraints = await collectConstraintsAsync({
      scope: {
        packageId: candidate.packageId.toLowerCase(),
        contributions: candidate.installed.contributions,
      },
      graphs,
      sources: params.sources,
      detailsCache,
      displayIds: params.displayIds,
      signal: params.signal,
    });
    completed += 1;
    params.report(
      `Checking dependency constraints (${completed}/${total})…`,
      90 + (8 * completed) / Math.max(1, total),
      completed,
      total
    );
    applyCandidateConstraints(candidate, constraints, outdated, blocked);
  }

  outdated.sort((a, b) => a.Id.localeCompare(b.Id));
  blocked.sort((a, b) => a.Id.localeCompare(b.Id));
  params.report("Preparing results…", 99);
  Logger.info(
    `getOutdatedPackages: Dependency-constraint checks took ${Date.now() - constraintStarted}ms`
  );
  return { outdated, blocked };
}

/** Each scanned project's graph, read once for the whole scan. A project without assets is skipped. */
async function loadScanGraphsAsync(projectPaths: string[]): Promise<ProjectGraphEntry[]> {
  const loaded = await Promise.all(
    projectPaths.map(async (projectPath) => ({
      projectPath,
      graph: await loadProjectDependencyGraphAsync(projectPath),
    }))
  );
  return loaded.flatMap(({ projectPath, graph }) => (graph ? [{ projectPath, graph }] : []));
}

function applyCandidateConstraints(
  candidate: OutdatedCandidate,
  constraints: PackageConstraint[],
  outdated: OutdatedPackage[],
  blocked: NonNullable<GetOutdatedPackagesResponse["BlockedPackages"]>
): void {
  const latestAvailable = candidate.available[candidate.available.length - 1]!;
  const satisfying = constraints.length === 0
    ? latestAvailable
    : findLatestSatisfyingVersion(candidate.available, constraints);

  if (!satisfying || compareVersions(satisfying, candidate.installed.version) <= 0) {
    blocked.push(buildBlockedEntry(candidate, constraints, latestAvailable));
    return;
  }

  outdated.push(buildOutdatedEntry(candidate, constraints, satisfying));
}

function buildBlockedEntry(
  candidate: OutdatedCandidate,
  constraints: PackageConstraint[],
  latestAvailable: string
): NonNullable<GetOutdatedPackagesResponse["BlockedPackages"]>[number] {
  // Only the ranges that reject the offered version hold the row back; a satisfied range is not a reason.
  const violated = constraints.filter((constraint) => !satisfiesVersionRange(latestAvailable, constraint.Range));
  const reason = formatConstraintReason(violated);
  Logger.info(
    `getOutdatedPackages: Holding ${candidate.packageId} at ${candidate.installed.version} — ${reason}`
  );
  return {
    Id: candidate.packageId,
    InstalledVersion: candidate.installed.version,
    BlockedVersion: latestAvailable,
    Reason: reason,
    BlockedBy: violated.map((constraint) => ({
      PackageId: constraint.PackageId,
      InstalledVersion: constraint.InstalledVersion,
      Range: constraint.Range,
    })),
  };
}

function buildOutdatedEntry(
  candidate: OutdatedCandidate,
  constraints: PackageConstraint[],
  satisfying: string
): OutdatedPackage {
  const entry: OutdatedPackage = {
    Id: candidate.packageId,
    InstalledVersion: candidate.installed.version,
    LatestVersion: satisfying,
    Projects: candidate.installed.projects,
    SourceUrl: candidate.latest.sourceUrl,
    SourceName: candidate.latest.sourceName,
    TotalDownloads: candidate.latest.totalDownloads ?? null,
    Verified: candidate.latest.verified ?? null,
  };
  const installed = candidate.installed;
  if (installed.condition) entry.CpmCondition = installed.condition;
  if (installed.framework) entry.CpmFramework = installed.framework;
  if (installed.conditionLabel) entry.CpmConditionLabel = installed.conditionLabel;
  if (!installed.matched) entry.CpmMatched = false;
  if (candidate.overallVersion !== undefined && compareVersions(candidate.overallVersion, satisfying) > 0) {
    entry.LatestOverallVersion = candidate.overallVersion;
  }

  if (candidate.overallVersion !== undefined) {
    const violated = constraints.filter(
      (constraint) => !satisfiesVersionRange(candidate.overallVersion!, constraint.Range)
    );
    if (violated.length > 0) {
      entry.BlockedBy = violated.map((constraint) => ({
        PackageId: constraint.PackageId,
        InstalledVersion: constraint.InstalledVersion,
        Range: constraint.Range,
      }));
    }
  }
  return entry;
}

async function saveOutdatedScanAsync(
  scanCache: ScanCacheStore,
  cacheKey: string,
  outdated: OutdatedPackage[],
  blocked: NonNullable<GetOutdatedPackagesResponse["BlockedPackages"]>,
  epoch: number
): Promise<void> {
  await scanCache.SaveAsync({
    Key: cacheKey,
    ScannedAt: new Date().toISOString(),
    Packages: outdated,
    BlockedPackages: blocked,
  }, epoch);
}

type OutdatedScanContext = {
  request: GetOutdatedPackagesRequest;
  prepared: Extract<PreparedOutdatedScan, { kind: "ready" }>;
  scanCache: ScanCacheStore;
  /** When the caller started waiting, so the total time includes the pre-flight work. */
  scanStarted: number;
};

/**
 * The scan body itself: projects, candidates, dependency constraints, persisted result.
 *
 * Extracted so a coordinator run and any direct caller execute exactly the same steps; the
 * coordinator decides *whether* a scan happens, this decides what it does.
 */
async function runOutdatedScanAsync(
  context: OutdatedScanContext,
  report: ScanReporter,
  signal: AbortSignal
): Promise<GetOutdatedPackagesResponse> {
  const { request, prepared } = context;
  // Captured before parsing: if a mutation lands while this scan runs, the result describes the
  // pre-mutation workspace and must be persisted under the epoch it started with, so the next read
  // refuses it instead of repainting the pre-update list.
  const scanEpoch = CurrentScanCacheEpoch();
  const projects = await parseOutdatedProjectsAsync(request, report, signal);
  const state = buildInstalledState(projects);
  Logger.info(`getOutdatedPackages: ${state.installedMap.size} unique packages to check`);

  const candidates = await collectOutdatedCandidatesAsync({
    installedMap: state.installedMap,
    sources: prepared.sources,
    request,
    settings: prepared.settings,
    multiMajor: state.multiMajor,
    signal,
    report,
    compatibilityCache: new Map(),
  });

  const { outdated, blocked } = await applyOutdatedConstraintsAsync({
    candidates,
    projectPaths: state.projectPaths,
    displayIds: state.displayIds,
    sources: prepared.sources,
    signal,
    report,
  });

  await saveOutdatedScanAsync(context.scanCache, prepared.cacheKey, outdated, blocked, scanEpoch);
  Logger.info(
    `getOutdatedPackages: Found ${outdated.length} outdated packages, ${blocked.length} held back in ${Date.now() - context.scanStarted}ms total`
  );

  const response: GetOutdatedPackagesResponse = { Packages: outdated };
  if (blocked.length > 0) response.BlockedPackages = blocked;
  return response;
}

/**
 * Fans one scan's stage out to `ScanProgress` and, when the scan runs as a job, to the job.
 *
 * Without `jobReport` the reporter is exactly what the direct call has always used. Inside the
 * coordinator run this wraps the coordinator's own reporter instead of `ScanProgress` directly: the
 * coordinator already fans out to every attached `ScanId`, so reporting there too would double up.
 */
function withJobProgress(report: ScanReporter, jobReport: JobReporter | undefined): ScanReporter {
  if (!jobReport) return report;
  return (stage, percent, completed = 0, total = 0): void => {
    report(stage, percent, completed, total);
    jobReport(stage, percent);
  };
}

/** Either the request is already answered, or the shared run has nothing left to prepare. */
type OutdatedScanPreflight =
  | { kind: "done"; result: Result<GetOutdatedPackagesResponse> }
  | { kind: "ready"; prepared: Extract<PreparedOutdatedScan, { kind: "ready" }> };

/**
 * Everything before the shared run: validate the request, then either answer it without scanning
 * (nothing configured to scan, or a cache-only read) or hand back what the scan needs.
 */
async function preflightOutdatedScanAsync(
  request: GetOutdatedPackagesRequest,
  scanCache: ScanCacheStore,
  report: ScanReporter
): Promise<OutdatedScanPreflight> {
  const validationError = await validateOutdatedRequestAsync(request);
  if (validationError) return { kind: "done", result: fail(validationError) };
  if (request.ForceReload) nugetApiFactory.ClearCache(true);

  const prepared = await prepareOutdatedScanAsync(request, scanCache, report);
  if (prepared.kind === "empty") return { kind: "done", result: ok({ Packages: [] }) };
  if (prepared.kind === "cached") return { kind: "done", result: ok(prepared.cached) };
  return { kind: "ready", prepared };
}

/**
 * The scan behind both `getOutdatedPackagesAsync` and the `outdatedScan` job.
 *
 * `jobReport` is the job's stage/percent sink. Without it the scan reports only through
 * `ScanProgress` for the request's `ScanId`, which is exactly what the direct call always did;
 * with it the same stages also drive the job, so a client can poll a scan that outlives any request
 * deadline. Everything else - validation, `ForceReload`, `PreferCache`, the persisted scan cache and
 * the single-flight coordinator - is identical for both entry points, so a job cannot scan
 * differently from a request.
 *
 * A caller that only *joins* an in-flight run gets its progress from `ScanProgress` (its `ScanId`),
 * not from this function: the coordinator hands the run callback to the caller that started the scan.
 */
async function runOutdatedPackagesAsync(
  request: GetOutdatedPackagesRequest,
  scanCache: ScanCacheStore,
  signal: AbortSignal | undefined,
  jobReport?: JobReporter
): Promise<Result<GetOutdatedPackagesResponse>> {
  Logger.info("getOutdatedPackages: Checking for outdated packages");
  StatusBarUtils.show(0, "Checking for updates...");
  const scanStarted = Date.now();
  const scanId = request.ScanId;

  try {
    if (scanId) ScanProgress.Begin(scanId, "Resolving package sources…");
    const preflight = await preflightOutdatedScanAsync(
      request,
      scanCache,
      withJobProgress(createScanReporter(scanId), jobReport)
    );
    if (preflight.kind === "done") return preflight.result;

    // The badge, the packages view and the Updates tab all ask for the same scan at activation.
    // One coordinator run answers all of them, so a 463-project workspace runs one scan instead of
    // three racing the core's deadline.
    const prepared = preflight.prepared;
    const response = await outdatedScans.RunAsync(
      {
        key: prepared.cacheKey,
        forceReload: request.ForceReload === true,
        scanIds: scanId ? [scanId] : [],
        run: (sharedReport, sharedSignal) =>
          runOutdatedScanAsync(
            { request, prepared, scanCache, scanStarted },
            withJobProgress(sharedReport, jobReport),
            sharedSignal
          ),
      },
      signal
    );
    return ok(response);
  } catch (err) {
    if (isCancellation(err) || signal?.aborted) {
      // The webview cancelled the request (`rpc-cancel`) or the job signal fired; the shared scan
      // keeps running, so a cancel is a debug line, not an error.
      Logger.debug("getOutdatedPackages: Cancelled by the caller");
      return fail(CANCELLED_ERROR);
    }
    const message = err instanceof Error ? err.message : String(err);
    Logger.error("getOutdatedPackages: Failed", err);
    return fail(`Failed to check for outdated packages: ${message}`);
  } finally {
    if (scanId) ScanProgress.Complete(scanId);
    StatusBarUtils.hide();
  }
}

async function validateProjectPathsAsync(projectPaths: string[] | undefined): Promise<string | null> {
  if (!projectPaths?.length) return null;
  const outsideWorkspace = await findOutsideWorkspaceAsync(projectPaths);
  return outsideWorkspace ? `Project path is outside the workspace: ${outsideWorkspace}` : null;
}

/**
 * Projects for a report tab (inconsistencies, vulnerabilities).
 *
 * `projectPaths` restricts the shared snapshot; it never re-discovers or re-parses the workspace,
 * and it keeps the exclude globs and the solution-free discovery the snapshot already applied.
 */
async function parseProjectsForScanAsync(
  projectPaths: string[] | undefined,
  logLabel: string,
  signal?: AbortSignal
): Promise<{ projects: Project[]; anyCpmEnabled: boolean }> {
  const { projects, projectFiles, failedPaths } = await loadSnapshotProjectsAsync({
    ...(projectPaths?.length ? { projectPaths } : {}),
    ...(signal !== undefined && { signal }),
  });

  if (failedPaths.length > 0 || projects.length !== projectFiles.length) {
    Logger.debug(
      `${logLabel}: ${projectFiles.length - projects.length} project(s) could not be parsed` +
      ` (${failedPaths.length} timed out)`
    );
  }

  return { projects, anyCpmEnabled: projects.some((project) => project.CpmEnabled) };
}

type ConsistencyEntry = {
  packageId: string;
  framework: string;
  condition: string;
  conditionLabel: string;
  versions: Map<string, Array<{ Name: string; Path: string }>>;
};

function buildVersionConsistencyMap(projects: Project[]): Map<string, ConsistencyEntry> {
  // Key: "packageId\0condition\0tfm" — a package may legitimately have one
  // version per target framework; only versions inside the same framework line
  // are comparable. Never collapse net10.0 and net11.0 into one row.
  const packageMap = new Map<string, ConsistencyEntry>();
  for (const project of projects) {
    for (const pkg of project.Packages) {
      addPackageToConsistencyMap(project, pkg, packageMap);
    }
  }
  return packageMap;
}

function addPackageToConsistencyMap(
  project: Project,
  pkg: ProjectPackage,
  packageMap: Map<string, ConsistencyEntry>
): void {
  const resolutions = pkg.CpmResolutions?.length
    ? pkg.CpmResolutions
    : [{ Tfm: "", Version: pkg.Version, Condition: "", ConditionLabel: "", Matched: true }];

  for (const resolution of resolutions) {
    if (!resolution.Version) continue;
    const compositeKey = `${pkg.Id}\0${resolution.Condition}\0${resolution.Tfm}`;

    let entry = packageMap.get(compositeKey);
    if (!entry) {
      entry = {
        packageId: pkg.Id,
        framework: resolution.Tfm,
        condition: resolution.Condition,
        conditionLabel: resolution.ConditionLabel,
        versions: new Map(),
      };
      packageMap.set(compositeKey, entry);
    }

    const projects = entry.versions.get(resolution.Version) ?? [];
    projects.push({ Name: project.Name, Path: project.Path });
    entry.versions.set(resolution.Version, projects);
  }
}

function buildInconsistentPackages(
  packageMap: Map<string, ConsistencyEntry>,
  anyCpmEnabled: boolean
): InconsistentPackage[] {
  const inconsistent: InconsistentPackage[] = [];
  for (const { packageId, framework, condition, conditionLabel, versions } of packageMap.values()) {
    if (versions.size <= 1) continue;
    const rows = buildVersionRows(versions, framework, condition, conditionLabel);
    inconsistent.push({
      Id: packageId,
      Versions: rows,
      LatestInstalledVersion: rows[0]?.Version ?? "",
      CpmManaged: anyCpmEnabled,
    });
  }
  return inconsistent;
}

function buildVersionRows(
  versions: Map<string, Array<{ Name: string; Path: string }>>,
  framework: string,
  condition: string,
  conditionLabel: string
): InconsistentPackage["Versions"] {
  return Array.from(versions.entries())
    .map(([version, projects]) => ({
      Version: version,
      Projects: projects,
      ...(framework ? { CpmFramework: framework } : {}),
      ...(condition ? { CpmCondition: condition } : {}),
      ...(conditionLabel ? { CpmConditionLabel: conditionLabel } : {}),
    }))
    .sort((a, b) => compareVersions(b.Version, a.Version));
}

async function clearVulnerabilityCachesAsync(sources: Array<{ Url: string }>): Promise<void> {
  for (const source of sources) {
    const api = await nugetApiFactory.GetSourceApiAsync(source.Url);
    api.ClearVulnerabilityCache();
  }
}

type VulnerableInstalledEntry = {
  id: string;
  version: string;
  projects: Array<{ Name: string; Path: string }>;
  frameworks: Set<string>;
  direct: boolean;
  dependencyOf: Set<string>;
};

type VulnerabilityAssets = {
  libraries?: Record<string, { type?: string }>;
  targets?: Record<string, Record<string, { dependencies?: Record<string, string> }>>;
};

function buildVulnerableInstalledMap(projects: Project[]): Map<string, VulnerableInstalledEntry> {
  // Collect all installed package versions with their projects. A package can
  // have a different version per TFM, so each resolved version is scanned.
  const installedMap = new Map<string, VulnerableInstalledEntry>();
  for (const project of projects) {
    for (const pkg of project.Packages) {
      addDirectVulnerableEntries(project, pkg, installedMap);
    }
  }
  return installedMap;
}

function addDirectVulnerableEntries(
  project: Project,
  pkg: ProjectPackage,
  installedMap: Map<string, VulnerableInstalledEntry>
): void {
  const resolutions = pkg.CpmResolutions?.length
    ? pkg.CpmResolutions
    : [{ Tfm: "", Version: pkg.Version, Condition: "", ConditionLabel: "", Matched: true }];

  for (const resolution of resolutions) {
    if (!resolution.Version) continue;
    const key = `${pkg.Id.toLowerCase()}::${resolution.Version}`;
    const existing = installedMap.get(key);
    if (existing) {
      mergeDirectVulnerableEntry(existing, project, resolution.Tfm);
      continue;
    }
    installedMap.set(key, {
      id: pkg.Id,
      version: resolution.Version,
      projects: [{ Name: project.Name, Path: project.Path }],
      frameworks: new Set(resolution.Tfm ? [resolution.Tfm] : []),
      direct: true,
      dependencyOf: new Set(),
    });
  }
}

function mergeDirectVulnerableEntry(
  entry: VulnerableInstalledEntry,
  project: Project,
  tfm: string
): void {
  if (!entry.projects.some((p) => p.Path === project.Path)) {
    entry.projects.push({ Name: project.Name, Path: project.Path });
  }
  if (tfm) entry.frameworks.add(tfm);
  entry.direct = true;
}

async function addTransitivePackagesAsync(
  projects: Project[],
  installedMap: Map<string, VulnerableInstalledEntry>
): Promise<void> {
  // project.assets.json includes transitive dependencies. Scan those too so a
  // vulnerable package pulled in by another package is visible; direct
  // references still win when the same package/version appears in both.
  for (const project of projects) {
    const assetsPath = path.join(path.dirname(project.Path), "obj", "project.assets.json");
    try {
      const assets = JSON.parse(await fs.readFile(assetsPath, "utf8")) as VulnerabilityAssets;
      addAssetsLibraries(project, assets, installedMap);
    } catch {
      // No restore output (or an unreadable file): direct references only.
    }
  }
}

function addAssetsLibraries(
  project: Project,
  assets: VulnerabilityAssets,
  installedMap: Map<string, VulnerableInstalledEntry>
): void {
  const directIds = new Set(project.Packages.map((pkg) => pkg.Id.toLowerCase()));
  const parentsByChild = buildAssetsParents(assets);

  for (const [libraryKey, library] of Object.entries(assets.libraries ?? {})) {
    if (library.type !== "package") continue;
    const slash = libraryKey.lastIndexOf("/");
    if (slash <= 0) continue;

    const id = libraryKey.slice(0, slash);
    const version = libraryKey.slice(slash + 1);
    mergeTransitiveEntry(project, id, version, directIds, parentsByChild, installedMap);
  }
}

function buildAssetsParents(assets: VulnerabilityAssets): Map<string, Set<string>> {
  const parentsByChild = new Map<string, Set<string>>();
  for (const target of Object.values(assets.targets ?? {})) {
    for (const [parentKey, metadata] of Object.entries(target)) {
      const parentId = parentKey.slice(0, parentKey.lastIndexOf("/"));
      for (const childId of Object.keys(metadata.dependencies ?? {})) {
        const child = childId.toLowerCase();
        const parents = parentsByChild.get(child) ?? new Set<string>();
        parents.add(parentId);
        parentsByChild.set(child, parents);
      }
    }
  }
  return parentsByChild;
}

function mergeTransitiveEntry(
  project: Project,
  id: string,
  version: string,
  directIds: Set<string>,
  parentsByChild: Map<string, Set<string>>,
  installedMap: Map<string, VulnerableInstalledEntry>
): void {
  const mapKey = `${id.toLowerCase()}::${version}`;
  const direct = directIds.has(id.toLowerCase());
  const dependencyOf = new Set(parentsByChild.get(id.toLowerCase()) ?? []);
  const existing = installedMap.get(mapKey);

  if (existing) {
    existing.direct = existing.direct || direct;
    dependencyOf.forEach((parent) => existing.dependencyOf.add(parent));
    if (!existing.projects.some((p) => p.Path === project.Path)) {
      existing.projects.push({ Name: project.Name, Path: project.Path });
    }
    return;
  }

  installedMap.set(mapKey, {
    id,
    version,
    projects: [{ Name: project.Name, Path: project.Path }],
    frameworks: new Set(),
    direct,
    dependencyOf,
  });
}

async function fetchVulnerabilitiesAsync(
  sources: Array<{ Url: string }>,
  signal?: AbortSignal
): Promise<Map<string, VulnerabilityEntry[]>> {
  const allVulnerabilities = new Map<string, VulnerabilityEntry[]>();
  const vulnResults = await Promise.allSettled(
    sources.map(async (source) => {
      const api = await nugetApiFactory.GetSourceApiAsync(source.Url);
      return { source, vulns: await api.GetVulnerabilitiesAsync(signal) };
    })
  );

  for (const result of vulnResults) {
    if (result.status === "fulfilled") {
      for (const [packageId, entries] of result.value.vulns) {
        const key = packageId.toLowerCase();
        const existing = allVulnerabilities.get(key) ?? [];
        existing.push(...entries);
        allVulnerabilities.set(key, existing);
      }
    } else {
      Logger.warn(`getVulnerablePackages: Failed to fetch vulns from a source`, result.reason);
    }
  }
  return allVulnerabilities;
}

function matchVulnerablePackages(
  installedMap: Map<string, VulnerableInstalledEntry>,
  allVulnerabilities: Map<string, VulnerabilityEntry[]>
): VulnerablePackage[] {
  const vulnerable: VulnerablePackage[] = [];
  for (const [key, installed] of installedMap) {
    const packageId = key.split("::")[0] ?? "";
    const vulnEntries = allVulnerabilities.get(packageId);
    if (!vulnEntries) continue;

    const worstMatch = findWorstMatch(installed.version, vulnEntries);
    if (worstMatch) vulnerable.push(buildVulnerableEntry(installed, worstMatch));
  }
  return vulnerable;
}

function findWorstMatch(
  version: string,
  entries: VulnerabilityEntry[]
): { severity: VulnerableSeverity; url: string; versions: string } | null {
  let worstMatch: { severity: VulnerableSeverity; url: string; versions: string } | null = null;
  for (const entry of entries) {
    if (!isVersionInRange(version, entry.versions)) continue;
    if (!worstMatch || entry.severity > worstMatch.severity) {
      worstMatch = entry;
    }
  }
  return worstMatch;
}

function buildVulnerableEntry(
  installed: VulnerableInstalledEntry,
  worstMatch: { severity: VulnerableSeverity; url: string; versions: string }
): VulnerablePackage {
  return {
    Id: installed.id,
    InstalledVersion: installed.version,
    Severity: worstMatch.severity,
    AdvisoryUrl: worstMatch.url,
    AffectedVersionRange: worstMatch.versions,
    Projects: installed.projects,
    ...(installed.frameworks.size > 0
      ? { CpmFrameworks: [...installed.frameworks].sort((a, b) => a.localeCompare(b)) }
      : {}),
    ...(!installed.direct ? { IsTransitive: true } : {}),
    ...(installed.dependencyOf.size > 0
      ? { DependencyOf: [...installed.dependencyOf].sort((a, b) => a.localeCompare(b)) }
      : {}),
  };
}

export function createHostAPI(context?: vscode.ExtensionContext): HostAPI {
  const scanCache = new ScanCacheStore(context?.workspaceState);
  return {
    async getProjectsAsync(request: CacheControl, signal?: AbortSignal): Promise<Result<GetProjectsResponse>> {
      return loadWorkspaceProjectsAsync("getProjects", {
        ...(request.ForceReload !== undefined && { forceReload: request.ForceReload }),
        ...(signal !== undefined && { signal }),
      });
    },

    async getPackagesAsync(request: GetPackagesRequest, signal?: AbortSignal): Promise<Result<GetPackagesResponse>> {
      const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
      StatusBarUtils.show(0, "Loading packages...");

      try {
        if (request.ForceReload) {
          nugetApiFactory.ClearCache();
        }

        if (request.Url === "") {
          const sources = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(workspaceRoots);

          if (!request.Filter) {
            request.Url = sources[0]?.Url ?? "";
            if (!request.Url) return ok({ Packages: [] });
          } else {
            const allPackages = await searchAcrossSourcesAsync(sources, request, signal);
            return ok({ Packages: sortPackages(allPackages, request.Sort) });
          }
        }

        const packages = await fetchPackagesFromUrlAsync(request.Url, request, signal);
        return ok({ Packages: sortPackages(packages.data, request.Sort) });
      } catch (err: unknown) {
        Logger.error(`getPackages: Failed`, err);
        return fail(formatApiError(err));
      } finally {
        StatusBarUtils.hide();
      }
    },

    async getPackageAsync(request: GetPackageRequest, signal?: AbortSignal): Promise<Result<GetPackageResponse>> {
      let result: Result<GetPackageResponse>;
      if (request.Url === "") {
        result = await fetchPackageFromAnySourceAsync(request, signal);
      } else {
        try {
          result = await fetchPackageFromSourceAsync(request.Url, request, signal);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          Logger.error(`getPackage: Exception for ${request.Id}`, err);
          return fail(`Failed to fetch package: ${message}`);
        }
      }
      if (result.ok) {
        return ok({
          ...result.value,
          Package: await applyLaneCapAsync(result.value.Package, request, result.value.SourceUrl, signal),
        });
      }
      return result;
    },

    async getPackageDetailsAsync(request: GetPackageDetailsRequest, signal?: AbortSignal): Promise<Result<GetPackageDetailsResponse>> {
      if (!request.Url) return fail("SourceUrl is empty");
      if (!request.Id) return fail("Package id is empty");
      if (!request.Version) return fail("Package version is empty");

      try {
        const api = await nugetApiFactory.GetSourceApiAsync(request.Url);
        const details = await api.GetPackageDetailsAsync(request.Id, request.Version, signal);
        return ok({ Package: details.data });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error(`getPackageDetails: Failed for ${request.Id} ${request.Version}`, err);
        return fail(`Failed to fetch package details: ${message}`);
      }
    },

    async getPackageFrameworksAsync(request: GetPackageFrameworksRequest, signal?: AbortSignal): Promise<Result<GetPackageFrameworksResponse>> {
      if (!request.Url) return fail("SourceUrl is empty");
      if (!request.Id) return fail("Package id is empty");
      if (!request.Version) return fail("Package version is empty");

      try {
        const api = await nugetApiFactory.GetSourceApiAsync(request.Url);
        const frameworks = await api.GetPackageFrameworksAsync(request.Id, request.Version, signal);
        return ok({ Groups: frameworks.data.Groups });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error(`getPackageFrameworks: Failed for ${request.Id} ${request.Version}`, err);
        return fail(`Failed to fetch supported frameworks: ${message}`);
      }
    },

    async updateProjectAsync(request: UpdateProjectRequest, signal?: AbortSignal): Promise<Result<UpdateProjectResponse>> {
      return runProjectUpdateAsync(request, signal);
    },

    async getConfigurationAsync(): Promise<Result<GetConfigurationResponse>> {
      Logger.info("getConfiguration: Retrieving configuration");

      const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
      const sourcesWithCreds = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(workspaceRoots);

      const sources: Source[] = sourcesWithCreds.map((s) => ({
        Name: s.Name,
        Url: s.Url,
      }));

      const vscodeSourcesRaw = getSetting<string[]>("sources", []);
      for (const rawSourceConfig of vscodeSourcesRaw) {
        try {
          const parsed = JSON.parse(rawSourceConfig) as {
            name?: string;
            passwordScriptPath?: string;
          };
          if (parsed.name && parsed.passwordScriptPath) {
            const source = sources.find((s) => s.Name === parsed.name);
            if (source) {
              source.PasswordScriptPath = parsed.passwordScriptPath;
            }
          }
        } catch (e) {
          Logger.warn(`getConfiguration: Failed to parse source config: ${rawSourceConfig}`, e);
        }
      }

      return ok({
        Configuration: {
          SkipRestore: getSetting<boolean>("skipRestore", false),
          EnablePackageVersionInlineInfo: getSetting<boolean>("enablePackageVersionInlineInfo", false),
          Prerelease: getSetting<boolean>("prerelease", false),
          Sources: sources,
          StatusBarLoadingIndicator: getSetting<boolean>("statusBarLoadingIndicator", false),
          AllowMajorVersionOverride: getSetting<boolean>("allowMajorVersionOverride", false),
        },
      });
    },

    async updateConfigurationAsync(request: UpdateConfigurationRequest): Promise<Result<void>> {
      Logger.info("updateConfiguration: Updating configuration");
      const config = getConfiguration();

      const sources = request.Configuration.Sources.map((x) =>
        JSON.stringify({
          name: x.Name,
          url: x.Url,
          ...(x.PasswordScriptPath && { passwordScriptPath: x.PasswordScriptPath }),
        })
      );

      if (getSetting<boolean>("skipRestore", false) !== request.Configuration.SkipRestore) {
        await config.update("skipRestore", request.Configuration.SkipRestore, vscode.ConfigurationTarget.Global);
      }
      if (getSetting<boolean>("enablePackageVersionInlineInfo", false) !== request.Configuration.EnablePackageVersionInlineInfo) {
        await config.update("enablePackageVersionInlineInfo", request.Configuration.EnablePackageVersionInlineInfo, vscode.ConfigurationTarget.Global);
      }
      if (getSetting<boolean>("prerelease", false) !== request.Configuration.Prerelease) {
        await config.update("prerelease", request.Configuration.Prerelease, vscode.ConfigurationTarget.Global);
      }
      if (getSetting<boolean>("allowMajorVersionOverride", false) !== request.Configuration.AllowMajorVersionOverride) {
        await config.update("allowMajorVersionOverride", request.Configuration.AllowMajorVersionOverride, vscode.ConfigurationTarget.Global);
      }
      const currentSources = getSetting<string[]>("sources", []);
      if (JSON.stringify(currentSources) !== JSON.stringify(sources)) {
        await config.update("sources", sources, vscode.ConfigurationTarget.Global);
      }

      Logger.info("updateConfiguration: Configuration updated successfully");
      return ok(undefined as void);
    },

    openUrlAsync(request: OpenUrlRequest): Promise<Result<void>> {
      Logger.info(`openUrl: Opening ${request.Url}`);
      let protocol = "";
      try {
        protocol = new URL(request.Url).protocol;
      } catch {
        return Promise.resolve(fail(`Invalid URL: ${request.Url}`));
      }
      if (protocol !== "https:" && protocol !== "http:") {
        return Promise.resolve(fail(`Refusing to open unsupported URL scheme: ${protocol}`));
      }
      void vscode.env.openExternal(vscode.Uri.parse(request.Url));
      return Promise.resolve(ok(undefined as void));
    },

    updateStatusBarAsync(request: UpdateStatusBarRequest): Promise<Result<void>> {
      if (request.Percentage === null) {
        StatusBarUtils.hide();
      } else {
        StatusBarUtils.show(request.Percentage, request.Message);
      }
      return Promise.resolve(ok(undefined as void));
    },

    async getOutdatedPackagesAsync(request: GetOutdatedPackagesRequest, signal?: AbortSignal): Promise<Result<GetOutdatedPackagesResponse>> {
      return runOutdatedPackagesAsync(request, scanCache, signal);
    },

    /**
     * Starts the `outdatedScan` job: the same scan `getOutdatedPackagesAsync` runs, detached from
     * the request so no client deadline can report a healthy scan as a failure.
     *
     * Single-flight, the memo, the persisted scan cache and `PreferCache`/`ForceReload` are the
     * coordinator's own logic and are untouched: concurrent jobs join one run exactly like
     * concurrent requests did.
     *
     * Cancelling the job stops the job, not the scan: the shared coordinator run keeps going and
     * still writes its result to the memo and the scan cache, so the next poll of any caller answers
     * from that instead of starting over.
     */
    startOutdatedScanAsync(request: GetOutdatedPackagesRequest): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.OutdatedScan.Start(jobId, (jobSignal, jobReport) =>
        runOutdatedPackagesAsync(request, scanCache, jobSignal, jobReport)
      );
      Logger.info(`outdatedScan: Started job ${jobId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    async batchUpdatePackagesAsync(request: BatchUpdateRequest, signal?: AbortSignal): Promise<Result<BatchUpdateResponse>> {
      return runBatchUpdateAsync(request, signal);
    },

    async checkBatchUpdateAsync(
      request: BatchUpdateRequest,
      signal?: AbortSignal
    ): Promise<Result<CheckBatchUpdateResponse>> {
      if (!Array.isArray(request.Updates) || request.Updates.length === 0) {
        return ok({ Conflicts: [] });
      }

      const outsideWorkspace = await findOutsideWorkspaceAsync(
        request.Updates.flatMap((update) => update.ProjectPaths)
      );
      if (outsideWorkspace) {
        return fail(`Project path is outside the workspace: ${outsideWorkspace}`);
      }

      try {
        const conflicts = await findBatchUpdateConflictsAsync(request, signal);
        Logger.info(
          `checkBatchUpdate: ${conflicts.length} conflict(s) across ${request.Updates.length} update(s)`
        );
        return ok({ Conflicts: conflicts });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error("checkBatchUpdate: Failed", err);
        return fail(`Failed to check the update set: ${message}`);
      }
    },

    startBatchUpdateAsync(request: BatchUpdateRequest): Promise<Result<StartJobResponse>> {
      if (!Array.isArray(request.Updates) || request.Updates.length === 0) {
        return Promise.resolve(fail("No packages to update"));
      }
      if (OperationJobs.Batch.HasRunning()) {
        // Two interleaved transactions would let one job's rollback undo
        // another job's writes.
        return Promise.resolve(fail("Another update is already running. Wait for it to finish."));
      }

      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.Batch.Start(jobId, (jobSignal, jobReport) => runBatchUpdateAsync(request, jobSignal, jobReport));
      Logger.info(`batchUpdatePackages: Started job ${jobId} for ${request.Updates.length} packages`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    startProjectUpdateAsync(request: UpdateProjectRequest): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.Project.Start(jobId, (jobSignal, jobReport) => runProjectUpdateAsync(request, jobSignal, jobReport));
      Logger.info(`updateProject: Started job ${jobId} for ${request.Type} ${request.PackageId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    startConsolidateAsync(request: ConsolidateRequest): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.Consolidate.Start(jobId, (jobSignal, jobReport) => runConsolidateAsync(request, jobSignal, jobReport));
      Logger.info(`consolidatePackages: Started job ${jobId} for ${request.PackageId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    startCleanupAsync(_request: CleanupUnusedRequest): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.Cleanup.Start(jobId, (jobSignal, jobReport) => runCleanupAsync(jobSignal, jobReport));
      Logger.info(`cleanupUnusedPackages: Started job ${jobId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    startAddMissingDefinitionsAsync(request: AddMissingDefinitionsRequest): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.AddMissingDefinitions.Start(jobId, (jobSignal, jobReport) =>
        runAddMissingDefinitionsAsync(request, jobSignal, jobReport)
      );
      Logger.info(`addMissingDefinitions: Started job ${jobId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    /**
     * Starts the `workspaceScan` job: discovery plus one core parse of the whole workspace, with
     * the solution restriction applied like `getProjectsAsync`.
     *
     * The project tree polls the job instead of awaiting a request, so no client deadline governs a
     * cold parse of a large repository, and the spinner shows the core's own progress.
     *
     * Cancelling the job stops the job, not the parse: the shared snapshot parse keeps running and
     * warms the cache, so the next read answers instead of starting over.
     */
    startWorkspaceScanAsync(request: CacheControl): Promise<Result<StartJobResponse>> {
      const jobId = globalThis.crypto.randomUUID();
      OperationJobs.Workspace.Start(jobId, (jobSignal, jobReport) =>
        runWorkspaceScanAsync(request, jobSignal, jobReport)
      );
      Logger.info(`workspaceScan: Started job ${jobId}`);
      return Promise.resolve(ok({ JobId: jobId }));
    },

    getJobAsync(request: JobRequest): Promise<Result<GetJobResponse>> {
      const status = OperationJobs.Get(request.JobId);
      if (!status) return Promise.resolve(fail(`Unknown job: ${request.JobId}`));
      return Promise.resolve(ok(status));
    },

    cancelJobAsync(request: JobRequest): Promise<Result<void>> {
      if (!OperationJobs.Cancel(request.JobId)) {
        return Promise.resolve(fail(`Job is not running: ${request.JobId}`));
      }
      Logger.info(`cancelJob: Cancel requested for job ${request.JobId}`);
      return Promise.resolve(ok(undefined));
    },

    updateBadgeAsync(request: UpdateBadgeRequest): Promise<Result<void>> {
      SetUpdateBadge(request.Count, request.BlockedCount ?? 0);
      return Promise.resolve(ok(undefined));
    },

    async getCleanupReportAsync(
      _request: CleanupUnusedRequest,
      signal?: AbortSignal
    ): Promise<Result<CleanupReport>> {
      try {
        return ok(await buildCleanupReportAsync(signal));
      } catch (err) {
        return fail(`Failed to build cleanup report: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    async cleanupUnusedPackagesAsync(
      _request: CleanupUnusedRequest,
      signal?: AbortSignal
    ): Promise<Result<CleanupUnusedResponse>> {
      return runCleanupAsync(signal);
    },

    async restoreProjectsAsync(request: RestoreProjectsRequest, signal?: AbortSignal): Promise<Result<void>> {
      const outsideWorkspace = await findOutsideWorkspaceAsync(request.ProjectPaths);
      if (outsideWorkspace) {
        return fail(`Project path is outside the workspace: ${outsideWorkspace}`);
      }

      const configSkipRestore = getSetting<boolean>("skipRestore", false);
      if (configSkipRestore) {
        Logger.info("restoreProjects: skipped (skipRestore setting is enabled)");
        return ok(undefined);
      }

      const uniquePaths = [...new Set(request.ProjectPaths)];
      Logger.info(`restoreProjects: Restoring ${uniquePaths.length} project(s)`);
      StatusBarUtils.ShowText("Restoring packages...");
      let failure: RestoreFailure | null;
      try {
        failure = await restoreProjectsInternalAsync(uniquePaths, signal, true);
      } finally {
        StatusBarUtils.hide();
      }
      if (failure) {
        return fail(failure.message);
      }
      return ok(undefined);
    },

    async getInconsistentPackagesAsync(request: GetInconsistentPackagesRequest, _signal?: AbortSignal): Promise<Result<GetInconsistentPackagesResponse>> {
      Logger.info("getInconsistentPackages: Checking for version inconsistencies");

      const validationError = await validateProjectPathsAsync(request.ProjectPaths);
      if (validationError) return fail(validationError);

      try {
        const { projects, anyCpmEnabled } = await parseProjectsForScanAsync(
          request.ProjectPaths,
          "getInconsistentPackages"
        );
        const packageMap = buildVersionConsistencyMap(projects);

        const inconsistent = buildInconsistentPackages(packageMap, anyCpmEnabled);
        inconsistent.sort((a, b) => a.Id.localeCompare(b.Id));
        Logger.info(`getInconsistentPackages: Found ${inconsistent.length} inconsistent packages`);
        return ok({ Packages: inconsistent });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error("getInconsistentPackages: Failed", err);
        return fail(`Failed to check for inconsistent packages: ${message}`);
      }
    },
    async getVulnerablePackagesAsync(request: GetVulnerablePackagesRequest, signal?: AbortSignal): Promise<Result<GetVulnerablePackagesResponse>> {
      Logger.info("getVulnerablePackages: Scanning for vulnerable packages");
      StatusBarUtils.show(0, "Scanning for vulnerabilities...");

      const validationError = await validateProjectPathsAsync(request.ProjectPaths);
      if (validationError) {
        StatusBarUtils.hide();
        return fail(validationError);
      }

      try {
        const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
        const sources = await NuGetConfigResolver.GetSourcesAndDecodePasswordsAsync(workspaceRoots);
        if (request.ForceReload) await clearVulnerabilityCachesAsync(sources);
        if (sources.length === 0) return ok({ Packages: [] });

        const { projects } = await parseProjectsForScanAsync(
          request.ProjectPaths,
          "getVulnerablePackages",
          signal
        );

        const installedMap = buildVulnerableInstalledMap(projects);
        await addTransitivePackagesAsync(projects, installedMap);

        StatusBarUtils.show(30, "Fetching vulnerability data...");
        const allVulnerabilities = await fetchVulnerabilitiesAsync(sources, signal);

        StatusBarUtils.show(60, "Matching vulnerabilities...");
        const vulnerable = matchVulnerablePackages(installedMap, allVulnerabilities);
        vulnerable.sort((a, b) => b.Severity - a.Severity || a.Id.localeCompare(b.Id));

        Logger.info(`getVulnerablePackages: Found ${vulnerable.length} vulnerable packages`);
        return ok({ Packages: vulnerable });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        Logger.error("getVulnerablePackages: Failed", err);
        return fail(`Failed to scan for vulnerabilities: ${message}`);
      } finally {
        StatusBarUtils.hide();
      }
    },
    async showConfirmationAsync(request: ShowConfirmationRequest): Promise<Result<ShowConfirmationResponse>> {
      const opts: vscode.MessageOptions = { modal: true };
      if (request.Detail !== undefined) opts.detail = request.Detail;
      const answer = await vscode.window.showWarningMessage(
        request.Message,
        opts,
        "Yes"
      );
      return ok({ Confirmed: answer === "Yes" });
    },

    getOperationProgressAsync(request: GetOperationProgressRequest): Promise<Result<GetOperationProgressResponse>> {
      const progress = TaskExecutor.GetProgress(request.OperationId);
      if (progress === null) {
        return Promise.resolve(ok({ Stage: "", Percent: 0, Active: false }));
      }
      return Promise.resolve(ok({ Stage: progress.stage, Percent: progress.percent, Active: true }));
    },

    getOutdatedScanProgressAsync(request: GetOutdatedScanProgressRequest): Promise<Result<GetOutdatedScanProgressResponse>> {
      const progress = ScanProgress.Get(request.ScanId);
      if (progress === null) {
        return Promise.resolve(ok({ Stage: "", Percent: 0, Completed: 0, Total: 0, Active: false }));
      }
      return Promise.resolve(ok({ ...progress, Active: true }));
    },

    async consolidatePackagesAsync(request: ConsolidateRequest, signal?: AbortSignal): Promise<Result<void>> {
      return runConsolidateAsync(request, signal);
    },

    async getDependencyIssuesAsync(
      request: GetDependencyIssuesRequest,
      _signal?: AbortSignal
    ): Promise<Result<GetDependencyIssuesResponse>> {
      try {
        const projectPaths = request.ProjectPaths?.length
          ? request.ProjectPaths
          : await findProjectFilesForDiagnosticsAsync();

        const issues: DependencyIssue[] = [];
        const skippedPaths: string[] = [];
        let projectsScanned = 0;
        for (const projectPath of projectPaths) {
          const analysis = await coreProcess.CallAsync<{
            Issues: DependencyIssue[];
            Skipped: boolean;
            Reason?: string;
          }>("analyzeProjectDependencies", { projectPath });
          if (analysis.Skipped) {
            skippedPaths.push(projectPath);
            Logger.debug(`getDependencyIssues: skipped ${projectPath} (${analysis.Reason ?? "unknown"})`);
            continue;
          }
          projectsScanned++;
          issues.push(...analysis.Issues);
        }

        Logger.info(
          `getDependencyIssues: ${issues.length} issue(s) across ${projectsScanned} restored project(s), ${skippedPaths.length} skipped`
        );
        return ok({
          Issues: issues,
          ProjectsScanned: projectsScanned,
          ProjectsSkipped: skippedPaths.length,
          SkippedProjectPaths: skippedPaths,
        });
      } catch (err) {
        Logger.error("getDependencyIssues: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async fixRestoreConflictAsync(
      request: FixRestoreConflictRequest
    ): Promise<Result<FixRestoreConflictResponse>> {
      if (!isValidPackageId(request.PackageId)) {
        return fail(`"${request.PackageId}" is not a valid package id.`);
      }
      if (!isValidNuGetVersion(request.Version)) {
        return fail(`"${request.Version}" is not a valid version.`);
      }

      try {
        let target = request.Target;
        if (!target) {
          const cpmMap = await CpmReader.GetFrameworkPackageMapAsync(request.ProjectPath);
          target = cpmMap && CpmReader.HasPackage(cpmMap, request.PackageId) ? "cpm" : "project";
        }

        if (target === "cpm") {
          await CpmWriter.UpdatePackageVersionAsync(
            request.ProjectPath,
            request.PackageId,
            request.Version,
            undefined,
            undefined,
            getWorkspaceRoots()
          );
        } else {
          await TaskExecutor.ExecuteCommandAsync(
            "dotnet",
            [
              "add",
              request.ProjectPath.replace(/\\/g, "/"),
              "package",
              request.PackageId,
              "--version",
              request.Version,
              "--no-restore",
            ],
            `fix-conflict-${request.PackageId}`,
            undefined,
            undefined,
            undefined,
            CreateDotnetOptions(request.ProjectPath)
          );
        }

        // The fix is only useful if the graph restores; keep the restore
        // authoritative and report its failure instead of claiming success.
        const failure = await restoreProjectsInternalAsync([request.ProjectPath], undefined, false);
        toolchainHealthCache = null;
        invalidateAfterMutation();
        Logger.info(
          `fixRestoreConflict: ${request.PackageId} -> ${request.Version} (${target}) restored=${!failure}`
        );
        return ok({
          Applied: true,
          ...(failure ? { RestoreError: failure.message } : {}),
        });
      } catch (err) {
        Logger.error("fixRestoreConflict: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async updateCentralVersionsAsync(
      request: UpdateCentralVersionsRequest
    ): Promise<Result<UpdateCentralVersionsResponse>> {
      try {
        const projectPaths = request.ProjectPaths?.length
          ? request.ProjectPaths
          : await findProjectFilesForDiagnosticsAsync();
        const projectPath = projectPaths.find((candidate) => existsSync(candidate));
        if (!projectPath) {
          return fail("No project found to locate Directory.Packages.props.");
        }

        const propsFile = findDirectoryPackagesPropsPath(projectPath);
        if (!propsFile) {
          return fail("Central Package Management is not enabled in this workspace.");
        }

        const cpmMap = await CpmReader.GetFrameworkPackageMapAsync(projectPath);
        const defined = cpmMap ? CpmReader.PackageIds(cpmMap) : new Set<string>();
        const plan = PlanCentralUpdates(request.Updates, defined);
        if (plan.Changes.length === 0 && plan.Conditional.length === 0) {
          return ok({ Applied: [], Skipped: plan.Skipped, PropsFile: propsFile });
        }

        const workspaceRoots = getWorkspaceRoots();

        // Snapshot before writing: the batch rolls back project files, but this props write is
        // outside that snapshot, so a failed restore must undo it — including any property file
        // the write edits in place of the props file. The unconditional changes may resolve to a
        // property definition elsewhere; the conditional ones stay literal.
        const preflightChanges: CpmVersionChange[] = [
          ...plan.Changes,
          ...plan.Conditional.map((entry) => ({
            packageId: entry.PackageId,
            version: entry.Version,
            condition: entry.Condition,
            scope: "group" as const,
          })),
        ];
        let targets: string[] = [propsFile];
        try {
          const resolved = await CpmWriter.ResolveWriteTargetsAsync(
            propsFile,
            preflightChanges,
            projectPaths,
            workspaceRoots
          );
          targets = [...new Set([propsFile, ...resolved])];
        } catch {
          targets = [propsFile];
        }

        const snapshots = new Map<string, string>();
        for (const file of targets) {
          snapshots.set(file, await fs.readFile(file, "utf8"));
        }

        await WriteCentralVersionsAsync(propsFile, plan, projectPaths, workspaceRoots);
        invalidateAfterMutation();

        const failure = await restoreProjectsInternalAsync([projectPath], undefined, false);
        if (failure) {
          // Undo every snapshot so a failed restore cannot leave the props file — or a property
          // file it wrote — in a half-applied state.
          for (const [file, content] of snapshots) {
            await fs.writeFile(file, content, "utf8");
          }
          Logger.warn(`updateCentralVersions: restore failed, reverted ${targets.join(", ")}`);
        }
        toolchainHealthCache = null;
        Logger.info(
          `updateCentralVersions: raised ${plan.Applied.length} version(s) in ${propsFile}, restored=${!failure}`
        );
        return ok({
          Applied: plan.Applied,
          Skipped: plan.Skipped,
          PropsFile: propsFile,
          ...(failure ? { RestoreError: failure.message } : {}),
        });
      } catch (err) {
        Logger.error("updateCentralVersions: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async getToolchainHealthAsync(
      request: GetToolchainHealthRequest,
      _signal?: AbortSignal
    ): Promise<Result<GetToolchainHealthResponse>> {
      try {
        const health = await readToolchainHealthAsync(request.ProjectPaths ?? [], request.ForceRefresh === true);
        return ok({ Health: health });
      } catch (err) {
        Logger.error("getToolchainHealth: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async getLocalToolsAsync(
      request: GetLocalToolsRequest,
      signal?: AbortSignal
    ): Promise<Result<GetLocalToolsResponse>> {
      try {
        // The webview cannot know the workspace folders, so it sends an empty list and the
        // host answers with the same roots every other path uses.
        const response = await ReadLocalToolsAsync(
          {
            ...request,
            WorkspaceRoots: request.WorkspaceRoots?.length ? request.WorkspaceRoots : getWorkspaceRoots(),
          },
          signal
        );
        Logger.info(
          `getLocalTools: ${response.Manifests.length} manifest(s), ` +
            `${response.Manifests.reduce((count, manifest) => count + manifest.Tools.length, 0)} tool(s)`
        );
        return ok(response);
      } catch (err) {
        Logger.error("getLocalTools: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async updateLocalToolAsync(
      request: UpdateLocalToolRequest,
      signal?: AbortSignal
    ): Promise<Result<UpdateLocalToolResponse>> {
      try {
        const result = await UpdateLocalToolAsync(
          {
            ...request,
            WorkspaceRoots: request.WorkspaceRoots?.length ? request.WorkspaceRoots : getWorkspaceRoots(),
          },
          signal
        );
        // The manifest changed and the restore may have downloaded packages: force the next
        // health read to look again instead of serving the pre-update probe.
        toolchainHealthCache = null;
        if (result.Restore && !result.Restore.Ok) {
          Logger.warn(
            `updateLocalTool: ${result.ToolId} updated to ${result.Version} but the restore failed ` +
              `(timedOut=${result.Restore.TimedOut}): ${result.Restore.Message ?? "no output"}`
          );
        }
        return ok(result);
      } catch (err) {
        Logger.error("updateLocalTool: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async setWorkspaceSdkAsync(
      request: SetWorkspaceSdkRequest
    ): Promise<Result<SetWorkspaceSdkResponse>> {
      const version = request.Version?.trim() ?? "";
      if (!IsValidGlobalJsonSdkVersion(version)) {
        return fail(`"${version}" is not a valid .NET SDK version.`);
      }

      try {
        const workspaceRoot = getWorkspaceRoots()[0] ?? process.cwd();
        const projectPaths = request.ProjectPaths?.length
          ? request.ProjectPaths
          : await findProjectFilesForDiagnosticsAsync();
        const projectPath = projectPaths.find((candidate) => existsSync(candidate));
        const startDirectory = projectPath ? path.dirname(projectPath) : workspaceRoot;

        const health = await readToolchainHealthAsync([], false);
        if (!health.InstalledSdks.some((sdk) => sdk.Version === version)) {
          return fail(`.NET SDK ${version} is not installed. Use "Install SDK" first.`);
        }

        const dotnetCommand = projectPath
          ? ResolveDotnetContext(projectPath).Command
          : ResolveDotnetCommand(workspaceRoot);
        const result = await UpdateGlobalJsonSdkVersionAsync({
          StartDirectory: startDirectory,
          Version: version,
          Command: dotnetCommand,
        });
        toolchainHealthCache = null;
        Logger.info(
          `setWorkspaceSdk: ${version} -> ${result.GlobalJsonPath} (created=${result.Created}, source=${result.Source})`
        );
        return ok({ GlobalJsonPath: result.GlobalJsonPath, Version: version, Notes: result.Notes });
      } catch (err) {
        Logger.error("setWorkspaceSdk: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },

    async installSdkAsync(request: InstallSdkRequest): Promise<Result<InstallSdkResponse>> {
      const version = request.Version?.trim() ?? "";
      if (!IsValidSdkVersion(version)) {
        return fail(`"${version}" is not a valid .NET SDK version.`);
      }
      if (!vscode.workspace.isTrusted) {
        return fail("Installing a .NET SDK requires a trusted workspace.");
      }
      const storage = context?.globalStorageUri?.fsPath;
      if (!storage) {
        return fail("Extension storage is unavailable, so the SDK cannot be installed.");
      }

      StatusBarUtils.ShowText(`Installing .NET SDK ${version}...`);
      try {
        const result = await InstallSdkAsync({
          Version: version,
          InstallRoot: GetSdkInstallRoot(),
          StagingDirectory: path.join(storage, "dotnet-install"),
        });

        // Pinning happens in global.json, the file dotnet itself reads.
        const workspaceRoot = getWorkspaceRoots()[0] ?? process.cwd();
        const projectPaths = await findProjectFilesForDiagnosticsAsync();
        const projectPath = projectPaths.find((candidate) => existsSync(candidate));
        await WriteGlobalJsonSdkVersionAsync({
          StartDirectory: projectPath ? path.dirname(projectPath) : workspaceRoot,
          Version: version,
        });
        toolchainHealthCache = null;
        Logger.info(`installSdk: ${version} -> ${result.InstallRoot}`);
        return ok(result);
      } catch (err) {
        Logger.error("installSdk: failed", err);
        return fail(DescribeSdkInstallFailure(err));
      } finally {
        StatusBarUtils.hide();
      }
    },

    async runWorkloadCommandAsync(
      request: RunWorkloadCommandRequest
    ): Promise<Result<RunWorkloadCommandResponse>> {
      if (!vscode.workspace.isTrusted) {
        return fail("Running .NET workload commands requires a trusted workspace.");
      }

      try {
        const workspaceRoot = getWorkspaceRoots()[0] ?? process.cwd();
        const projectPaths = request.ProjectPaths?.length
          ? request.ProjectPaths
          : await findProjectFilesForDiagnosticsAsync();
        const context = projectPaths[0]
          ? ResolveDotnetContext(projectPaths[0])
          : {
            WorkingDirectory: ResolveWorkingDirectory(workspaceRoot),
            Command: ResolveDotnetCommand(workspaceRoot),
          };

        StatusBarUtils.ShowText(`Running dotnet workload ${request.Action}...`);
        const result = await RunWorkloadCommandAsync(request.Action, {
          Command: context.Command,
          WorkingDirectory: context.WorkingDirectory,
        });
        // The manifests (or the SDK selection) may have changed.
        toolchainHealthCache = null;
        Logger.info(
          `runWorkloadCommand: ${request.Action} exit=${result.ExitCode} elevation=${result.NeedsElevation}`
        );
        return ok(result);
      } catch (err) {
        Logger.error("runWorkloadCommand: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      } finally {
        StatusBarUtils.hide();
      }
    },

    async runToolchainDiagnosticsAsync(
      request: RunToolchainDiagnosticsRequest
    ): Promise<Result<RunToolchainDiagnosticsResponse>> {
      try {
        const workspaceRoot = getWorkspaceRoots()[0] ?? process.cwd();
        const projectPaths = request.ProjectPaths?.length
          ? request.ProjectPaths
          : await findProjectFilesForDiagnosticsAsync();
        const extensionVersion: string | undefined = vscode.extensions
          .getExtension("i-synergy.nugetpackagemanager")?.packageJSON?.version;
        const localTools = await readLocalToolManifestsForDiagnosticsAsync(request.ProjectPaths ?? []);
        const report = await BuildToolchainDiagnosticsAsync(
          {
            WorkspaceRoot: workspaceRoot,
            ProjectPaths: projectPaths,
            ...(extensionVersion ? { ExtensionVersion: extensionVersion } : {}),
          },
          localTools
        );
        Logger.info(`Toolchain diagnostics requested\n${report}`);
        return ok({ Report: report });
      } catch (err) {
        Logger.error("runToolchainDiagnostics: failed", err);
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

// ============================================================
// Toolchain health cache
// ============================================================

let toolchainHealthCache: { Key: string; Health: ToolchainHealth } | null = null;

/**
 * The local tool slice for `evaluateToolchain`, or nothing when the workspace has no manifest.
 *
 * `ResolveLatest: false` keeps the health path offline: the probe only needs the declared ids and
 * versions, not the latest ones. A failure here must not fail the health check — a broken core
 * read says nothing about the SDK — so it degrades to "no local tool findings".
 */
/**
 * The local tool manifests the clipboard diagnostics report lists.
 *
 * `ResolveLatest: false` keeps the report offline (the report shows the declared versions, and
 * the latest-version lookup is the Repo tools card's job). A failed read must not fail the report
 * — a broken core says nothing about the SDK — so the failure is logged and the report renders
 * with no manifests instead.
 */
async function readLocalToolManifestsForDiagnosticsAsync(
  projectPaths: string[]
): Promise<LocalToolManifest[]> {
  try {
    const { Manifests } = await ReadLocalToolsAsync({
      WorkspaceRoots: [],
      ProjectPaths: projectPaths,
      ResolveLatest: false,
    });
    return Manifests;
  } catch (err) {
    Logger.warn("runToolchainDiagnostics: local tool manifests could not be read", err);
    return [];
  }
}

async function probeLocalToolsAsync(): Promise<{ LocalTools?: ToolchainLocalToolProbe[] }> {
  try {
    const { Manifests } = await ReadLocalToolsAsync({
      WorkspaceRoots: getWorkspaceRoots(),
      ResolveLatest: false,
    });
    const localTools = BuildLocalToolProbeSlice(Manifests);
    return localTools.length > 0 ? { LocalTools: localTools } : {};
  } catch (err) {
    Logger.warn("getToolchainHealth: local tool manifests could not be read", err);
    return {};
  }
}

async function readToolchainHealthAsync(
  requestedProjects: string[],
  forceRefresh: boolean
): Promise<ToolchainHealth> {
  const workspaceRoot = getWorkspaceRoots()[0] ?? process.cwd();
  const projectPaths = requestedProjects.length > 0
    ? requestedProjects
    : await findProjectFilesForDiagnosticsAsync();
  const key = [workspaceRoot, projectPaths[0] ?? ""].join("\0");

  if (!forceRefresh && toolchainHealthCache?.Key === key) {
    return toolchainHealthCache.Health;
  }

  const health = await ProbeToolchainAsync({
    WorkspaceRoot: workspaceRoot,
    ProjectPaths: projectPaths,
    ForceRefresh: forceRefresh,
    ...(await probeLocalToolsAsync()),
  });
  toolchainHealthCache = { Key: key, Health: health };
  if (health.Issues.length > 0) {
    Logger.warn(`Toolchain health: ${health.Issues.map((issue) => issue.Summary).join(" | ")}`);
  }
  return health;
}

/** `CentralPackageTransitivePinningEnabled` from the project's CPM props file. */
function isCentralTransitivePinningEnabled(projectPath: string): boolean {
  const propsFile = findDirectoryPackagesPropsPath(projectPath);
  if (!propsFile) return false;
  try {
    return /<CentralPackageTransitivePinningEnabled>\s*true\s*</i.test(
      readFileSync(propsFile, "utf8")
    );
  } catch {
    return false;
  }
}

/** Nearest `Directory.Packages.props` for a project. */
function findDirectoryPackagesPropsPath(projectPath: string): string | null {
  let directory = path.dirname(projectPath);
  for (let depth = 0; depth < 32; depth++) {
    const candidate = path.join(directory, "Directory.Packages.props");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

/**
 * Project discovery for tooling that runs without a selection.
 *
 * Mirrors `getProjectsAsync`: when a solution exists only its projects are
 * managed, and the configured exclude globs (which also drop hidden folders such
 * as `.ai/tmp`) always apply. Without this, a vendored or cached project tree in
 * the workspace would be analysed — and restored — by mistake.
 */
async function findProjectFilesForDiagnosticsAsync(): Promise<string[]> {
  const settings = getCpmSettings();
  const solutionProjectPaths = await findSolutionProjectPathsAsync();

  let files = await vscode.workspace.findFiles(
    "**/*.{csproj,fsproj,vbproj}",
    "**/node_modules/**"
  );
  files = applyExcludeGlobs(files, settings.excludeGlobs);
  files = ScopeProjectFiles(files, solutionProjectPaths);
  return files.map((file) => file.fsPath);
}

// ============================================================
// Shared Helpers
// ============================================================

type RestoreFailure = {
  projectPaths: string[];
  conflicts: RestoreConflictInfo[];
  message: string;
  /** First classified cause, so the UI can explain the failure. */
  failure?: DotnetFailure;
};

type RestoreProgress = {
  projectPath: string;
  index: number;
  total: number;
  stage: string;
  percent: number;
};


type FileSnapshot = {
  path: string;
  content: string | null;
};

async function snapshotFilesAsync(paths: string[]): Promise<Map<string, FileSnapshot>> {
  const snapshots = new Map<string, FileSnapshot>();
  for (const filePath of new Set(paths)) {
    try {
      snapshots.set(filePath, { path: filePath, content: await fs.readFile(filePath, "utf8") });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      snapshots.set(filePath, { path: filePath, content: null });
    }
  }
  return snapshots;
}

async function rollbackFilesAsync(
  snapshots: Map<string, FileSnapshot> | undefined
): Promise<string | undefined> {
  if (!snapshots) return undefined;
  const errors: string[] = [];
  for (const snapshot of snapshots.values()) {
    try {
      if (snapshot.content === null) {
        await fs.rm(snapshot.path, { force: true });
      } else {
        await fs.writeFile(snapshot.path, snapshot.content, "utf8");
      }
    } catch (err) {
      errors.push(`${snapshot.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors.length > 0 ? errors.join("; ") : undefined;
}

type RestoreBatchOutcome = "restored" | "fallback";

/**
 * Restores each requested project through the solution that owns it, one process per solution.
 *
 * A batch update hands this helper every affected project — a 152-project solution used to become
 * 152 sequential `dotnet restore <project>` runs. Restoring the solution once covers all of them.
 * Grouping is deliberately first-wins: a project listed by two solutions is restored through the
 * first discovered one, so no project is restored twice.
 *
 * Returns `"fallback"` when the batch could not be used (no solution covers the requested paths,
 * a restore failed, or the operation was cancelled). The caller then runs its per-project loop,
 * which attributes the failure and applies conflict resolution exactly as before.
 */
async function restoreViaSolutionsAsync(
  projectPaths: string[],
  signal: AbortSignal | undefined,
  onProgress?: (progress: RestoreProgress) => void
): Promise<RestoreBatchOutcome> {
  const uniquePaths = [...new Set(projectPaths)];
  const { projectsBySolution, projectsWithoutSolution } = await groupProjectsBySolutionAsync(uniquePaths);

  // Nothing to batch: let the caller's per-project loop run rather than restoring twice over.
  if (projectsBySolution.size === 0) return "fallback";

  // One restore per owning solution, then one per project no solution covers.
  const units: RestoreUnit[] = [
    ...[...projectsBySolution].map(([solutionPath, members]) => ({
      path: solutionPath,
      stage: `Restoring ${path.basename(solutionPath)} (${members.length} project(s))…`,
    })),
    ...projectsWithoutSolution.map((projectPath) => ({
      path: projectPath,
      stage: `Restoring ${path.basename(projectPath)}…`,
    })),
  ];

  try {
    for (const [index, unit] of units.entries()) {
      if (signal?.aborted) return "fallback";
      await restoreUnitAsync(unit, index, units.length, signal, onProgress);
    }
  } catch (err) {
    Logger.warn(`restoreProjects: Batched restore failed, falling back to per-project restores`, err);
    return "fallback";
  }

  return "restored";
}

type RestoreUnit = {
  path: string;
  stage: string;
};

/** Restores one unit — a solution, or a project no solution covers — reporting its stage. */
async function restoreUnitAsync(
  unit: RestoreUnit,
  index: number,
  total: number,
  signal: AbortSignal | undefined,
  onProgress: ((progress: RestoreProgress) => void) | undefined
): Promise<void> {
  const reportProgress = (progress: { stage: string; percent: number }): void => {
    onProgress?.({ projectPath: unit.path, index, total, stage: progress.stage, percent: progress.percent });
  };
  onProgress?.({ projectPath: unit.path, index, total, stage: unit.stage, percent: 0 });
  await TaskExecutor.ExecuteCommandAsync(
    "dotnet",
    ["restore", unit.path.replace(/\\/g, "/")],
    `restore-${path.basename(unit.path)}`,
    signal,
    undefined,
    reportProgress,
    CreateDotnetOptions(unit.path)
  );
}

/**
 * Groups the requested projects by the solution that owns them.
 *
 * Discovery matches `findSolutionProjectPathsAsync`: only the workspace roots are searched, so a
 * nested sample solution cannot claim a workspace project. Ownership is first-wins, so a project
 * listed by two solutions is restored through the first discovered one and never twice.
 */
async function groupProjectsBySolutionAsync(uniquePaths: string[]): Promise<{
  projectsBySolution: Map<string, string[]>;
  projectsWithoutSolution: string[];
}> {
  const solutionFiles = await vscode.workspace.findFiles("*.{sln,slnx}", "**/node_modules/**");

  const solutionByProject = new Map<string, string>();
  for (const solution of solutionFiles) {
    const members = await parseSolutionProjectPathsAsync(solution.fsPath);
    if (!members) continue;
    for (const member of members) {
      const normalized = path.normalize(member);
      if (!solutionByProject.has(normalized)) solutionByProject.set(normalized, solution.fsPath);
    }
  }

  const projectsBySolution = new Map<string, string[]>();
  const projectsWithoutSolution: string[] = [];
  for (const projectPath of uniquePaths) {
    const solutionPath = solutionByProject.get(path.normalize(projectPath));
    if (!solutionPath) {
      projectsWithoutSolution.push(projectPath);
      continue;
    }
    const group = projectsBySolution.get(solutionPath) ?? [];
    group.push(projectPath);
    projectsBySolution.set(solutionPath, group);
  }

  return { projectsBySolution, projectsWithoutSolution };
}

async function restoreProjectsInternalAsync(
  projectPaths: string[],
  signal: AbortSignal | undefined,
  allowConflictResolution: boolean,
  onProgress?: (progress: RestoreProgress) => void
): Promise<RestoreFailure | null> {
  const failedPaths: string[] = [];
  const conflicts: RestoreConflictInfo[] = [];
  const summaries: string[] = [];
  const failures: DotnetFailure[] = [];
  const uniquePaths = [...new Set(projectPaths)];

  // Restoring the solution that owns a set of projects is one process instead of one per project.
  // The per-project loop below stays the fallback, so a failure is still attributed to a project
  // and conflict resolution runs exactly as it did before.
  if (uniquePaths.length > 1) {
    const outcome = await restoreViaSolutionsAsync(uniquePaths, signal, onProgress);
    if (outcome === "restored") {
      Logger.info(
        `restoreProjects: Restored ${uniquePaths.length} project(s) through their solution(s)`
      );
      return null;
    }
    Logger.info(
      `restoreProjects: Batched solution restore did not complete; restoring ${uniquePaths.length} project(s) individually`
    );
  }

  for (const [index, projectPath] of uniquePaths.entries()) {
    if (signal?.aborted) break;
    const reportProgress = (progress: { stage: string; percent: number }): void => {
      onProgress?.({
        projectPath,
        index,
        total: uniquePaths.length,
        stage: progress.stage,
        percent: progress.percent,
      });
    };
    try {
      await restoreOneProjectAsync(projectPath, signal, allowConflictResolution, reportProgress);
    } catch (err) {
      await recordRestoreFailureAsync(err, projectPath, failedPaths, conflicts, summaries, failures);
    }
  }

  if (failedPaths.length === 0) return null;

  const details = conflicts.length > 0
    ? FormatRestoreConflictInfo(conflicts)
    : [...new Set(summaries)].slice(0, 3).join(" | ");
  const detailsSuffix = details ? `: ${details}` : ".";
  const firstFailure = failures[0];
  return {
    projectPaths: failedPaths,
    conflicts,
    message: `Restore failed for ${failedPaths.length} project(s)${detailsSuffix}`,
    ...(firstFailure ? { failure: firstFailure } : {}),
  };
}

async function restoreOneProjectAsync(
  projectPath: string,
  signal: AbortSignal | undefined,
  allowConflictResolution: boolean,
  reportProgress: (progress: { stage: string; percent: number }) => void
): Promise<void> {
  if (allowConflictResolution) {
    await restoreWithConflictResolutionAsync(projectPath, 0, signal, reportProgress);
    return;
  }
  await TaskExecutor.ExecuteCommandAsync(
    "dotnet",
    ["restore", projectPath.replace(/\\/g, "/")],
    `rollback-restore-${projectPath}`,
    signal,
    undefined,
    reportProgress,
    CreateDotnetOptions(projectPath)
  );
}

async function recordRestoreFailureAsync(
  err: unknown,
  projectPath: string,
  failedPaths: string[],
  conflicts: RestoreConflictInfo[],
  summaries: string[],
  failures: DotnetFailure[]
): Promise<void> {
  Logger.error(`restoreProjectsInternal: Failed to restore ${projectPath}`, err);
  failedPaths.push(projectPath);
  if (err instanceof DotnetError) {
    const failure = err.failure
      ?? await ClassifyDotnetFailureAsync(err.output, { ProjectPath: projectPath });
    conflicts.push(...(failure.Conflicts ?? []));
    failures.push(failure);
    // A classified cause is more useful than the raw error block; the detail
    // stays available through the diagnostics panel.
    summaries.push(failure.Summary);
    return;
  }
  summaries.push(err instanceof Error ? err.message : String(err));
}

/** One actionable sentence from the structured conflicts. */
function FormatRestoreConflictInfo(conflicts: RestoreConflictInfo[]): string {
  const entries = conflicts.map((conflict) => {
    const head = conflict.PackageId ? `${conflict.Code} ${conflict.PackageId}` : conflict.Code;
    const chains = conflict.Chains.join("; ");
    return chains ? `${head} — ${chains}` : `${head} — ${conflict.Message}`;
  });
  return [...new Set(entries)].join(" | ");
}

/** Per-package usage captured while building the report, keyed by lowercased id. */
type CleanupUsage = {
  Id: string;
  /** Every project that references the package, keyed by normalized path, with a CPM flag. */
  Projects: Map<string, { Package: Project["Packages"][number]; CpmEnabled: boolean }>;
};

/**
 * Builds the Cleanup report. `Used`/`Unused` come from a global map (so an entry used by any
 * project is never reported unused), while `Missing` reports every used package no props file
 * defines. An entry used only by non-CPM projects is shown but is not actionable, because no
 * central definition is needed for it.
 */
async function buildCleanupReportAsync(signal?: AbortSignal): Promise<CleanupReport> {
  const settings = getCpmSettings();
  const { used, usage } = await collectUsedPackagesAsync(undefined, signal);

  const propsFiles = applyExcludeGlobs(
    await vscode.workspace.findFiles(
      "**/Directory.Packages.props",
      "**/{bin,obj,node_modules,.git}/**"
    ),
    settings.excludeGlobs
  );
  const { defined, propsReports } = await collectDefinedPackagesAsync(propsFiles, used);

  return {
    PropsFiles: propsReports,
    Used: sortedValues(used),
    Missing: await collectMissingAsync(usage, defined, signal),
    Unused: collectUnused(defined, used),
  };
}

/** Package ids in use, read from the shared snapshot so cleanup does not re-parse the workspace. */
async function collectUsedPackagesAsync(
  projectPaths: string[] | undefined,
  signal?: AbortSignal
): Promise<{ used: Map<string, string>; usage: Map<string, CleanupUsage> }> {
  const used = new Map<string, string>();
  const usage = new Map<string, CleanupUsage>();
  const { projects, projectFiles, failedPaths } = await loadSnapshotProjectsAsync({
    ...(projectPaths?.length ? { projectPaths } : {}),
    ...(signal !== undefined && { signal }),
  });

  // Do not produce a report that could delete a used package because one project could not be
  // read: the core skipping a project is a gap, so refuse to answer.
  const missing = Math.max(failedPaths.length, projectFiles.length - projects.length);
  if (missing > 0) {
    throw new Error(`Failed to scan ${missing} of ${projectFiles.length} project(s)`);
  }

  for (const project of projects) {
    for (const pkg of project.Packages) {
      const key = pkg.Id.toLowerCase();
      if (!used.has(key)) used.set(key, pkg.Id);

      let entry = usage.get(key);
      if (!entry) {
        entry = { Id: pkg.Id, Projects: new Map() };
        usage.set(key, entry);
      }
      entry.Projects.set(path.normalize(project.Path), { Package: pkg, CpmEnabled: project.CpmEnabled });
    }
  }

  return { used, usage };
}

async function collectDefinedPackagesAsync(
  propsFiles: Array<{ fsPath: string }>,
  used: Map<string, string>
): Promise<{ defined: Map<string, string>; propsReports: CleanupReport["PropsFiles"] }> {
  const defined = new Map<string, string>();
  const propsReports: CleanupReport["PropsFiles"] = [];

  for (const file of propsFiles) {
    const map = await CpmReader.ParseCpmFileAsync(file.fsPath);
    const definedHere = collectDefinedInFile(map);
    for (const [key, id] of definedHere) defined.set(key, id);

    propsReports.push({
      Path: file.fsPath,
      Defined: sortedValues(definedHere),
      Unused: collectUnused(definedHere, used),
    });
  }

  return { defined, propsReports };
}

function collectDefinedInFile(map: CpmPackageMap): Map<string, string> {
  const definedHere = new Map<string, string>();
  for (const id of map.unconditional.keys()) definedHere.set(id.toLowerCase(), id);
  for (const entry of map.conditional) {
    for (const id of entry.versions.keys()) definedHere.set(id.toLowerCase(), id);
  }
  return definedHere;
}

function sortedValues(map: Map<string, string>): string[] {
  return [...map.values()].sort((a, b) => a.localeCompare(b));
}

function collectUnused(defined: Map<string, string>, used: Map<string, string>): string[] {
  return [...defined.entries()]
    .filter(([key]) => !used.has(key))
    .map(([, id]) => id)
    .sort((a, b) => a.localeCompare(b));
}

/** Builds one `MissingDefinition` per used id that no parsed props file defines. */
async function collectMissingAsync(
  usage: Map<string, CleanupUsage>,
  defined: Map<string, string>,
  signal?: AbortSignal
): Promise<CleanupReport["Missing"]> {
  const graphs = new Map<string, Promise<ProjectDependencyGraph | null>>();
  const projectContents = new Map<string, Promise<string | null>>();

  const missing: CleanupReport["Missing"] = [];
  for (const [key, use] of [...usage.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (defined.has(key)) continue;
    if (signal?.aborted) break;
    missing.push(await inspectMissingAsync(use, graphs, projectContents, signal));
  }
  return missing;
}

async function inspectMissingAsync(
  use: CleanupUsage,
  graphs: Map<string, Promise<ProjectDependencyGraph | null>>,
  projectContents: Map<string, Promise<string | null>>,
  signal?: AbortSignal
): Promise<CleanupReport["Missing"][number]> {
  // Report every using project so the UI can show where the package is used, but run the
  // version, props-file and safety checks against the CPM-enabled subset only.
  const allProjects = [...use.Projects.keys()].sort((a, b) => a.localeCompare(b));
  const cpmProjects = [...use.Projects.entries()]
    .filter(([, info]) => info.CpmEnabled)
    .map(([projectPath]) => projectPath)
    .sort((a, b) => a.localeCompare(b));

  // No CPM-enabled project uses the package, so no central definition is needed: show it as an
  // informational row instead of dropping it. The single inline version is kept when the uses
  // agree, otherwise the version is left unknown (the UI only shows the reason for these rows).
  if (cpmProjects.length === 0) {
    const versions = new Set<string>();
    for (const info of use.Projects.values()) {
      if (info.Package.Version) versions.add(info.Package.Version);
    }
    return {
      Id: use.Id,
      Version: versions.size === 1 ? [...versions][0]! : "",
      Projects: allProjects,
      PropsFiles: [],
      Actionable: false,
      Reason: "nonCpmOnly",
    };
  }

  const acc: MissingAccumulator = {
    versions: new Set<string>(),
    anyPinned: false,
    anyUnknownVersion: false,
    propsFiles: new Set<string>(),
    anyPropsMissing: false,
    safetyReason: undefined,
  };

  for (const projectPath of cpmProjects) {
    if (signal?.aborted) break;
    await accumulateMissingFactsAsync(acc, projectPath, use, graphs, projectContents);
  }

  const reason = resolveMissingReason(acc);
  return {
    Id: use.Id,
    Version: acc.versions.size === 1 ? [...acc.versions][0]! : "",
    Projects: allProjects,
    PropsFiles: [...acc.propsFiles].sort((a, b) => a.localeCompare(b)),
    Actionable: reason === undefined,
    ...(reason && { Reason: reason }),
  };
}

type MissingAccumulator = {
  versions: Set<string>;
  anyPinned: boolean;
  anyUnknownVersion: boolean;
  propsFiles: Set<string>;
  anyPropsMissing: boolean;
  safetyReason: MissingDefinitionReason | undefined;
};

/** Reads one CPM project's facts and folds them into the aggregate. */
async function accumulateMissingFactsAsync(
  acc: MissingAccumulator,
  projectPath: string,
  use: CleanupUsage,
  graphs: Map<string, Promise<ProjectDependencyGraph | null>>,
  projectContents: Map<string, Promise<string | null>>
): Promise<void> {
  const pkg = use.Projects.get(projectPath)!.Package;
  const version = pkg.Version || (await resolveAssetsVersionAsync(projectPath, use.Id, graphs));
  if (version) acc.versions.add(version);
  // Any project without a resolvable version blocks centralising a single known version:
  // it would silently pin the wrong version for that project.
  else acc.anyUnknownVersion = true;
  if (pkg.IsPinned) acc.anyPinned = true;

  const propsFile = await CpmReader.FindCpmFilePathAsync(projectPath);
  if (propsFile) acc.propsFiles.add(propsFile);
  else acc.anyPropsMissing = true;

  // A reference with a Condition or a property version cannot be expressed as a single
  // unconditional PackageVersion; a literal inline version is fine (the add strips it).
  // The first reference-safety problem wins; later projects cannot make it actionable again.
  if (pkg.VersionSource === "project" && !acc.safetyReason) {
    acc.safetyReason = await inspectReferenceSafetyAsync(projectPath, use.Id, projectContents);
  }
}

function resolveMissingReason(input: MissingAccumulator): MissingDefinitionReason | undefined {
  if (input.versions.size === 0 || input.anyUnknownVersion) return "noVersion";
  if (input.versions.size > 1) return "multipleVersions";
  if (input.anyPinned) return "pinnedVersion";
  if (input.anyPropsMissing) return "noPropsFile";
  return input.safetyReason;
}

async function resolveAssetsVersionAsync(
  projectPath: string,
  packageId: string,
  graphs: Map<string, Promise<ProjectDependencyGraph | null>>
): Promise<string | null> {
  let pending = graphs.get(projectPath);
  if (!pending) {
    pending = loadProjectDependencyGraphAsync(projectPath);
    graphs.set(projectPath, pending);
  }
  const graph = await pending;
  return graph?.packageVersions.get(packageId.toLowerCase()) ?? null;
}

/** `conditionalReference` / `propertyVersion` for the reference, read once per project. */
async function inspectReferenceSafetyAsync(
  projectPath: string,
  packageId: string,
  projectContents: Map<string, Promise<string | null>>
): Promise<MissingDefinitionReason | undefined> {
  const content = await readFileOrNullAsync(projectPath, projectContents);
  if (content === null) return "unreadableProject";
  const inspection = InspectPackageReference(content, packageId);
  if (!inspection.Found) return undefined;
  if (inspection.HasCondition) return "conditionalReference";
  if (inspection.Version?.includes("$(") || inspection.VersionOverride?.includes("$(")) {
    return "propertyVersion";
  }
  return undefined;
}

async function readFileOrNullAsync(
  filePath: string,
  cache: Map<string, Promise<string | null>>
): Promise<string | null> {
  let pending = cache.get(filePath);
  if (!pending) {
    pending = fs.readFile(filePath, "utf8").catch(() => null);
    cache.set(filePath, pending);
  }
  return pending;
}

async function cleanupUnusedCpmPackageAsync(packageId: string, signal?: AbortSignal): Promise<void> {
  // The package reference this prune follows was just removed, so any earlier snapshot predates
  // the write; re-reading is the only way to see whether the entry is now unused.
  invalidateAfterMutation();

  // The pruned CPM file must never lose an entry a project still uses, so a project the core
  // could not read counts as referencing it.
  const snapshot = await loadSnapshotProjectsAsync({
    ...(signal !== undefined && { signal }),
  });
  const projectFiles = snapshot.projectFiles.map((fsPath) => ({ fsPath }));

  const packagesByPath = await loadPackagesByProjectPathAsync(projectFiles, signal);
  const usage = await collectCpmPackageUsageAsync(projectFiles, packagesByPath, packageId, signal);
  if (usage.aborted) return;

  await removeUnusedCpmVersionsAsync(usage.cpmFiles, usage.referencedCpmFiles, packageId);
  invalidateAfterMutation();
}

type CpmPackageUsage = {
  /** Set when the caller cancelled; the CPM files must then be left untouched. */
  aborted: boolean;
  /** Every CPM file that governs at least one project. */
  cpmFiles: Set<string>;
  /** CPM files that must keep the entry: still referenced, or unreadable project. */
  referencedCpmFiles: Set<string>;
};

/** Reads each project's packages from the shared snapshot, keyed by normalized path. */
async function loadPackagesByProjectPathAsync(
  projectFiles: Array<{ fsPath: string }>,
  signal?: AbortSignal
): Promise<Map<string, Project["Packages"]>> {
  const { projects, failedPaths } = await loadSnapshotProjectsAsync({
    projectPaths: projectFiles.map((file) => file.fsPath),
    ...(signal !== undefined && { signal }),
  });

  if (failedPaths.length > 0) {
    // Conservative: a project that timed out keeps its CPM entries, see collectCpmPackageUsageAsync.
    Logger.warn(
      `cleanupUnusedCpmPackage: ${failedPaths.length} of ${projectFiles.length} project(s) timed out while parsing`
    );
  }

  return new Map(projects.map((project) => [path.normalize(project.Path), project.Packages] as const));
}

/**
 * Maps each project to the CPM file that governs it and records which of those files still
 * reference the package. A project the core could not read counts as referencing it.
 */
async function collectCpmPackageUsageAsync(
  projectFiles: Array<{ fsPath: string }>,
  packagesByPath: Map<string, Project["Packages"]>,
  packageId: string,
  signal?: AbortSignal
): Promise<CpmPackageUsage> {
  const usage: CpmPackageUsage = {
    aborted: false,
    cpmFiles: new Set<string>(),
    referencedCpmFiles: new Set<string>(),
  };
  const wantedId = packageId.toLowerCase();

  for (const file of projectFiles) {
    if (signal?.aborted) {
      usage.aborted = true;
      return usage;
    }

    const cpmFile = await CpmReader.FindCpmFilePathAsync(file.fsPath);
    if (!cpmFile) continue;
    usage.cpmFiles.add(cpmFile);

    const packages = packagesByPath.get(path.normalize(file.fsPath));
    if (!packages) {
      // Be conservative: if a project cannot be parsed, never delete its CPM entry.
      Logger.warn(`cleanupUnusedCpmPackage: Could not parse ${file.fsPath}`);
      usage.referencedCpmFiles.add(cpmFile);
      continue;
    }

    if (packages.some((pkg) => pkg.Id.toLowerCase() === wantedId)) {
      usage.referencedCpmFiles.add(cpmFile);
    }
  }

  return usage;
}

/** Removes the package from every CPM file no project references any more. */
async function removeUnusedCpmVersionsAsync(
  cpmFiles: Set<string>,
  referencedCpmFiles: Set<string>,
  packageId: string
): Promise<void> {
  for (const cpmFile of cpmFiles) {
    if (referencedCpmFiles.has(cpmFile)) continue;
    try {
      await CpmWriter.RemovePackageVersionAsync(cpmFile, packageId);
    } catch (err) {
      Logger.error(`cleanupUnusedCpmPackage: Failed to clean ${cpmFile}`, err);
      throw err;
    }
  }
}

async function restoreWithConflictResolutionAsync(
  projectPath: string,
  attempt = 0,
  signal?: AbortSignal,
  onProgress?: (progress: { stage: string; percent: number }) => void
): Promise<void> {
  try {
    await TaskExecutor.ExecuteCommandAsync(
      "dotnet",
      ["restore", projectPath.replace(/\\/g, "/")],
      `restore-${projectPath}`,
      signal,
      undefined,
      onProgress,
      CreateDotnetOptions(projectPath)
    );
  } catch (err) {
    await resolveRestoreConflictAsync(err, projectPath, attempt, signal);
  }
}

async function resolveRestoreConflictAsync(
  err: unknown,
  projectPath: string,
  attempt: number,
  signal?: AbortSignal
): Promise<void> {
  const MAX_ATTEMPTS = 2;
  if (!(err instanceof DotnetError) || attempt >= MAX_ATTEMPTS) throw err;

  // Only a package downgrade has an unambiguous automatic remedy (reference the
  // higher version). NU1107 conflicts between an exact pin and a lower bound
  // have no single correct answer, so they are reported instead of rewritten.
  const failure = err.failure
    ?? await ClassifyDotnetFailureAsync(err.output, { ProjectPath: projectPath });
  const conflicts = (failure.Conflicts ?? [])
    .filter((conflict) => conflict.Code === "NU1605" || conflict.Code === "NU1109")
    .filter((conflict) => conflict.PackageId && conflict.SuggestedVersion);
  if (conflicts.length === 0) throw err;

  Logger.info(`restoreWithConflictResolution: Detected ${conflicts.length} NU1605 conflict(s) in ${projectPath}, applying fixes`);
  const fixedAny = await applyConflictFixesAsync(conflicts, projectPath);
  if (!fixedAny) throw err;

  await restoreWithConflictResolutionAsync(projectPath, attempt + 1, signal);
}

async function applyConflictFixesAsync(
  conflicts: RestoreConflictInfo[],
  projectPath: string
): Promise<boolean> {
  const cpmMap = await CpmReader.GetFrameworkPackageMapAsync(projectPath);
  let fixedAny = false;

  for (const conflict of conflicts) {
    const packageId = conflict.PackageId;
    const requiredVersion = conflict.SuggestedVersion!;
    if (cpmMap && CpmReader.HasPackage(cpmMap, packageId)) {
      Logger.info(`restoreWithConflictResolution: Updating CPM ${packageId} to ${requiredVersion}`);
      await CpmWriter.UpdatePackageVersionAsync(
        projectPath,
        packageId,
        requiredVersion,
        undefined,
        undefined,
        getWorkspaceRoots()
      );
      fixedAny = true;
      continue;
    }

    const project = await parseProjectAsync(projectPath);
    if (!project.Packages.some((p) => p.Id === packageId)) continue;

    Logger.info(`restoreWithConflictResolution: Updating direct reference ${packageId} to ${requiredVersion} in ${projectPath}`);
    await TaskExecutor.ExecuteCommandAsync(
      "dotnet",
      ["add", projectPath.replace(/\\/g, "/"), "package", packageId, "--version", requiredVersion, "--no-restore"],
      `fix-conflict-${packageId}`,
      undefined,
      undefined,
      undefined,
      CreateDotnetOptions(projectPath)
    );
    fixedAny = true;
  }

  return fixedAny;
}

async function executeRemovePackageAsync(packageId: string, projectPath: string, operationId?: string, signal?: AbortSignal): Promise<void> {
  StatusBarUtils.ShowText(`Removing package ${packageId}...`);
  const args = ["remove", projectPath.replace(/\\/g, "/"), "package", packageId];
  try {
    await TaskExecutor.ExecuteCommandAsync(
      "dotnet",
      args,
      operationId ?? `remove-${packageId}`,
      signal,
      undefined,
      undefined,
      CreateDotnetOptions(projectPath)
    );
  } catch (error) {
    // The dependency analysis reads project.assets.json, which can still describe a reference
    // that was already removed from the .csproj (or was declared in an imported file). The
    // goal of an uninstall is for the package not to be a direct reference, so this is a
    // successful no-op rather than a rollback-worthy failure.
    if (isAlreadyRemovedError(error, packageId)) {
      Logger.info(
        `updateProject: ${packageId} is already absent from ${projectPath}; treating the uninstall as applied`
      );
      return;
    }
    throw error;
  }
}

function isAlreadyRemovedError(error: unknown, packageId: string): boolean {
  if (!(error instanceof DotnetError)) {
    return false;
  }

  return /does not contain any PackageReference/i.test(error.output)
    && error.output.toLowerCase().includes(packageId.toLowerCase());
}

async function executeAddPackageAsync(
  packageId: string,
  projectPath: string,
  version?: string,
  skipRestore = false,
  sourceUrl?: string,
  operationId?: string,
  signal?: AbortSignal
): Promise<void> {
  StatusBarUtils.ShowText(`Installing package ${packageId} ${version || "latest"}...`);
  const args = ["add", projectPath.replace(/\\/g, "/"), "package", packageId];

  if (version) {
    args.push("--version", version);
  }
  if (skipRestore) {
    args.push("--no-restore");
  }
  if (sourceUrl) {
    args.push("-s", sourceUrl);
  }

  await TaskExecutor.ExecuteCommandAsync(
    "dotnet",
    args,
    operationId ?? `add-${packageId}`,
    signal,
    undefined,
    undefined,
    CreateDotnetOptions(projectPath)
  );
}

async function getLatestVersionAsync(
  packageId: string,
  prerelease: boolean,
  sources: Array<{ Name: string; Url: string; Patterns?: string[] }>,
  signal?: AbortSignal
): Promise<{ version: string; versions: string[]; sourceUrl: string; sourceName: string } | null> {
  let best: { version: string; versions: string[]; sourceUrl: string; sourceName: string } | null = null;

  const mappedSources = sources.filter((source) => (source.Patterns?.length ?? 0) > 0);
  const candidates = mappedSources.length > 0
    ? sources.filter((source) =>
        source.Patterns?.some((pattern) => matchesPackagePattern(pattern, packageId))
      )
    : sources;

  const promises = candidates.map(async (source) => {
    try {
      const api = await nugetApiFactory.GetSourceApiAsync(source.Url);
      const result = await api.GetPackagesAsync(packageId, prerelease, 0, 1, signal);
      const pkg = result.data.find((p) => p.Name.toLowerCase() === packageId.toLowerCase());
      if (pkg) {
        const versions = [...new Set([
          ...(pkg.Versions ?? []).map((v) => v.Version),
          ...(pkg.Version ? [pkg.Version] : []),
        ])].filter((version) => prerelease || !version.includes("-"));
        const sorted = [...versions].sort(compareVersions);
        return {
          version: sorted[sorted.length - 1] ?? pkg.Version,
          versions: sorted,
          sourceUrl: source.Url,
          sourceName: source.Name,
          // The search payload already carries these; keep them instead of dropping them and
          // re-fetching on click.
          totalDownloads: pkg.TotalDownloads,
          verified: pkg.Verified,
        };
      }
    } catch {
      // Ignore feed errors
    }
    return null;
  });

  const results = await Promise.allSettled(promises);

  for (const result of results) {
    if (result.status === "fulfilled" && result.value) {
      if (!best || compareVersions(result.value.version, best.version) > 0) {
        best = result.value;
      }
    }
  }

  return best;
}

type VersionCompatibility = { Compatible: boolean; Known: boolean };

/**
 * Asks the source whether each version can be consumed by `frameworks`.
 *
 * Returns `null` (fail open) when there is nothing to prove: no versions, no framework that
 * parses to a .NET major, or any error talking to the feed. The returned map is keyed by the
 * response's own `Version` string; versions missing from it are unknown/allowed.
 */
async function getVersionCompatibilityAsync(
  sourceUrl: string,
  packageId: string,
  frameworks: string[],
  versions: string[],
  signal?: AbortSignal
): Promise<Map<string, VersionCompatibility> | null> {
  if (versions.length === 0) return null;
  const parsedFrameworks = frameworks.filter((framework) => getTfmMajorVersion(framework) !== null);
  if (parsedFrameworks.length === 0) return null;

  try {
    const api = await nugetApiFactory.GetSourceApiAsync(sourceUrl);
    const response = await api.GetVersionCompatibilityAsync(packageId, parsedFrameworks, versions, signal);
    const map = new Map<string, VersionCompatibility>();
    for (const entry of response.data) {
      map.set(entry.Version, { Compatible: entry.Compatible, Known: entry.Known });
    }
    return map;
  } catch (err: unknown) {
    Logger.warn(`getVersionCompatibility: ${packageId} from ${sourceUrl} failed; failing open`, err);
    return null;
  }
}

/** Per-run cache of compatibility calls, keyed by source + id + frameworks + versions. */
function getCachedCompatibilityAsync(
  cache: Map<string, Promise<Map<string, VersionCompatibility> | null>>,
  sourceUrl: string,
  packageId: string,
  frameworks: string[],
  versions: string[],
  signal?: AbortSignal
): Promise<Map<string, VersionCompatibility> | null> {
  const key = [
    sourceUrl,
    packageId,
    [...frameworks].sort((a, b) => a.localeCompare(b)).join(","),
    [...versions].sort(compareVersions).join(","),
  ].join("\0");
  let pending = cache.get(key);
  if (!pending) {
    pending = getVersionCompatibilityAsync(sourceUrl, packageId, frameworks, versions, signal);
    cache.set(key, pending);
  }
  return pending;
}

/**
 * A version is known-incompatible only when the feed proved a verdict: the entry exists,
 * `Known` is true and `Compatible` is false. Everything else (missing, unknown, compatible)
 * is allowed.
 */
function isKnownIncompatible(map: Map<string, VersionCompatibility> | null, version: string): boolean {
  if (!map) return false;
  let verdict = map.get(version);
  if (!verdict) {
    for (const [key, value] of map) {
      if (compareVersions(key, version) === 0) {
        verdict = value;
        break;
      }
    }
  }
  return verdict !== undefined && verdict.Known && !verdict.Compatible;
}

/** Major version of a NuGet version string (empty for non-numeric versions). */
function getVersionMajor(version: string): number | null {
  const release = version.split("+")[0]!.split("-")[0]!;
  const match = /^(\d+)\./.exec(release);
  return match ? Number.parseInt(match[1]!, 10) : null;
}

/** `net10.0-windows` → 10; `netstandard2.0` and unparseable TFMs → null. */
function getTfmMajorVersion(tfm: string): number | null {
  const match = /^net(\d+)\.\d+/i.exec(tfm.trim());
  return match ? Number.parseInt(match[1]!, 10) : null;
}

/**
 * Caps the recommended version of an Installed-row package to its TFM's major line.
 * Applied only when the row carries a framework and installed version, the package is
 * framework-aligned, the scope targets more than one .NET major, the override is off and the
 * row's framework parses to a major. `Versions` is left intact for the version picker.
 */
function applyLaneCap(packageObj: Package, request: GetPackageRequest): Package {
  const { Framework, InstalledVersion, ScopeTargetFrameworks } = request;
  if (!Framework || !InstalledVersion) return packageObj;
  const settings = getCpmSettings();
  if (settings.allowMajorOverride) return packageObj;
  if (!isFrameworkAlignedPackage(packageObj.Id, settings.alignedPatterns)) return packageObj;
  const scopeMajors = new Set<number>();
  for (const tfm of ScopeTargetFrameworks ?? []) {
    const major = getTfmMajorVersion(tfm);
    if (major !== null) scopeMajors.add(major);
  }
  if (scopeMajors.size <= 1) return packageObj;
  const laneMajor = getTfmMajorVersion(Framework);
  if (laneMajor === null) return packageObj;
  const allVersions = [...packageObj.Versions.map((entry) => entry.Version), packageObj.Version];
  const laneVersions = allVersions.filter((version) => getVersionMajor(version) === laneMajor);
  if (laneVersions.length === 0) return packageObj;
  const newestLane = laneVersions.reduce(
    (best, version) => (compareVersions(version, best) > 0 ? version : best),
    laneVersions[0]!
  );
  const recommended = compareVersions(newestLane, InstalledVersion) > 0 ? newestLane : InstalledVersion;
  return { ...packageObj, Version: recommended };
}

/**
 * The Installed-tab up arrow: run the lane cap first, then lower a recommended cross-major
 * version to one the row's framework can actually consume. Same-major versions are presumed
 * installable and never checked; unknown framework data leaves the recommendation unchanged.
 * `Versions` is left intact for the version picker, and the version is never raised.
 */
async function applyLaneCapAsync(
  packageObj: Package,
  request: GetPackageRequest,
  sourceUrl: string,
  signal?: AbortSignal
): Promise<Package> {
  const capped = applyLaneCap(packageObj, request);
  const { Framework, InstalledVersion } = request;
  if (!InstalledVersion || !Framework) return capped;
  if (getTfmMajorVersion(Framework) === null) return capped;
  if (compareVersions(capped.Version, InstalledVersion) <= 0) return capped;

  const installedMajor = getVersionMajor(InstalledVersion);
  if (installedMajor === null) return capped;

  const allVersions = [...new Set([...capped.Versions.map((entry) => entry.Version), capped.Version])];
  const candidates = allVersions.filter((version) => {
    const major = getVersionMajor(version);
    return compareVersions(version, InstalledVersion) > 0 && major !== null && major > installedMajor;
  });
  if (candidates.length === 0) return capped;

  const compatibility = await getVersionCompatibilityAsync(sourceUrl, capped.Id, [Framework], candidates, signal);
  if (!compatibility || !isKnownIncompatible(compatibility, capped.Version)) return capped;

  // Lower to the highest newer version that is not known-incompatible, never above what the
  // lane cap allowed. Same-major versions were not checked and are presumed installable, so
  // they remain eligible.
  const newerThanInstalled = allVersions
    .filter((version) =>
      compareVersions(version, InstalledVersion) > 0
      && compareVersions(version, capped.Version) <= 0)
    .sort(compareVersions);
  const compatible = newerThanInstalled.filter((version) => !isKnownIncompatible(compatibility, version));
  const fallback = compatible.length > 0 ? compatible[compatible.length - 1]! : InstalledVersion;
  return { ...capped, Version: fallback };
}

// ============================================================
// Update-suggestion constraints
// ============================================================

type InstalledPackageEntry = {
  version: string;
  condition: string;
  framework: string;
  laneMajor: number | null;
  /** Row target frameworks whose names parse to a .NET major; drives the compatibility gate. */
  frameworks: Set<string>;
  conditionLabel: string;
  matched: boolean;
  projects: Array<{ Name: string; Path: string; Version: string }>;
  /** Per project path: the row's version there and the frameworks it covers (empty = all). */
  contributions: Map<string, { version: string; tfms: string[] }>;
};

type OutdatedCandidate = {
  packageId: string;
  installed: InstalledPackageEntry;
  latest: {
    version: string;
    versions: string[];
    sourceUrl: string;
    sourceName: string;
    /** Absent on candidates restored from a persisted scan (older shape). */
    totalDownloads?: number | null;
    verified?: boolean | null;
  };
  /** Overall latest version for the secondary action; absent when cross-major is not allowed. */
  overallVersion?: string;
  available: string[];
};

type PackageConstraint = {
  PackageId: string;
  InstalledVersion: string;
  Range: string;
};

/**
 * A project's restored dependency graph. `packageVersions` is the flat per-id view the Cleanup
 * check reads; the constraint check reads `targets`, one per restored framework, and never merges them.
 */
type ProjectDependencyGraph = AssetsProjectGraph & {
  /** Installed version per package id (lowercased), from project.assets.json. */
  packageVersions: Map<string, string>;
};

async function loadProjectDependencyGraphAsync(projectPath: string): Promise<ProjectDependencyGraph | null> {
  const assetsPath = path.join(path.dirname(projectPath), "obj", "project.assets.json");
  try {
    const assets = JSON.parse(await fs.readFile(assetsPath, "utf8")) as AssetsFile;

    const packageVersions = new Map<string, string>();
    for (const [libraryKey, library] of Object.entries(assets.libraries ?? {})) {
      if (library.type !== "package") continue;
      const slash = libraryKey.lastIndexOf("/");
      if (slash <= 0) continue;
      packageVersions.set(libraryKey.slice(0, slash).toLowerCase(), libraryKey.slice(slash + 1));
    }

    const graph = parseAssetsGraph(assets);
    return {
      packageVersions,
      targets: graph.targets,
      transitivePinning: graph.transitivePinning || isCentralTransitivePinningEnabled(projectPath),
    };
  } catch (err) {
    Logger.debug(`getOutdatedPackages: no dependency graph for ${projectPath}`, err);
    return null;
  }
}

/**
 * Picks the dependency group that applies to one of the given target
 * frameworks. Returns null when no group matches, which callers must treat as
 * "no constraint" rather than guessing with another framework's ranges.
 */
function selectDependencyGroup(
  frameworks: Record<string, PackageDependency[]>,
  tfms: string[]
): PackageDependency[] | null {
  const keys = Object.keys(frameworks);
  if (keys.length === 0) return null;

  for (const tfm of tfms) {
    const exact = keys.find((key) => key.toLowerCase() === tfm.toLowerCase());
    if (exact) return frameworks[exact] ?? null;
  }

  for (const tfm of tfms) {
    const major = getTfmMajorVersion(tfm);
    if (major === null) continue;
    const sameMajor = keys.find(
      (key) => key.toLowerCase().startsWith("net") && getTfmMajorVersion(key) === major
    );
    if (sameMajor) return frameworks[sameMajor] ?? null;
  }

  return null;
}

/** Resolves the declared dependency ranges of one exact package version. */
async function fetchDependencyFrameworksAsync(
  packageId: string,
  version: string,
  sources: Array<{ Url: string }>,
  cache: Map<string, Promise<Record<string, PackageDependency[]> | null>>,
  signal?: AbortSignal
): Promise<Record<string, PackageDependency[]> | null> {
  const cacheKey = `${packageId.toLowerCase()}@${version}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const pending = (async () => {
    for (const source of sources) {
      try {
        const api = await nugetApiFactory.GetSourceApiAsync(source.Url);
        const pkg = await api.GetPackageAsync(packageId, true, signal);
        const versionEntry = pkg.data?.Versions.find(
          (entry) => compareVersions(entry.Version, version) === 0
        );
        if (!versionEntry) continue;
        const details = await api.GetPackageDetailsAsync(packageId, version, signal);
        return details.data.dependencies.frameworks;
      } catch (err) {
        Logger.debug(
          `getOutdatedPackages: dependency metadata unavailable for ${packageId} ${version}`,
          err
        );
      }
    }
    return null;
  })();

  cache.set(cacheKey, pending);
  return pending;
}

/**
 * Collects the ranges that installed packages declare on the candidate
 * packages in one condition group.
 *
 * The graph comes from `project.assets.json`: it tells us which installed
 * packages transitively pull in a candidate. Only those packages' metadata is
 * fetched, which is what makes this cheap enough to run during a scan.
 * Without restore output there is no graph, and the check is skipped (the
 * restore/rollback path still protects the workspace).
 */
function findLatestSatisfyingVersion(
  available: string[],
  constraints: PackageConstraint[]
): string | null {
  for (let i = available.length - 1; i >= 0; i--) {
    const version = available[i]!;
    if (constraints.every((constraint) => satisfiesVersionRange(version, constraint.Range))) {
      return version;
    }
  }
  return null;
}

/**
 * The ranges that installed packages declare on one row, read per target.
 *
 * `selectParentReferences` decides which parents reach the row in a framework it covers. Each
 * parent's metadata is read at the version its target resolved, with that target's dependency group.
 * Without restore output there is no graph, and the check is skipped (the restore/rollback path still
 * protects the workspace).
 */
type ConstraintScan = {
  scope: RowConstraintScope;
  graphs: ProjectGraphEntry[];
  sources: Array<{ Url: string }>;
  detailsCache: Map<string, Promise<Record<string, PackageDependency[]> | null>>;
  /** Package id (lowercase) to the id as the project files spell it. */
  displayIds: ReadonlyMap<string, string>;
  signal: AbortSignal | undefined;
};

async function collectConstraintsAsync(scan: ConstraintScan): Promise<PackageConstraint[]> {
  const references = selectParentReferences(scan.scope, scan.graphs);
  const constraints: PackageConstraint[] = [];
  const batchSize = 5;
  for (let i = 0; i < references.length; i += batchSize) {
    if (scan.signal?.aborted) break;
    const found = await Promise.all(
      references.slice(i, i + batchSize).map((reference) => constraintFromReferenceAsync(reference, scan))
    );
    for (const constraint of found) {
      if (constraint) addUniqueConstraint(constraints, constraint);
    }
  }
  return constraints;
}

async function constraintFromReferenceAsync(
  reference: ParentReference,
  scan: ConstraintScan
): Promise<PackageConstraint | null> {
  const frameworks = await fetchDependencyFrameworksAsync(
    reference.parentId,
    reference.parentVersion,
    scan.sources,
    scan.detailsCache,
    scan.signal
  );
  if (!frameworks) return null;

  const dependency = selectDependencyGroup(frameworks, reference.frameworks)?.find(
    (entry) => entry.package.toLowerCase() === scan.scope.packageId
  );
  if (!dependency) return null;
  return {
    PackageId: scan.displayIds.get(reference.parentId) ?? reference.displayId,
    InstalledVersion: reference.parentVersion,
    Range: dependency.versionRange,
  };
}

function addUniqueConstraint(constraints: PackageConstraint[], constraint: PackageConstraint): void {
  const duplicate = constraints.some(
    (existing) =>
      existing.PackageId === constraint.PackageId &&
      existing.InstalledVersion === constraint.InstalledVersion &&
      existing.Range === constraint.Range
  );
  if (!duplicate) constraints.push(constraint);
}

function formatConstraintReason(constraints: PackageConstraint[]): string {
  if (constraints.length === 0) return "no available version satisfies the installed dependency ranges";
  return constraints
    .map((constraint) => `${constraint.PackageId} ${constraint.InstalledVersion} requires ${constraint.Range}`)
    .join("; ");
}
