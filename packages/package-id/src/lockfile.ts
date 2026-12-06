/**
 * The lockfile of pnpm (`pnpm-lock.yaml`, lockfile version 9) as data: its importers and its packages as purls. The
 * module also gives the closure of a set of importers, and the packages of a closure that a change of the lockfile alters.
 *
 * A user of the closure is a plan of CI jobs. It starts a job only when the change alters a package that the job installs.
 * The functions are plain functions with no fetch and no file read.
 */
import { filterDAGFromRoot, type DAGNode } from "@mark1russell7/collections/dag";
import { parseAllDocuments } from "yaml";
import { formatPurl } from "./purl.ts";

/** The lockfile versions that `parsePnpmLock` reads. */
export const PNPM_LOCK_VERSIONS: readonly string[] = ["9.0"];

/**
 * The top-level fields of a lockfile that change the install of each importer. A change of one of them alters each
 * closure.
 */
export const LOCK_SETTINGS: readonly string[] = [
  "lockfileVersion",
  "settings",
  "overrides",
  "packageExtensionsChecksum",
  "patchedDependencies",
  "pnpmfileChecksum",
  "catalogs",
  "ignoredOptionalDependencies",
];

/**
 * The setting of the environment document. pnpm 11 and later write it before the main document: the version of pnpm
 * and the config dependencies. A change of the document alters each closure, because it changes the tool that installs.
 */
export const ENVIRONMENT_SETTING = "environment";

/** One package of a lockfile, at one version and with one set of peers. */
export interface LockPackage {
  /** The key of the package in `snapshots`, for example `ws@8.18.0(bufferutil@4.0.8)`. */
  readonly key: string;
  /** The purl of the package with its version. It has no peers: two keys can have the same purl. */
  readonly purl: string;
  /** The keys of the packages that this package depends on, its optional dependencies included. */
  readonly dependencies: readonly string[];
  /** The canonical JSON text of the entry of the package and of its snapshot. A change of the text alters the install. */
  readonly fingerprint: string;
}

/** One importer (one folder of the workspace) of a lockfile. */
export interface LockImporter {
  /** The path of the importer, for example `.` or `packages/rig`. */
  readonly path: string;
  /** The keys of the packages of each dependency of the importer, its dev and optional dependencies included. */
  readonly packages: readonly string[];
  /** The paths of the importers that the importer links (`link:` versions, normally `workspace:` dependencies). */
  readonly links: readonly string[];
  /** The canonical JSON text of the entry of the importer. */
  readonly fingerprint: string;
}

/** A lockfile of pnpm as data. */
export interface PnpmLock {
  /** The canonical JSON text of each field of `LOCK_SETTINGS` and of the environment document (`ENVIRONMENT_SETTING`). */
  readonly settings: Readonly<Record<string, string>>;
  readonly importers: ReadonlyMap<string, LockImporter>;
  readonly packages: ReadonlyMap<string, LockPackage>;
}

/** A change of one package of a closure. */
export interface LockChange {
  readonly purl: string;
  /** The key of the package in `snapshots`. */
  readonly key: string;
  readonly kind: "added" | "removed" | "changed";
}

/** The change of a closure between two lockfiles. */
export interface ClosureChange {
  /** The fields of `LOCK_SETTINGS` and `ENVIRONMENT_SETTING` that the change alters. Each of them alters the whole closure. */
  readonly settings: readonly string[];
  /** The importers of the closure whose entry the change alters, adds or removes. */
  readonly importers: readonly string[];
  /** The packages of the closure that the change adds, removes or alters, in the order of their keys. */
  readonly packages: readonly LockChange[];
}

type Entries = Record<string, unknown>;

const isRecord = (value: unknown): value is Entries => typeof value === "object" && value !== null && !Array.isArray(value);

/** This function gives the canonical JSON text of a value: the keys of each object in their order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * This function gives the key of the package of a dependency `name` with the version `ref`, as pnpm writes it in
 * `snapshots`. A `link:` version gives `undefined`. An alias (`string-width@4.2.3`) and a scoped alias keep their key.
 */
