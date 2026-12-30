#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const rawArg = process.argv[2] ?? "";
const version = rawArg.trim().replace(/^refs\/tags\//, "").replace(/^[vV]/, "");

if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`[sync-version] Invalid semver tag/version: "${rawArg}"`);
  process.exit(1);
}

// 1. Update root Cargo.toml ([workspace.package] version)
const cargoPath = path.join(rootDir, "Cargo.toml");
const cargoText = fs.readFileSync(cargoPath, "utf8");
const updatedCargo = cargoText.replace(
  /(\[workspace\.package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m,
  `$1${version}$3`
);
if (updatedCargo === cargoText && !cargoText.includes(`version = "${version}"`)) {
  console.error("[sync-version] Failed to locate [workspace.package] version in Cargo.toml");
  process.exit(1);
}
fs.writeFileSync(cargoPath, updatedCargo, "utf8");

// 2. Update apps/desktop/src-tauri/tauri.conf.json
const tauriConfPath = path.join(rootDir, "apps/desktop/src-tauri/tauri.conf.json");
const tauriConfText = fs.readFileSync(tauriConfPath, "utf8");
const updatedTauriConf = tauriConfText.replace(
  /("version"\s*:\s*")([^"]+)(")/,
  `$1${version}$3`
);
fs.writeFileSync(tauriConfPath, updatedTauriConf, "utf8");

// 3. Update apps/desktop/package.json
const desktopPkgPath = path.join(rootDir, "apps/desktop/package.json");
const desktopPkgText = fs.readFileSync(desktopPkgPath, "utf8");
const updatedDesktopPkg = desktopPkgText.replace(
  /("version"\s*:\s*")([^"]+)(")/,
  `$1${version}$3`
);
fs.writeFileSync(desktopPkgPath, updatedDesktopPkg, "utf8");

console.log(`[sync-version] Synced workspace version to ${version}`);
