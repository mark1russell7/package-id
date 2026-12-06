import { describe, expect, it } from "vitest";
import { ENVIRONMENT_SETTING, closureChange, closureChanged, dependencyKey, lockClosure, lockPurl, packageKey, parsePnpmLock } from "./lockfile.ts";

/** A workspace of three importers: the root, `packages/rig` and `packages/core`. The rig links the core. */
const BEFORE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^5.9.0
        version: 5.9.2

  packages/core:
    dependencies:
      '@scope/util':
        specifier: ^1.0.0
        version: 1.0.0

  packages/rig:
    dependencies:
      core:
        specifier: workspace:*
        version: link:../core
      ws:
        specifier: ^8.18.0
        version: 8.18.0(bufferutil@4.0.8)
      sw:
        specifier: npm:string-width@^4
        version: string-width@4.2.3

packages:

  '@scope/util@1.0.0':
    resolution: {integrity: sha512-util}

  bufferutil@4.0.8:
    resolution: {integrity: sha512-bufferutil}

  node-gyp-build@4.8.0:
    resolution: {integrity: sha512-gyp}

  string-width@4.2.3:
    resolution: {integrity: sha512-width}

  typescript@5.9.2:
    resolution: {integrity: sha512-ts}

  ws@8.18.0:
    resolution: {integrity: sha512-ws}
    peerDependencies:
      bufferutil: ^4.0.1

snapshots:

  '@scope/util@1.0.0': {}

  bufferutil@4.0.8:
    dependencies:
      node-gyp-build: 4.8.0

  node-gyp-build@4.8.0: {}

  string-width@4.2.3: {}

  typescript@5.9.2: {}

  ws@8.18.0(bufferutil@4.0.8):
    optionalDependencies:
      bufferutil: 4.0.8
`;

/** This function gives the text of `BEFORE` with each `from` replaced by `to`. Each `from` must occur. */
function edit(text: string, ...pairs: [string, string][]): string {
  let out = text;
  for (const [from, to] of pairs) {
    if (!out.includes(from)) throw new Error(`no ${from}`);
    out = out.replace(from, to);
  }
  return out;
}

describe("dependencyKey", () => {
  it("gives the key of a plain version, an alias, a scoped alias, a peer set and no key for a link", () => {
    expect(dependencyKey("ws", "8.18.0")).toBe("ws@8.18.0");
    expect(dependencyKey("ws", "8.18.0(bufferutil@4.0.8)")).toBe("ws@8.18.0(bufferutil@4.0.8)");
    expect(dependencyKey("sw", "string-width@4.2.3")).toBe("string-width@4.2.3");
    expect(dependencyKey("u", "@scope/util@1.0.0")).toBe("@scope/util@1.0.0");
    expect(dependencyKey("core", "link:../core")).toBeUndefined();
    expect(dependencyKey("x", "https://codeload.github.com/a/b/tar.gz/abc")).toBe("x@https://codeload.github.com/a/b/tar.gz/abc");
    expect(dependencyKey("x", "file:x.tgz")).toBe("x@file:x.tgz");
  });
});

describe("packageKey and lockPurl", () => {
  it("drop the peers and give an npm purl with the namespace of a scope", () => {
    expect(packageKey("ws@8.18.0(bufferutil@4.0.8)")).toBe("ws@8.18.0");
    expect(packageKey("@scope/util@1.0.0")).toBe("@scope/util@1.0.0");
    expect(lockPurl("ws@8.18.0(bufferutil@4.0.8)")).toBe("pkg:npm/ws@8.18.0");
    expect(lockPurl("@scope/util@1.0.0")).toBe("pkg:npm/%40scope/util@1.0.0");
    expect(lockPurl("x@file:x.tgz")).toBe("pkg:npm/x@file:x.tgz");
  });
});

describe("parsePnpmLock", () => {
  it("reads the importers, their links and the packages", () => {
    const lock = parsePnpmLock(BEFORE);
    expect([...lock.importers.keys()].sort()).toEqual([".", "packages/core", "packages/rig"]);
    const rig = lock.importers.get("packages/rig")!;
    expect(rig.links).toEqual(["packages/core"]);
    expect(rig.packages).toEqual(["ws@8.18.0(bufferutil@4.0.8)", "string-width@4.2.3"]);
    expect(lock.packages.get("ws@8.18.0(bufferutil@4.0.8)")!.dependencies).toEqual(["bufferutil@4.0.8"]);
    expect(Object.keys(lock.settings).sort()).toEqual(["lockfileVersion", "settings"]);
  });

  it("reads the main document after the environment document of pnpm 11 and later", () => {
    const env = (pnpm: string): string =>
      `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: ${pnpm}
        version: ${pnpm}

