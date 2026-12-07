/**
 * Detached update helper. Runs after the old server exited:
 *
 *   1. applies the staged release (source: in-place swap; git: checkout + build),
 *   2. lets the new server start (itself, or the supervisor: tray app,
 *      fyrdrop.sh, systemd ...),
 *   3. waits for /health to report the new version,
 *   4. rolls everything back and restarts the old version when it does not.
 *
 * While it works, data/update/applying.lock exists so supervisors do not start
 * a server on half-swapped files. Every temporary directory it creates is
 * removed at the end; the most recent rollback copy is kept for one cycle.
 */
import fs from "node:fs";
import path from "node:path";

const app = path.resolve(process.argv[2] || process.env.FYRDROP_APP_DIR || process.cwd());
const data = process.env.DATA_DIR ? path.resolve(app, process.env.DATA_DIR) : path.join(app, "data");
const updateDir = path.join(data, "update");
const pendingPath = path.join(updateDir, "pending.json");
const lockPath = path.join(updateDir, "applying.lock");
const logPath = path.join(updateDir, "apply.log");
const runtimePath = path.join(data, "runtime.json");
const HEALTH_TIMEOUT_MS = Number(process.env.UPDATE_HEALTH_TIMEOUT_MS ?? 120_000);

const log = (msg: string) => {
  try {
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* nothing to log to */
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readJson<T = any>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeHistory(from: string, to: string) {
  const rows: any[] = readJson<any[]>(path.join(updateDir, "history.json")) ?? [];
  rows.unshift({ from, to, at: Date.now() });
  fs.writeFileSync(path.join(updateDir, "history.json"), JSON.stringify(rows.slice(0, 20), null, 2));
}

const TAG_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const bun = process.execPath;

function run(cmd: string[], cwd: string) {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: 600_000 });
  const out = `${r.stdout?.toString() ?? ""}${r.stderr?.toString() ?? ""}`.slice(-2000);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${out}`);
  return out;
}

/** Rename, falling back to copy + delete across file systems; retried for Windows locks. */
async function move(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err: any) {
      if (err?.code === "EXDEV") {
        fs.cpSync(from, to, { recursive: true });
        fs.rmSync(from, { recursive: true, force: true });
        return;
      }
      // Antivirus scanners and indexers hold files for a moment on Windows.
      if ((err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") && attempt < 8) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

/* --------------------------------- Source --------------------------------- */

/** Top-level entries that belong to this installation, not to a release. */
function keepSet() {
  const keep = new Set([".env", "runtime", "logs", ".git", "FYRDrop.exe", "FYRDrop.exe.config", "launcher.ini", ".fyrdrop.pid"]);
  const rel = path.relative(app, data);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) keep.add(rel.split(/[\\/]/)[0]!);
  return keep;
}

interface SwapRecord {
  rollbackDir: string;
  moved: string[];
  placed: string[];
}

/**
 * Swap the staged release into the app folder entry by entry. The folder
 * itself never moves, so a tray app or runtime that lives inside it is fine.
 * Replaced entries go to data/update/rollback-<time>.
 */
async function swapIn(staging: string): Promise<SwapRecord> {
  const rec: SwapRecord = { rollbackDir: path.join(updateDir, `rollback-${Date.now()}`), moved: [], placed: [] };
  fs.mkdirSync(rec.rollbackDir, { recursive: true });
  const keep = keepSet();
  try {
    for (const name of fs.readdirSync(staging)) {
      if (keep.has(name)) continue;
      const target = path.join(app, name);
      if (fs.existsSync(target)) {
        await move(target, path.join(rec.rollbackDir, name));
        rec.moved.push(name);
      }
      await move(path.join(staging, name), target);
      rec.placed.push(name);
    }
    fs.writeFileSync(path.join(rec.rollbackDir, ".swap.json"), JSON.stringify(rec, null, 2));
    log(`swapped in ${rec.placed.length} entries; previous files in ${rec.rollbackDir}`);
    return rec;
  } catch (err) {
    await swapOut(rec);
    throw err;
  }
}

/** Undo swapIn: remove what was placed, put back what was moved away. */
async function swapOut(rec: SwapRecord) {
  for (const name of [...rec.placed].reverse()) {
    try {
      fs.rmSync(path.join(app, name), { recursive: true, force: true });
    } catch (e) {
      log(`rollback: could not remove ${name}: ${String(e)}`);
    }
  }
  for (const name of [...rec.moved].reverse()) {
    try {
      await move(path.join(rec.rollbackDir, name), path.join(app, name));
    } catch (e) {
      log(`rollback: could not restore ${name}: ${String(e)}`);
    }
  }
  log("previous files restored");
}

/* ----------------------------------- Git ---------------------------------- */

function gitBack(pending: any): string | undefined {
  return typeof pending.fromRef === "string" && pending.fromRef && pending.fromRef !== "HEAD" ? pending.fromRef : pending.fromCommit;
}

function applyGit(pending: any) {
  if (!TAG_RE.test(pending.tag)) throw new Error(`refusing unexpected tag ${String(pending.tag).slice(0, 60)}`);
  try {
    run(["git", "checkout", "--detach", `refs/tags/${pending.tag}`], app);
    run([bun, "install", "--frozen-lockfile"], app);
    run([bun, "run", "build"], app);
    log(`checked out ${pending.tag} and rebuilt`);
  } catch (err) {
    revertGit(pending);
    throw err;
  }
}

function revertGit(pending: any) {
  const back = gitBack(pending);
  if (!back) return;
  try {
    run(["git", "checkout", back], app);
    run([bun, "install", "--frozen-lockfile"], app);
    run([bun, "run", "build"], app);
    log(`returned to ${back}`);
  } catch (e) {
    log(`could not return to ${back}: ${String(e)}`);
  }
}

/* --------------------------------- Running -------------------------------- */

function managedElsewhere(): boolean {
  const cfg = readJson<any>(path.join(data, "config.json"));
  return !!process.env.INVOCATION_ID || !!process.env.FYRDROP_MANAGED || !!process.env.FYRDROP_SUPERVISED || !!process.env.DYNO || cfg?.managedByProcessManager === true;
}

function startServer(): number | null {
  try {
    const out = fs.openSync(path.join(updateDir, "server.log"), "a");
    const child = Bun.spawn([bun, "src/server/index.ts"], {
      cwd: app,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, FYRDROP_APP_DIR: app },
    });
    child.unref();
    log(`started server pid ${child.pid}`);
    return child.pid;
  } catch (err) {
    log(`could not start the server: ${String(err)}`);
    return null;
  }
}

/** Wait for a server that reports `version` on /health. */
async function healthy(healthUrl: string | undefined, version: string, oldPid: number | undefined): Promise<boolean> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(2000);
    const rt = readJson<any>(runtimePath);
    const url = rt?.pid && rt.pid !== oldPid && rt.healthUrl ? rt.healthUrl : healthUrl;
    if (!url) continue;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000), tls: { rejectUnauthorized: false } } as RequestInit);
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { version?: string } | null;
        if (!body?.version || body.version.replace(/^v/, "") === version.replace(/^v/, "")) return true;
      }
    } catch {
      /* not up yet */
    }
  }
  return false;
}

function stopPid(pid: number | undefined | null) {
  if (!pid || pid === process.pid) return;
  try {
    process.kill(pid);
    log(`stopped pid ${pid}`);
  } catch {
    /* already gone */
  }
}

function writeFailed(error: string) {
  try {
    fs.writeFileSync(path.join(updateDir, "failed.json"), JSON.stringify({ at: Date.now(), error: error.slice(0, 600) }, null, 2));
  } catch {
    /* data folder unreachable */
  }
}

async function main() {
  fs.mkdirSync(updateDir, { recursive: true });
  const lock = readJson<any>(lockPath) ?? {};
  fs.writeFileSync(lockPath, JSON.stringify({ ...lock, helper: process.pid, at: Date.now() }));
  // Let the old server finish exiting (and release its files).
  await sleep(1500);
  const pending = readJson<any>(pendingPath) ?? {};
  const oldRuntime = readJson<any>(runtimePath);
  const healthUrl: string | undefined = lock.healthUrl ?? oldRuntime?.healthUrl;
  const oldPid: number | undefined = lock.pid ?? oldRuntime?.pid;
  const supervised = managedElsewhere();
  let swap: SwapRecord | null = null;
  let applied = false;

  try {
    if (pending.mode === "source" && pending.staging && fs.existsSync(pending.staging)) {
      swap = await swapIn(pending.staging);
      applied = true;
    } else if (pending.mode === "git" && typeof pending.tag === "string") {
      applyGit(pending);
      applied = true;
    } else {
      log("no pending update - plain restart");
    }
  } catch (err) {
    log(`update failed, previous version kept: ${String(err)}`);
    writeFailed(`Update failed, previous version kept: ${String(err)}`);
    fs.rmSync(pendingPath, { force: true });
  }

  // Hand over: the supervisor (or we) start the server now.
  fs.rmSync(lockPath, { force: true });
  let pid = supervised ? null : startServer();
  if (supervised) log("restart left to the supervisor");

  if (applied && pending.to) {
    const ok = await healthy(healthUrl, String(pending.to), oldPid);
    if (ok) {
      log(`version ${pending.to} is up`);
      // The new server records the update itself when it boots (finalizeOnBoot); only fill in if it did not.
      if (fs.existsSync(pendingPath)) writeHistory(String(pending.from ?? ""), String(pending.to));
      fs.rmSync(pendingPath, { force: true });
      fs.rmSync(path.join(updateDir, "failed.json"), { force: true });
    } else {
      log(`version ${pending.to} did not answer /health within ${HEALTH_TIMEOUT_MS / 1000}s - rolling back`);
      fs.writeFileSync(lockPath, JSON.stringify({ helper: process.pid, at: Date.now(), rollback: true }));
      const rt = readJson<any>(runtimePath);
      stopPid(rt?.pid && rt.pid !== oldPid ? rt.pid : pid);
      await sleep(2000);
      if (swap) await swapOut(swap);
      else if (pending.mode === "git") revertGit(pending);
      fs.rmSync(pendingPath, { force: true });
      writeFailed(`Version ${pending.to} did not start, so ${pending.from || "the previous version"} was restored. Details: data/update/apply.log and data/update/server.log.`);
      fs.rmSync(lockPath, { force: true });
      if (!supervised) pid = startServer();
      swap = null;
    }
  }

  // Cleanup: staging, archives, older rollback copies (the newest is kept).
  await sleep(2500);
  const cleanup = () => {
    try {
      const stagingDir = path.join(updateDir, "staging");
      if (fs.existsSync(stagingDir)) for (const name of fs.readdirSync(stagingDir)) fs.rmSync(path.join(stagingDir, name), { recursive: true, force: true });
    } catch {
      /* retry below */
    }
    try {
      const rollbacks = fs
        .readdirSync(updateDir)
        .filter((f) => f.startsWith("rollback-"))
        .sort()
        .reverse();
      for (const old of rollbacks.slice(swap ? 1 : 0)) fs.rmSync(path.join(updateDir, old), { recursive: true, force: true });
      for (const f of fs.readdirSync(updateDir)) if (f.endsWith(".tar.gz") || f.endsWith(".zip") || f.endsWith(".sums")) fs.rmSync(path.join(updateDir, f), { force: true });
    } catch {
      /* nothing */
    }
    // Leftovers of the old whole-folder swap (before in-place updates).
    try {
      const base = path.basename(app);
      for (const name of fs.readdirSync(path.dirname(app))) {
        if (name.startsWith(`${base}.old-`) || name.startsWith(".fyrdrop-next-")) fs.rmSync(path.join(path.dirname(app), name), { recursive: true, force: true });
      }
    } catch {
      /* not ours to list */
    }
  };
  cleanup();
  await sleep(3000);
  cleanup();
  log("cleanup finished");
}

void main().catch((err) => {
  log(`helper crashed: ${String(err)}`);
  fs.rmSync(lockPath, { force: true });
});