export function dependencyKey(name: string, ref: string): string | undefined {
  if (ref.startsWith("link:")) return undefined;
  if (ref.startsWith("@")) return ref;
  const at = ref.indexOf("@");
  if (at === -1) return `${name}@${ref}`;
  const colon = ref.indexOf(":");
  const bracket = ref.indexOf("(");
  if ((colon === -1 || at < colon) && (bracket === -1 || at < bracket)) return ref;
  return `${name}@${ref}`;
}

/** This function gives the key of a package with no peers: `ws@8.18.0(bufferutil@4.0.8)` gives `ws@8.18.0`. */
export function packageKey(key: string): string {
  const bracket = key.indexOf("(", 1);
  return bracket === -1 ? key : key.slice(0, bracket);
}

/** This function gives the purl of a key of a lockfile, with no peers. A version that is not a plain version stays as it is. */
export function lockPurl(key: string): string {
  const plain = packageKey(key);
  const at = plain.indexOf("@", 1);
  const full = at === -1 ? plain : plain.slice(0, at);
  const version = at === -1 ? undefined : plain.slice(at + 1);
  const slash = full.startsWith("@") ? full.indexOf("/") : -1;
  const namespace = slash === -1 ? undefined : full.slice(0, slash);
  const name = slash === -1 ? full : full.slice(slash + 1);
  return (
    formatPurl({ type: "npm", ...(namespace === undefined ? {} : { namespace }), name, ...(version === undefined ? {} : { version }) }) ??
    `pkg:npm/${encodeURIComponent(plain)}`
  );
}

/** This function gives the keys of the dependencies of an entry: each `name: ref` of the fields `fields`. */
function keysOf(entry: Entries, fields: readonly string[], version: (value: unknown) => string | undefined): { keys: string[]; links: string[] } {
  const keys: string[] = [];
  const links: string[] = [];
  for (const field of fields) {
    const deps = entry[field];
    if (!isRecord(deps)) continue;
    for (const [name, value] of Object.entries(deps)) {
      const ref = version(value);
      if (ref === undefined) continue;
      const key = dependencyKey(name, ref);
      if (key === undefined) links.push(ref.slice("link:".length));
      else keys.push(key);
    }
  }
  return { keys, links };
}

