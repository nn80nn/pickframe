import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const target = process.env.TAURI_ENV_TARGET_TRIPLE;
if (!target?.includes("-windows-")) process.exit(0);

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = join(root, "src-tauri", "Cargo.toml");
const cargo = process.env.CARGO || "cargo";
const compiler = process.platform !== "win32" && target.endsWith("-msvc") ? ["xwin"] : [];
const profile = process.env.TAURI_ENV_DEBUG === "true" ? "debug" : "release";
const args = [
  ...compiler, "build", "--locked", "--manifest-path", manifest,
  "--target", target, "--package", "pickframe-thumbnail",
  ...(profile === "release" ? ["--release"] : []),
];
const result = spawnSync(cargo, args, { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const { target_directory: targetDirectory } = JSON.parse(execFileSync(cargo, [
  "metadata", "--locked", "--no-deps", "--format-version", "1", "--manifest-path", manifest,
], { cwd: root, encoding: "utf8" }));
const tauri = dirname(manifest);
copyFileSync(
  join(targetDirectory, target, profile, "pickframe_thumbnail.dll"),
  join(tauri, "windows", "thumbnail-provider.dll"),
);
const raw = readFileSync(join(tauri, "core", "raw-extensions.txt"), "utf8").trim().split(/\s+/);
const raster = readFileSync(join(tauri, "core", "raster-formats.txt"), "utf8").trim().split(/\r?\n/)
  .flatMap((line) => line.trim().split(/\s+/).slice(1));
const associations = [
  '!define PICKFRAME_THUMBNAIL_DLL "${__FILEDIR__}' + sep + 'thumbnail-provider.dll"',
  "!macro PickFrameFileTypes ACTION",
  ...raster.map((ext) => `  !insertmacro ${"$"}{ACTION} "${ext}" "raster"`),
  ...raw.map((ext) => `  !insertmacro ${"$"}{ACTION} "${ext}" "raw"`),
  "!macroend",
  "",
];
writeFileSync(join(tauri, "windows", "associations.nsh"), associations.join("\n"));
