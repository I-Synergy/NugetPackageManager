/**
 * Pure reading of `project.assets.json` for the dependency-constraint check of the outdated scan
 * and the batch-update preflight.
 *
 * Restore writes one target per framework (`net10.0`, `net10.0-windows10.0.26100.0/win-x64`,
 * `net11.0-windows`, ...). Constraints are judged per target and never merged: a net10 row must
 * not be held back by a parent that only exists in the net11 target.
 */

import { compareVersions } from "./version";

/** The fields of `project.assets.json` the constraint check reads. */
/** `project.frameworks[<target key without RID>]`: the direct references and central versions of one target. */
type AssetsFrameworkSection = {
  targetAlias?: string;
  dependencies?: Record<string, unknown>;
  centralPackageVersions?: Record<string, string>;
};

/** One library entry of a target: `Id/Version` with its declared dependencies. */
type AssetsTargetEntry = { type?: string; dependencies?: Record<string, string> };

export type AssetsFile = {
  libraries?: Record<string, { type?: string }>;
  targets?: Record<string, Record<string, AssetsTargetEntry>>;
  project?: {
    frameworks?: Record<string, AssetsFrameworkSection>;
    restore?: { centralPackageTransitivePinningEnabled?: boolean };
  };
};

export type AssetsTargetGraph = {
  /** Target key without its runtime identifier; legacy `.NETStandard,Version=v2.0` is spelled `netstandard2.0`. */
  framework: string;
  /** `project.frameworks[...].targetAlias`, falling back to `framework`. */
  targetAlias: string;
  /** Package id (lowercase) to the version this target resolved. */
  packages: Map<string, string>;
  /** Package id (lowercase) to the id as the assets spell it. */
  displayIds: Map<string, string>;
  /** Child id (lowercase) to the package parents (lowercase) whose dependencies name it. */
  parentsByChild: Map<string, Set<string>>;
  /** Ids a project reference of this target declares (lowercase); they arrive through that project. */
  projectReferenceChildren: Set<string>;
  /** Ids the project references directly for this framework; null when the assets have no direct section. */
  directIds: Set<string> | null;
  /** `centralPackageVersions` (lowercase id to version). */
  centralVersions: Map<string, string>;
};

export type AssetsProjectGraph = {
  targets: AssetsTargetGraph[];
  /** `restore.centralPackageTransitivePinningEnabled`. */
  transitivePinning: boolean;
};

/** Which rows of one package a project carries: its resolved version and the frameworks it applies to. */
export type RowContribution = {
  /** The row's version in this project; absent when the check is not about a particular version. */
  version?: string;
  /** Requested frameworks the row covers; empty means every target of the project. */
  tfms: readonly string[];
};

export type RowConstraintScope = {
  /** Lowercase package id of the row. */
  packageId: string;
  /** Projects carrying the row, keyed by project path. */
  contributions: ReadonlyMap<string, RowContribution>;
};

export type ProjectGraphEntry = { projectPath: string; graph: AssetsProjectGraph };

/** A package parent whose declared ranges may constrain the row. */
export type ParentReference = {
  /** Lowercase parent id. */
  parentId: string;
  /** Parent id as the assets spell it. */
  displayId: string;
  /** The version the target resolved the parent to. */
  parentVersion: string;
  /** Framework names to pick the parent's dependency group with, most specific first. */
  frameworks: string[];
};

const LEGACY_TARGET_KEY = /^\.(NETStandard|NETCoreApp|NETFramework),Version=v(\d+)\.(\d+)$/;

/** The framework a target key names, without the runtime identifier. */
export function targetFrameworkOf(targetKey: string): string {
  const bare = targetKey.split("/")[0] ?? targetKey;
  const legacy = LEGACY_TARGET_KEY.exec(bare);
  if (!legacy) return bare;
  const [, family = "", major = "0", minor = "0"] = legacy;
  if (family === "NETStandard") return `netstandard${major}.${minor}`;
  if (family === "NETFramework") return `net${major}${minor}`;
  return `net${major}.${minor}`;
}

/** The frameworks a CPM version line covers; an empty list means every target of the project. */
export function resolutionFrameworks(resolution: { Tfm: string; Tfms?: string[] }): string[] {
  if (resolution.Tfms && resolution.Tfms.length > 0) return resolution.Tfms;
  return resolution.Tfm ? [resolution.Tfm] : [];
}

/** Whether a target is one of the requested frameworks; an empty request covers every target. */
export function targetMatchesTfms(target: AssetsTargetGraph, tfms: readonly string[]): boolean {
  if (tfms.length === 0) return true;
  const framework = target.framework.toLowerCase();
  const alias = target.targetAlias.toLowerCase();
  return tfms.some((tfm) => {
    const lower = tfm.toLowerCase();
    return lower === framework || lower === alias;
  });
}

export function parseAssetsGraph(assets: AssetsFile): AssetsProjectGraph {
  const libraryTypes = new Map<string, string | undefined>(
    Object.entries(assets.libraries ?? {}).map(([key, library]) => [key, library.type])
  );
  const frameworks = assets.project?.frameworks ?? {};
  const targets = Object.entries(assets.targets ?? {}).map(([targetKey, entries]) =>
    parseTarget(targetKey, entries, libraryTypes, frameworks)
  );
  return {
    targets,
    transitivePinning: assets.project?.restore?.centralPackageTransitivePinningEnabled === true,
  };
}

