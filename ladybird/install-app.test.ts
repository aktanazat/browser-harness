import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (cmd: string[], cwd?: string) => {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

// 11-29: the installed app's binaries reached the build's libraries through
// absolute rpaths, and the app failed "Library not loaded" once that build
// tree was gone, or as a copy on the work Mac.
test("the installed app starts with its build tree moved aside", () => {
  const root = mkdtempSync(join(tmpdir(), "install-app-"));
  try {
    const build = join(root, "Build", "release");
    const lib = join(build, "lib");
    const vcpkg = join(build, "vcpkg_installed", "arm64-osx-dynamic", "lib");
    const app = join(build, "bin", "Ladybird.app");
    for (const dir of [lib, vcpkg, join(app, "Contents", "MacOS")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "dep.c"), "int dep(void) { return 7; }\n");
    writeFileSync(join(root, "web.c"), "int dep(void); int web(void) { return dep() + 1; }\n");
    writeFileSync(join(root, "main.c"), '#include <stdio.h>\nint web(void); int main(void) { printf("%d\\n", web()); return 0; }\n');
    expect(run(["clang", "-dynamiclib", "dep.c", "-install_name", "@rpath/libdep.0.dylib", "-o", join(vcpkg, "libdep.0.dylib")], root).code).toBe(0);
    run(["ln", "-s", "libdep.0.dylib", join(vcpkg, "libdep.dylib")]);
    expect(run(["clang", "-dynamiclib", "web.c", "-install_name", "@rpath/liblagom-web.0.dylib", "-L", vcpkg, "-ldep", "-Wl,-rpath," + vcpkg, "-o", join(lib, "liblagom-web.0.dylib")], root).code).toBe(0);
    for (const name of ["Ladybird", "WebDriver"]) {
      expect(run(["clang", "main.c", "-L", lib, "-L", vcpkg, join(lib, "liblagom-web.0.dylib"), "-Wl,-rpath," + vcpkg, "-Wl,-rpath," + lib, "-o", join(app, "Contents", "MacOS", name)], root).code).toBe(0);
    }
    run(["/usr/libexec/PlistBuddy", "-c", "Add :CFBundleIdentifier string org.example.Fixture", "-c", "Add :CFBundleName string Fixture", "-c", "Add :CFBundleExecutable string Ladybird", join(app, "Contents", "Info.plist")]);
    const dest = join(root, "installed");
    mkdirSync(dest);
    const install = run(["/bin/zsh", join(import.meta.dir, "install-app.sh"), "--test", dest, app]);
    expect({ code: install.code, err: install.code === 0 ? "" : install.err }).toEqual({ code: 0, err: "" });
    renameSync(join(root, "Build"), join(root, "Build-aside"));
    const installed = join(dest, "Ladybird Harness Test.app", "Contents", "MacOS");
    expect([run([join(installed, "Ladybird")]), run([join(installed, "WebDriver")])]).toEqual([{ code: 0, out: "8\n", err: "" }, { code: 0, out: "8\n", err: "" }]);
    expect(run(["codesign", "--verify", "--deep", "--strict", join(dest, "Ladybird Harness Test.app")]).code).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