/** This function joins a path of an importer and a relative path of a link, with `/` and no `.` or `..` segment. */
function joinLink(from: string, link: string): string {
  const parts = from === "." ? [] : from.split("/");
  for (const part of link.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.length === 0 ? "." : parts.join("/");
}

/**
 * This function reads the text of a `pnpm-lock.yaml`: one main document, or an environment document and then the main
 * document. It throws when the text is not a lockfile of a version of `PNPM_LOCK_VERSIONS`.
 */
export function parsePnpmLock(text: string): PnpmLock {
  const docs = parseAllDocuments(text);
  if (!Array.isArray(docs) || docs.length === 0 || docs.length > 2) throw new Error("The text is not a pnpm lockfile: it has no document or more than two.");
  for (const part of docs) if (part.errors.length > 0) throw part.errors[0]!;
  const doc: unknown = docs[docs.length - 1]!.toJS();
  if (!isRecord(doc)) throw new Error("The text is not a pnpm lockfile: it is not a map.");
  const version = String(doc["lockfileVersion"]);
  if (!PNPM_LOCK_VERSIONS.includes(version)) throw new Error(`The lockfile version ${version} is not one of ${PNPM_LOCK_VERSIONS.join(", ")}.`);
  const settings: Record<string, string> = {};
  for (const field of LOCK_SETTINGS) if (doc[field] !== undefined) settings[field] = canonical(doc[field]);
  if (docs.length === 2) settings[ENVIRONMENT_SETTING] = canonical(docs[0]!.toJS());

  const importers = new Map<string, LockImporter>();
  const rawImporters = isRecord(doc["importers"]) ? doc["importers"] : {};
  for (const [path, raw] of Object.entries(rawImporters)) {
    const entry = isRecord(raw) ? raw : {};
    const { keys, links } = keysOf(entry, ["dependencies", "devDependencies", "optionalDependencies"], (value) =>
      isRecord(value) && typeof value["version"] === "string" ? value["version"] : undefined,
    );
    importers.set(path, { path, packages: keys, links: links.map((link) => joinLink(path, link)), fingerprint: canonical(entry) });
  }

  const packages = new Map<string, LockPackage>();
  const metas = isRecord(doc["packages"]) ? doc["packages"] : {};
  const snapshots = isRecord(doc["snapshots"]) ? doc["snapshots"] : {};
  for (const [key, raw] of Object.entries(snapshots)) {
    const snapshot = isRecord(raw) ? raw : {};
    const { keys } = keysOf(snapshot, ["dependencies", "optionalDependencies"], (value) => (typeof value === "string" ? value : undefined));
    const meta = metas[packageKey(key)] ?? null;
    packages.set(key, { key, purl: lockPurl(key), dependencies: keys, fingerprint: canonical({ meta, snapshot }) });
  }
  return { settings, importers, packages };
}

/** The node of the root of a closure. No key of a lockfile has this form, because a key has an `@` after its first character. */
const ROOT = "\u0000root";

/**
 * This function gives the closure of the importers `roots`: the importers that they link, and the keys of each package
 * that one of them reaches. An importer that the lockfile does not have adds nothing. The reach is the query
 * `filterDAGFromRoot` of `@mark1russell7/collections`. A cycle of packages is no problem for it.
 */
export function lockClosure(lock: PnpmLock, roots: readonly string[]): { importers: Set<string>; packages: Set<string> } {
  const nodes = new Map<string, DAGNode>();
  const importerNode = (path: string): string => `\u0000importer:${path}`;
  for (const importer of lock.importers.values()) {
    nodes.set(importerNode(importer.path), { id: importerNode(importer.path), dependencies: [...importer.links.map(importerNode), ...importer.packages] });
  }
  for (const pkg of lock.packages.values()) nodes.set(pkg.key, { id: pkg.key, dependencies: [...pkg.dependencies] });
  nodes.set(ROOT, { id: ROOT, dependencies: roots.map(importerNode) });
  const reached = filterDAGFromRoot(nodes, ROOT);
  const importers = new Set<string>();
  const packages = new Set<string>();
  for (const id of reached.keys()) {
    if (id === ROOT) continue;
    if (id.startsWith("\u0000importer:")) importers.add(id.slice("\u0000importer:".length));
    else packages.add(id);
  }
  return { importers, packages };
}

/**
 * This function gives the change of the closure of `roots` from the lockfile `before` to the lockfile `after`. A package
 * counts when it is in the closure before or after the change, and the change adds it, removes it or alters its entry.
 * A field of `LOCK_SETTINGS` counts when its text changes. An importer counts when its entry changes.
 * An empty change tells that the install of the closure is the same.
 */
export function closureChange(before: PnpmLock, after: PnpmLock, roots: readonly string[]): ClosureChange {
  const fields = new Set([...Object.keys(before.settings), ...Object.keys(after.settings)]);
  const settings = [...LOCK_SETTINGS, ENVIRONMENT_SETTING].filter((field) => fields.has(field) && before.settings[field] !== after.settings[field]);
  const old = lockClosure(before, roots);
  const now = lockClosure(after, roots);
  const importers = [...new Set([...old.importers, ...now.importers])]
    .filter((path) => before.importers.get(path)?.fingerprint !== after.importers.get(path)?.fingerprint)
    .sort();
  const packages: LockChange[] = [];
  for (const key of [...new Set([...old.packages, ...now.packages])].sort()) {
    const was = old.packages.has(key) ? before.packages.get(key) : undefined;
    const is = now.packages.has(key) ? after.packages.get(key) : undefined;
    if (was === undefined && is === undefined) continue;
    const purl = (is ?? was)?.purl ?? lockPurl(key);
    if (was === undefined) packages.push({ purl, key, kind: "added" });
    else if (is === undefined) packages.push({ purl, key, kind: "removed" });
    else if (was.fingerprint !== is.fingerprint) packages.push({ purl, key, kind: "changed" });
  }
  return { settings, importers, packages };
}

/** This function tells if a change of a closure alters the install of the closure. */
export function closureChanged(change: ClosureChange): boolean {
  return change.settings.length > 0 || change.importers.length > 0 || change.packages.length > 0;
}