---
`;
    const lock = parsePnpmLock(env("12.22.0") + BEFORE);
    expect(lock.importers.size).toBe(3);
    expect(Object.keys(lock.settings)).toContain(ENVIRONMENT_SETTING);
    const change = closureChange(lock, parsePnpmLock(env("12.23.0") + BEFORE), ["packages/rig"]);
    expect(change.settings).toEqual([ENVIRONMENT_SETTING]);
    expect(closureChange(parsePnpmLock(BEFORE), lock, ["packages/rig"]).settings).toEqual([ENVIRONMENT_SETTING]);
    expect(() => parsePnpmLock(`${env("1")}a: 1
---
b: 2
`)).toThrow(/more than two/);
  });

  it("refuses a text that is not a lockfile of version 9", () => {
    expect(() => parsePnpmLock("- a\n- b\n")).toThrow(/not a map/);
    expect(() => parsePnpmLock("lockfileVersion: '6.0'\n")).toThrow(/6\.0/);
  });
});

describe("lockClosure", () => {
  it("follows the links of the importers and the dependencies of the packages", () => {
    const lock = parsePnpmLock(BEFORE);
    const rig = lockClosure(lock, ["packages/rig"]);
    expect([...rig.importers].sort()).toEqual(["packages/core", "packages/rig"]);
    expect([...rig.packages].sort()).toEqual([
      "@scope/util@1.0.0",
      "bufferutil@4.0.8",
      "node-gyp-build@4.8.0",
      "string-width@4.2.3",
      "ws@8.18.0(bufferutil@4.0.8)",
    ]);
    expect([...lockClosure(lock, ["."]).packages]).toEqual(["typescript@5.9.2"]);
    expect(lockClosure(lock, ["packages/none"]).packages.size).toBe(0);
  });

  it("ends on a cycle of packages", () => {
    const text = edit(BEFORE, ["  node-gyp-build@4.8.0: {}\n", "  node-gyp-build@4.8.0:\n    dependencies:\n      bufferutil: 4.0.8\n"]);
    expect(lockClosure(parsePnpmLock(text), ["packages/rig"]).packages.size).toBe(5);
  });
});

describe("closureChange", () => {
  const rig = ["packages/rig"];

  it("is empty when the change is outside the closure", () => {
    const after = edit(
      BEFORE,
      ["        version: 5.9.2\n", "        version: 5.9.3\n"],
      ["  typescript@5.9.2:\n    resolution: {integrity: sha512-ts}", "  typescript@5.9.3:\n    resolution: {integrity: sha512-ts3}"],
      ["  typescript@5.9.2: {}", "  typescript@5.9.3: {}"],
    );
    const change = closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), rig);
    expect(closureChanged(change)).toBe(false);
    const root = closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), ["."]);
    expect(root.importers).toEqual(["."]);
    expect(root.packages.map((p) => `${p.kind} ${p.purl}`)).toEqual(["removed pkg:npm/typescript@5.9.2", "added pkg:npm/typescript@5.9.3"]);
  });

  it("names a deep package of a linked importer whose entry changes", () => {
    const after = edit(BEFORE, ["    resolution: {integrity: sha512-gyp}", "    resolution: {integrity: sha512-gyp2}"]);
    const change = closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), rig);
    expect(change).toEqual({ settings: [], importers: [], packages: [{ purl: "pkg:npm/node-gyp-build@4.8.0", key: "node-gyp-build@4.8.0", kind: "changed" }] });
    expect(closureChanged(change)).toBe(true);
  });

  it("names a change of the entry of a linked importer", () => {
    const after = edit(BEFORE, ["        specifier: ^1.0.0\n", "        specifier: ^1.0.1\n"]);
    expect(closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), rig).importers).toEqual(["packages/core"]);
  });

  it("names a change of a setting for each closure", () => {
    const after = edit(BEFORE, ["  autoInstallPeers: true", "  autoInstallPeers: false"]);
    const change = closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), rig);
    expect(change.settings).toEqual(["settings"]);
    const added = BEFORE.replace("importers:\n", "overrides:\n  ws: 8.18.1\n\nimporters:\n");
    expect(closureChange(parsePnpmLock(BEFORE), parsePnpmLock(added), ["."]).settings).toEqual(["overrides"]);
  });

  it("is empty for the same text in another order of keys", () => {
    const after = edit(BEFORE, ["  autoInstallPeers: true\n  excludeLinksFromLockfile: false", "  excludeLinksFromLockfile: false\n  autoInstallPeers: true"]);
    expect(closureChanged(closureChange(parsePnpmLock(BEFORE), parsePnpmLock(after), rig))).toBe(false);
  });
});
