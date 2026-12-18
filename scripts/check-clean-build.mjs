import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./clean-build.mjs", import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "prism clean "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8" });
  const write = (path, value = "sample") => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), value);
  };
  run("git", "init", "--quiet");
  write("package.json", '{"name":"prism"}');
  write("src-tauri/Cargo.toml");
  write(".gitignore", "src-tauri/target/\nrelease/\npython/build/\n");
  return {
    cwd, write, run, has: path => existsSync(join(cwd, path)),
    clean: (...args) => run(process.execPath, script, ...args),
  };
}

test("preview, scoped cleanup and repeat run preserve packages, reports and linked trees", t => {
  const { cwd, write, has, clean } = fixture(t);
  const cache = "src-tauri/target/debug/deps/example";
  const app = "release/verify-example/Prism.app/Contents/MacOS/";
  for (const file of [cache, app + "prism", app + "prism-sidecar", "release/archive.dmg",
    "release/verify-example/report.html", "outside/keep"]) write(file);
  symlinkSync(join(cwd, "outside"), join(cwd, "src-tauri/target/debug/build"), "junction");
  assert.match(clean(), /Preview only/);
  assert.ok(has(cache));
  clean("--apply");
  assert.ok(!has(cache) && !has(app));
  assert.ok(has("outside/keep") && has("release/archive.dmg") && has("release/verify-example/report.html"));
  assert.match(clean("--apply"), /Removed 0 paths/);
});

test("stop before deleting anything if a candidate has tracked files or a database", t => {
  const { write, run, has, clean } = fixture(t);
  const cache = "src-tauri/target/debug/build/output";
  const db = "src-tauri/target/release/deps/data.db";
  write(cache);
  write(db);
  assert.throws(() => clean("--apply"), /Protected file/);
  assert.ok(has(cache) && has(db));
  run("git", "add", "-f", cache);
  assert.throws(() => clean("--apply"), /tracked or non-ignored/);
  assert.ok(has(cache) && has(db));
});

test("only known public runtime PEM files are allowed in an extracted Mac app", t => {
  const { write, has, clean } = fixture(t);
  const app = "release/verify-local/Prism.app/Contents/";
  const runtime = app + "Resources/prism-runtime/";
  write(app + "MacOS/prism");
  write(app + "MacOS/prism-sidecar");
  const ca = runtime + "certifi/cacert.pem";
  write(ca, "unexpected data");
  assert.throws(() => clean("--apply"), /Protected file/);
  assert.ok(has(ca));
  write(ca, "# CA\n-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----\n");
  write(runtime + "litellm/proxy/auth/public_key.pem", "-----BEGIN PUBLIC KEY-----\nYQ==\n-----END PUBLIC KEY-----\n");
  clean("--apply");
  assert.ok(!has(app));
});
