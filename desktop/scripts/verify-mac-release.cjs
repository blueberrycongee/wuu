const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, statSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const yaml = require("js-yaml");
const { join, resolve } = require("node:path");
const { releaseSigningIdentity } = require("./check-release-signing.cjs");

const app = resolve(process.argv[2] || "release/mac-arm64/wuu.app");
const release = process.env.WUU_RELEASE === "1";
const requirementArgs = release
  ? ["-R", `=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf = H"${releaseSigningIdentity()}" and certificate leaf[subject.OU] = "${process.env.WUU_RELEASE_TEAM_ID}"`]
  : [];
execFileSync("codesign", ["--verify", "--deep", "--strict", ...requirementArgs, app]);
const bin = join(app, "Contents", "Resources", "bin");
const skipCua = !release && process.env.WUU_SKIP_CUA_MAC === "1";
const requiredBinaries = skipCua
  ? ["wuu-core"]
  : ["wuu-core", "wuu-cua-mac", "wuu-cua-mac-pip"];
for (const name of requiredBinaries) {
  const path = join(bin, name);
  if (!(statSync(path).mode & 0o111)) throw new Error(`${name} is not executable`);
  execFileSync("codesign", ["--verify", "--strict", ...requirementArgs, path]);
}
if (release) {
  const home = mkdtempSync(join(tmpdir(), "wuu-release-plugins-"));
  try {
    const plugins = JSON.parse(execFileSync(join(bin, "wuu-core"), ["plugin", "list", "--json"], {
      encoding: "utf8",
      env: { ...process.env, WUU_HOME: home },
    }));
    const ids = new Set(plugins.map(plugin => plugin.id));
    if (!plugins.some(plugin => plugin.id === "todo" && plugin.source === "bundled")) {
      throw new Error("Packaged core did not discover the bundled todo plugin");
    }
    for (const id of ["personal", "design-mode"]) {
      if (ids.has(id)) throw new Error(`Packaged core must not include ${id}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const rg = join(app, "Contents", "Resources", "tools", "rg");
if (!(statSync(rg).mode & 0o111)) throw new Error("bundled rg is not executable");
execFileSync("codesign", ["--verify", "--strict", ...requirementArgs, rg]);
execFileSync(rg, ["--version"]);
statSync(join(app, "Contents", "Resources", "licenses", "ripgrep", "LICENSE-MIT"));
if (skipCua) {
  for (const name of ["wuu-cua-mac", "wuu-cua-mac-pip"]) {
    try {
      statSync(join(bin, name));
      throw new Error(`release must not include ${name}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
} else {
  const main = statSync(join(bin, "wuu-cua-mac"));
  const pip = statSync(join(bin, "wuu-cua-mac-pip"));
  if (main.dev === pip.dev && main.ino === pip.ino) throw new Error("CUA capture roles must use separate files");
}
const appSnapshot = join(app, "Contents", "Resources", "app-context", "Wuu App Snapshot.app");
const appSnapshotExecutable = join(appSnapshot, "Contents", "MacOS", "wuu-app-context");
if (!(statSync(appSnapshotExecutable).mode & 0o111)) throw new Error("App Snapshot helper is not executable");
execFileSync("codesign", ["--verify", "--deep", "--strict", ...requirementArgs, appSnapshot]);
const captureBridge = join(app, "Contents", "Resources", "app-context", "capture-target.node");
const bridgeNotice = statSync(join(app, "Contents", "Resources", "app-context", "LICENSE.node-api-headers.txt"));
if (!bridgeNotice.isFile() || bridgeNotice.size === 0) throw new Error("Capture bridge dependency license is missing");
execFileSync("codesign", ["--verify", "--strict", ...requirementArgs, captureBridge]);
const mainExecutable = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
const appArchitectures = execFileSync("lipo", ["-archs", join(app, "Contents", "MacOS", mainExecutable)], { encoding: "utf8" }).trim().split(/\s+/);
for (const binary of [...requiredBinaries.map((name) => join(bin, name)), appSnapshotExecutable, captureBridge]) {
  execFileSync("lipo", [binary, "-verify_arch", ...appArchitectures]);
}
const bundleID = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
if (bundleID !== "com.blueberrycongee.wuu") throw new Error("Release bundle identity changed");
if (release) {
  const feed = yaml.load(readFileSync(join(app, "Contents", "Resources", "app-update.yml"), "utf8"));
  if (feed.provider !== "github" || feed.owner !== "blueberrycongee" || feed.repo !== "wuu") {
    throw new Error("Unexpected release update feed");
  }
  for (const path of [app, ...requiredBinaries.map((name) => join(bin, name)), rg, appSnapshot, captureBridge]) {
    const result = spawnSync("codesign", ["-d", "--verbose=4", path], { encoding: "utf8" });
    if (result.status !== 0 || !/flags=.*\bruntime\b/.test(result.stderr) || !/^Timestamp=/m.test(result.stderr)) {
      throw new Error(`Missing hardened runtime or secure timestamp: ${path}`);
    }
  }
}
console.log(skipCua
  ? "Verified release signature, bundle identity, and absence of CUA executables."
  : "Verified release signature, bundle identity, and bundled CUA executables.");
