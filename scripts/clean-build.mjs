// Run from a Prism checkout. Never follow symlinks or delete a whole release directory.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--apply")) {
  throw new Error("Usage: npm run clean:build [-- --apply]");
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
if (realpathSync(git("rev-parse", "--show-toplevel").trim()) !== realpathSync(".") ||
    JSON.parse(readFileSync("package.json", "utf8")).name !== "prism" ||
    !existsSync("src-tauri/Cargo.toml")) throw new Error("Run from the Prism root");

const targets = ["python/build/prism-sidecar", "python/dist/prism-sidecar", "python/dist/prism-sidecar.exe"];
for (const mode of ["debug", "release"]) {
  for (const name of [".fingerprint", "deps", "build", "incremental", "examples",
    "libprism_lib.a", "libprism_lib.dylib", "libprism_lib.rlib", "prism", "prism.exe", "prism-sidecar", "prism-sidecar.exe"]) {
    targets.push("src-tauri/target/" + mode + "/" + name);
  }
}
function local(path) {
  return existsSync(path) && !lstatSync(path).isSymbolicLink() && realpathSync(path) === resolve(path);
}
function dirs(parent) {
  if (!local(parent)) return [];
  return readdirSync(parent, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => parent + "/" + e.name);
}
function verification(dir) {
  const app = dir + "/Prism.app";
  if (local(app + "/Contents/MacOS/prism") && local(app + "/Contents/MacOS/prism-sidecar")) targets.push(app);
}
for (const dir of dirs("release")) if (dir.startsWith("release/verify-")) verification(dir);
for (const run of dirs("release/audit")) {
  for (const name of ["installed", "outer-install", "checked", "sign-check", "rejected-runtime"]) {
    verification(run + "/" + name);
  }
}
// The macOS directory build exposes these two public files formerly inside
// the one-file archive. Never permit arbitrary PEMs or a different block type.
function publicRuntimeFile(path) {
  const prefix = "/Prism.app/Contents/Resources/prism-runtime/";
  const kind = path.endsWith(prefix + "certifi/cacert.pem") ? "CERTIFICATE"
    : path.endsWith(prefix + "litellm/proxy/auth/public_key.pem") ? "PUBLIC KEY" : null;
  if (!kind || !path.startsWith("release/")) return false;
  const text = readFileSync(path, "utf8").replace(/^#.*$/gm, "").trim();
  const block = new RegExp(`-----BEGIN ${kind}-----[A-Za-z0-9+/=\\s]+-----END ${kind}-----`, "g");
  return text.length > 0 && text.replace(block, "").trim() === "";
}

function size(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return 0;
  if (stat.isDirectory()) return readdirSync(path).reduce((n, entry) => n + size(path + "/" + entry), 0);
  if (/\.(db(-wal|-shm)?|sqlite3?|dmg|key|pem)$/i.test(path) && !publicRuntimeFile(path)) {
    throw new Error("Protected file in " + path);
  }
  return stat.size;
}
const plan = targets.filter(local);
if (plan.length) {
  const ignored = new Set(execFileSync("git", ["check-ignore", "-z", "--stdin"], {
    input: plan.join("\0") + "\0", encoding: "utf8",
  }).split("\0"));
  if (plan.some(path => !ignored.has(path)) || git("ls-files", "-z", "--", ...plan)) {
    throw new Error("Refusing to clean tracked or non-ignored paths");
  }
}
let total = 0;
for (const path of plan) {
  const bytes = size(path);
  total += bytes;
  console.log((bytes / 2 ** 20).toFixed(1) + " MiB", path);
}
if (args[0] === "--apply") {
  for (const path of plan) {
    if (!local(path)) throw new Error("Path changed: " + path);
    rmSync(path, { recursive: true });
  }
}
console.log(args.length ? "Removed" : "Preview only. Use --apply to remove", plan.length,
  "paths,", (total / 2 ** 30).toFixed(2), "GiB logical size before deduplication.");