function parseTarget(
  targetKey: string,
  entries: Record<string, AssetsTargetEntry>,
  libraryTypes: Map<string, string | undefined>,
  frameworks: Record<string, AssetsFrameworkSection>
): AssetsTargetGraph {
  const bareKey = targetKey.split("/")[0] ?? targetKey;
  const section = frameworks[bareKey];
  const framework = targetFrameworkOf(targetKey);
  const graph: AssetsTargetGraph = {
    framework,
    targetAlias: section?.targetAlias ?? framework,
    packages: new Map(),
    displayIds: new Map(),
    parentsByChild: new Map(),
    projectReferenceChildren: new Set(),
    directIds: section?.dependencies
      ? new Set(Object.keys(section.dependencies).map((id) => id.toLowerCase()))
      : null,
    centralVersions: new Map(
      Object.entries(section?.centralPackageVersions ?? {}).map(([id, version]) => [id.toLowerCase(), version])
    ),
  };

  for (const [key, entry] of Object.entries(entries)) {
    const slash = key.lastIndexOf("/");
    if (slash <= 0) continue;
    const id = key.slice(0, slash);
    const lowerId = id.toLowerCase();
    const children = Object.keys(entry.dependencies ?? {});
    if ((entry.type ?? libraryTypes.get(key)) === "project") {
      for (const child of children) graph.projectReferenceChildren.add(child.toLowerCase());
      continue;
    }

    graph.packages.set(lowerId, key.slice(slash + 1));
    graph.displayIds.set(lowerId, id);
    for (const child of children) {
      const lowerChild = child.toLowerCase();
      const parents = graph.parentsByChild.get(lowerChild) ?? new Set<string>();
      parents.add(lowerId);
      graph.parentsByChild.set(lowerChild, parents);
    }
  }
  return graph;
}

/**
 * The package parents whose declared ranges constrain one row.
 *
 * A target counts when it belongs to a project of the row, matches the row's frameworks, and:
 * - the project references the package directly (or the assets have no direct section); or
 * - a project reference of the target declares the package at the row's version; or
 * - transitive pinning is on, the target holds the package at its central version, and that
 *   version is the row's version.
 * Targets of other projects count only through the last two rules.
 */
export function selectParentReferences(
  scope: RowConstraintScope,
  graphs: readonly ProjectGraphEntry[]
): ParentReference[] {
  const versions = contributedVersions(scope.contributions);
  const found = new Map<string, ParentReference>();

  for (const { projectPath, graph } of graphs) {
    const own = scope.contributions.get(projectPath);
    for (const target of graph.targets) {
      // The row's framework filter applies to its own project only. Another project reaches the
      // row through a project reference or a pinned central version, and those rules already
      // compare the version, so a net11-only target there must not be dropped by the row's TFMs.
      if (own && !targetMatchesTfms(target, own.tfms)) continue;
      if (!consumesRow(target, graph, scope.packageId, own, versions)) continue;
      addParentReferences(found, target, scope.packageId);
    }
  }
  return [...found.values()];
}

function consumesRow(
  target: AssetsTargetGraph,
  graph: AssetsProjectGraph,
  packageId: string,
  own: RowContribution | undefined,
  versions: ReadonlySet<string>
): boolean {
  if (own && (target.directIds === null || target.directIds.has(packageId))) return true;

  const version = target.packages.get(packageId);
  if (version === undefined || !acceptsVersion(version, own, versions)) return false;
  if (target.projectReferenceChildren.has(packageId)) return true;

  const central = target.centralVersions.get(packageId);
  return graph.transitivePinning && central !== undefined && acceptsVersion(central, own, versions);
}

/** Versions are compared by value: `1.0.0.0` and `1.0.0` are the same version to NuGet. */
function acceptsVersion(version: string, own: RowContribution | undefined, versions: ReadonlySet<string>): boolean {
  if (own?.version !== undefined) return compareVersions(version, own.version) === 0;
  if (versions.size === 0) return true;
  return [...versions].some((contributed) => compareVersions(version, contributed) === 0);
}

function addParentReferences(
  found: Map<string, ParentReference>,
  target: AssetsTargetGraph,
  packageId: string
): void {
  const frameworks = [...new Set([target.targetAlias, target.framework])];
  for (const parentId of target.parentsByChild.get(packageId) ?? []) {
    const parentVersion = target.packages.get(parentId);
    if (parentVersion === undefined) continue;
    const key = `${parentId}\0${parentVersion}\0${frameworks.join("\0")}`;
    if (found.has(key)) continue;
    found.set(key, {
      parentId,
      displayId: target.displayIds.get(parentId) ?? parentId,
      parentVersion,
      frameworks,
    });
  }
}

function contributedVersions(contributions: ReadonlyMap<string, RowContribution>): Set<string> {
  const versions = new Set<string>();
  for (const contribution of contributions.values()) {
    if (contribution.version !== undefined) versions.add(contribution.version);
  }
  return versions;
}

