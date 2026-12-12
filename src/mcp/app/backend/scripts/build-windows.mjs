import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "The native Windows installer is built on Windows.");
assert.equal(process.arch, "x64", "The first Windows bundle includes the x64 runtime.");
assert.equal(process.version, "v24.18.0", "Use official Node.js 24.18.0 x64 to build the reproducible bundle.");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2] ?? join(root, "dist", "NeralSetup-x64.exe"));
mkdirSync(output.substring(0, output.lastIndexOf("\\")), { recursive: true });
const temp = mkdtempSync(join(tmpdir(), "neral-package-"));
const pkg = join(temp, "payload");
const win = join(root, "deploy", "windows");
const common = join(win, "Common.cs");
const compiler = join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
if (!existsSync(compiler)) throw new Error("The Windows .NET Framework C# compiler is unavailable.");

function compile(source, target, ...args) {
  execFileSync(compiler, ["/nologo", "/target:winexe", "/codepage:65001", "/optimize+", "/out:" + target,
    "/reference:System.IO.Compression.dll", "/reference:System.IO.Compression.FileSystem.dll",
    "/reference:System.Web.Extensions.dll", "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
    ...args, common, join(win, source)], { windowsHide: true, stdio: "inherit" });
}

try {
  mkdirSync(pkg);
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const include = (name) => cpSync(join(root, name), join(pkg, name), { recursive: true });
  for (const path of ["src", "package.json", "package-lock.json", "node_modules", "docs/WINDOWS_INSTALL.md", "docs/BACKUP_RESTORE.md", "docs/USER_GUIDE.md",
    "docs/COMPATIBILITY.md", "docs/HANDOFF_A_B.md", "deploy/README.md",
    "scripts/host-control.mjs", "scripts/neral-file-client.mjs"]) {
    const clone = join(pkg, path);
    mkdirSync(clone.substring(0, clone.lastIndexOf("\\")), { recursive: true });
    include(path);
  }
  copyFileSync(process.execPath, join(pkg, "node.exe"));
  copyFileSync(join(win, "licenses", "Node-v24.18.0-LICENSE.txt"), join(pkg, "Node-LICENSE.txt"));
  writeFileSync(join(pkg, "VERSION"), version + "\n");
  compile("Launcher.cs", join(pkg, "Neral.exe"));
  compile("Installer.cs", join(pkg, "NeralUninstall.exe"));
  const archive = join(temp, "payload.zip");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", join(win, "pack.ps1"),
    "-PackageDirectory", pkg, "-Archive", archive], { windowsHide: true, stdio: "inherit" });
  const staged = output + "." + process.pid + ".build.exe";
  try {
    compile("Installer.cs", staged, "/resource:" + archive + ",NeralPayload");
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true });
  }
  console.log(output);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
