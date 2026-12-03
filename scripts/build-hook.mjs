// Builds the hook helper (src-tauri/hook) and puts it where Tauri expects a bundled
// program: src-tauri/binaries/switchyard-hook-<target triple>[.exe]. The app's own build
// checks that file exists, so this runs first: `npm run build:hook` (tauri dev and
// tauri build do it through beforeDevCommand / beforeBuildCommand).
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const host = /^host: (.+)$/m.exec(run("rustc", ["-vV"]))[1].trim();

// The machine's own target, the one `tauri build --target` is building for, and any
// named in HOOK_TARGETS (comma separated).
const targets = new Set([host, process.env.TAURI_ENV_TARGET_TRIPLE, ...(process.env.HOOK_TARGETS ?? "").split(",")].map((t) => t?.trim()).filter(Boolean));
// A Mac that can build for the other kind of Mac may be asked to: have both ready.
if (process.platform === "darwin") {
  try {
    for (const t of run("rustup", ["target", "list", "--installed"]).split("\n")) if (t.trim().endsWith("-apple-darwin")) targets.add(t.trim());
  } catch {
    // No rustup: the host target is all there is.
  }
}

mkdirSync(join(root, "binaries"), { recursive: true });
for (const target of targets) {
  execFileSync("cargo", ["build", "--release", "--manifest-path", join(root, "hook", "Cargo.toml"), "--target", target], { stdio: "inherit" });
  const ext = target.includes("windows") ? ".exe" : "";
  copyFileSync(join(root, "hook", "target", target, "release", `switchyard-hook${ext}`), join(root, "binaries", `switchyard-hook-${target}${ext}`));
  console.log(`hook helper ready for ${target}`);
}
