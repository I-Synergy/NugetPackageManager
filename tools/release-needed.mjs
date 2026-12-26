#!/usr/bin/env node
/**
 * Decides whether a push to `main` changes what users install, so only then a new version is published.
 *
 * Compares the current commit with the last release tag, so a change that was skipped before still counts:
 *
 *   - a file that matches SHIPPED_PATHS (set at the top of the release workflow; the last matching line decides, `!` excludes);
 *   - the npm packages that are not only used for development, and everything in package.json that users notice;
 *   - the version of a NuGet package that a project under `src/` references.
 *
 * Writes `needed=true` or `needed=false` to GITHUB_OUTPUT and the reasons to the log.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Parts of package.json that never reach a user. The lock file shows which package versions do. */
const DEVELOPMENT_ONLY = ["version", "scripts", "devDependencies", "overrides"];

/** The place of git on the Linux runners, so nothing else in PATH can take over. */
const GIT = "/usr/bin/git";

const WILDCARDS = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" };

/** The same meaning as `paths` in GitHub Actions: `**` crosses folders and `*` does not. */
export function expression(pattern) {
  const parts = pattern.split(/(\*\*\/|\*\*|\*)/).map((part) => WILDCARDS[part] ?? part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`));
  return new RegExp(`^${parts.join("")}$`);
}

export function isShipped(file, patterns) {
  const decisive = patterns.findLast((pattern) => expression(pattern.replace(/^!/, "")).test(file));
  return decisive !== undefined && !decisive.startsWith("!");
}

export function manifestForUsers(text) {
  const manifest = JSON.parse(text || "{}");
  for (const key of DEVELOPMENT_ONLY) delete manifest[key];
  return JSON.stringify(manifest);
}

/** The npm packages that can end up in the bundle, each with its version. */
export function runtimePackages(text) {
  const packages = Object.entries(JSON.parse(text || "{}").packages ?? {});
  return new Map(packages.filter(([path, entry]) => path && !entry.dev && !entry.devOptional).map(([path, entry]) => [path, entry.version]));
}

/** The NuGet versions of the packages named in `used`. A package can be listed for several target frameworks. */
export function nugetVersions(text, used) {
  const versions = new Map();
  for (const [, name, version] of text.matchAll(/<PackageVersion\s+Include="([^"]+)"\s+Version="([^"]+)"/g)) {
    if (used.has(name)) versions.set(name, [versions.get(name), version].filter(Boolean).join(" "));
  }
  return versions;
}

export function changedVersions(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .map((name) => `${name}: ${before.get(name) ?? "none"} -> ${after.get(name) ?? "none"}`);
}

function git(...args) {
  return execFileSync(GIT, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function filesAt(ref) {
  return git("ls-tree", "-r", "--name-only", "-z", ref).split("\0").filter(Boolean);
}

function reasonsSince(tag, patterns) {
  const existing = { [tag]: new Set(filesAt(tag)), HEAD: new Set(filesAt("HEAD")) };
  const read = (ref, file) => (existing[ref].has(file) ? git("show", `${ref}:${file}`) : "");
  const compare = (file, parse) => changedVersions(parse(read(tag, file)), parse(read("HEAD", file)));

  const reasons = git("diff", "--name-only", "--no-renames", "-z", tag, "HEAD").split("\0").filter((file) => file && isShipped(file, patterns));
  if (manifestForUsers(read(tag, "package.json")) !== manifestForUsers(read("HEAD", "package.json"))) reasons.push("package.json");
  reasons.push(...compare("package-lock.json", runtimePackages));

  const projects = [...existing.HEAD].filter((file) => file.startsWith("src/") && file.endsWith(".csproj"));
  const used = new Set(projects.flatMap((file) => [...read("HEAD", file).matchAll(/<PackageReference\s[^>]*?Include="([^"]+)"/g)].map((match) => match[1])));
  reasons.push(...compare("Directory.Packages.props", (text) => nugetVersions(text, used)));
  return reasons;
}

function lastRelease() {
  try {
    return git("describe", "--tags", "--abbrev=0", "HEAD").trim();
  } catch {
    return "";
  }
}

function main() {
  const patterns = (process.env.SHIPPED_PATHS ?? "").split(/\s+/).filter(Boolean);
  if (patterns.length === 0) throw new Error("SHIPPED_PATHS is empty");
  const tag = lastRelease();
  const reasons = tag ? reasonsSince(tag, patterns) : ["there is no release yet"];
  console.log(reasons.length ? `Changed for users since ${tag || "the start"}:` : `::notice::Nothing changed for users since ${tag}, so nothing is published.`);
  for (const reason of reasons) console.log(`- ${reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `needed=${reasons.length > 0}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
