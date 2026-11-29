import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (cmd: string[], cwd?: string) => {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

// 11-29: the installed app's binaries reached the build's libraries through
// absolute rpaths, and Qt its platform plugin through the vcpkg folder; the
// app failed "Library not loaded" once that build tree was gone, or as a
// copy on the work Mac, and without the plugin Qt aborted at start.
test("the installed app and its Qt plugin start with the build tree moved aside", () => {
  const root = mkdtempSync(join(tmpdir(), "install-app-"));
  try {
    const build = join(root, "Build", "release");
    const lib = join(build, "lib");
    const vcpkg = join(build, "vcpkg_installed", "arm64-osx-dynamic", "lib");
    const platforms = join(vcpkg, "..", "Qt6", "plugins", "platforms");
    const app = join(build, "bin", "Ladybird.app");
    for (const dir of [lib, vcpkg, platforms, join(app, "Contents", "MacOS")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "dep.c"), "int dep(void) { return 7; }\n");
    writeFileSync(join(root, "web.c"), "int dep(void); int web(void) { return dep() + 1; }\n");
    writeFileSync(join(root, "plug.c"), "int web(void); int plug(void) { return web() + 1; }\n");
    // With a plugin's path, the binary loads it as Qt loads its platform plugin.
    writeFileSync(join(root, "main.c"), '#include <dlfcn.h>\n#include <stdio.h>\nint web(void); int main(int argc, char **argv) { if (argc < 2) { printf("%d\\n", web()); return 0; } void *p = dlopen(argv[1], RTLD_NOW); if (!p) { printf("%s\\n", dlerror()); return 1; } int (*plug)(void) = (int (*)(void))dlsym(p, "plug"); printf("%d\\n", plug()); return 0; }\n');
    expect(run(["clang", "-dynamiclib", "dep.c", "-install_name", "@rpath/libdep.0.dylib", "-o", join(vcpkg, "libdep.0.dylib")], root).code).toBe(0);
    run(["ln", "-s", "libdep.0.dylib", join(vcpkg, "libdep.dylib")]);
    expect(run(["clang", "-dynamiclib", "web.c", "-install_name", "@rpath/liblagom-web.0.dylib", "-L", vcpkg, "-ldep", "-Wl,-rpath," + vcpkg, "-o", join(lib, "liblagom-web.0.dylib")], root).code).toBe(0);
    expect(run(["clang", "-dynamiclib", "plug.c", join(lib, "liblagom-web.0.dylib"), "-Wl,-rpath,@loader_path/../../../lib", "-Wl,-rpath," + lib, "-o", join(platforms, "libqfake.dylib")], root).code).toBe(0);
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
    const contents = join(dest, "Ladybird Harness Test.app", "Contents");
    expect([run([join(installed, "Ladybird")]), run([join(installed, "WebDriver")]), run([join(installed, "Ladybird"), join(contents, "PlugIns", "platforms", "libqfake.dylib")])]).toEqual([
      { code: 0, out: "8\n", err: "" }, { code: 0, out: "8\n", err: "" }, { code: 0, out: "9\n", err: "" },
    ]);
    expect(readFileSync(join(contents, "Resources", "qt.conf"), "utf8")).toBe("[Paths]\nPlugins = PlugIns\n");
    expect(run(["codesign", "--verify", "--deep", "--strict", join(dest, "Ladybird Harness Test.app")]).code).toBe(0);
    // Another Mac installs from a zip of the installed app, with no build.
    const again = join(root, "again");
    mkdirSync(again);
    const reinstall = run(["/bin/zsh", join(import.meta.dir, "install-app.sh"), "--test", again, join(dest, "Ladybird Harness Test.app")]);
    expect({ code: reinstall.code, err: reinstall.code === 0 ? "" : reinstall.err }).toEqual({ code: 0, err: "" });
    expect(run([join(again, "Ladybird Harness Test.app", "Contents", "MacOS", "Ladybird")])).toEqual({ code: 0, out: "8\n", err: "" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
