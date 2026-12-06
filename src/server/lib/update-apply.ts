/**
 * Detached update helper: runs after the old server exits, swaps the staged
 * release into place, starts the new server, then deletes every temporary
 * directory and archive it created.
 */
import fs from "node:fs";
import path from "node:path";

const app = process.argv[2] || process.env.FYRDROP_APP_DIR || process.cwd();
const data = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(app, "data");
const updateDir = path.join(data, "update");
const pendingPath = path.join(updateDir, "pending.json");
const logPath = path.join(updateDir, "apply.log");

const log = (msg: string) => {
  try {
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* nothing to log to */
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeHistory(from: string, to: string) {
  let rows: any[] = [];
  try {
    rows = JSON.parse(fs.readFileSync(path.join(updateDir, "history.json"), "utf8"));
  } catch {
    rows = [];
  }
  rows.unshift({ from, to, at: Date.now() });
  fs.writeFileSync(path.join(updateDir, "history.json"), JSON.stringify(rows.slice(0, 20), null, 2));
}

const TAG_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function run(cmd: string[], cwd: string) {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: 600_000 });
  const out = `${r.stdout?.toString() ?? ""}${r.stderr?.toString() ?? ""}`.slice(-2000);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${out}`);
  return out;
}

/** Rename, falling back to copy + delete across file systems. */
function move(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err: any) {
    if (err?.code !== "EXDEV") throw err;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Swap a staged source tree into place. The data folder (and a local .env) are
 * carried over when they live inside the app folder, so the update never takes
 * the instance's data with the old tree. Every step is undone on failure.
 */
function applySource(pending: any) {
  const parent = path.dirname(app);
  // Nothing may hold a directory that is about to move (Windows refuses otherwise).
  process.chdir(parent);
  const stamp = Date.now();
  const staged = path.join(parent, `.fyrdrop-next-${stamp}`);
  const old = `${app}.old-${stamp}`;
  const relData = path.relative(app, data);
  const dataInside = !!relData && !relData.startsWith("..") && !path.isAbsolute(relData);
  const undo: (() => void)[] = [];
  try {
    move(pending.staging, staged);
    undo.push(() => move(staged, pending.staging));
    fs.renameSync(app, old);
    undo.push(() => fs.renameSync(old, app));
    fs.renameSync(staged, app);
    undo.push(() => fs.renameSync(app, staged));
    if (dataInside) {
      fs.rmSync(path.join(app, relData), { recursive: true, force: true });
      move(path.join(old, relData), path.join(app, relData));
      undo.push(() => move(path.join(app, relData), path.join(old, relData)));
    }
    for (const keep of [".env"]) {
      if (fs.existsSync(path.join(old, keep)) && !fs.existsSync(path.join(app, keep))) fs.copyFileSync(path.join(old, keep), path.join(app, keep));
    }
    pending.oldDir = old;
    log(`swapped in the new release; previous tree at ${old}`);
  } catch (err) {
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (e) {
        log(`rollback step failed: ${String(e)}`);
      }
    }
    throw err;
  } finally {
    try {
      process.chdir(app);
    } catch {
      /* app folder missing: logged by the caller */
    }
  }
}

/** Check out the release tag, install and build; return to the previous checkout on failure. */
function applyGit(pending: any) {
  if (!TAG_RE.test(pending.tag)) throw new Error(`refusing unexpected tag ${String(pending.tag).slice(0, 60)}`);
  const back = typeof pending.fromRef === "string" && pending.fromRef && pending.fromRef !== "HEAD" ? pending.fromRef : pending.fromCommit;
  try {
    run(["git", "checkout", "--detach", `refs/tags/${pending.tag}`], app);
    run(["bun", "install", "--frozen-lockfile"], app);
    run(["bun", "run", "build"], app);
    log(`checked out ${pending.tag} and rebuilt`);
  } catch (err) {
    if (back) {
      try {
        run(["git", "checkout", back], app);
        run(["bun", "install", "--frozen-lockfile"], app);
        run(["bun", "run", "build"], app);
        log(`returned to ${back}`);
      } catch (e) {
        log(`could not return to ${back}: ${String(e)}`);
      }
    }
    throw err;
  }
}

async function main() {
  await sleep(1500);
  let pending: any = null;
  try {
    pending = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
  } catch {
    log("no pending update - plain restart");
    pending = {};
  }

  let failed = false;
  const fail = (what: string, err: unknown) => {
    failed = true;
    log(`${what}: ${String(err)}`);
    try {
      fs.writeFileSync(path.join(updateDir, "failed.json"), JSON.stringify({ at: Date.now(), error: `${what}: ${String(err).slice(0, 400)}` }, null, 2));
    } catch {
      /* data folder unreachable */
    }
  };

  if (pending.mode === "source" && pending.staging) {
    try {
      applySource(pending);
    } catch (err) {
      fail("update failed, previous version kept", err);
    }
  } else if (pending.mode === "git" && typeof pending.tag === "string") {
    try {
      applyGit(pending);
    } catch (err) {
      fail("update failed, previous version kept", err);
    }
  }
  // Process managers restart the service themselves; only spawn when nothing
  // else will (plain terminal, nohup, bun run start).
  let savedManaged = false;
  try {
    savedManaged = JSON.parse(fs.readFileSync(path.join(data, "config.json"), "utf8"))?.managedByProcessManager === true;
  } catch {
    /* no config file */
  }
  const managed = !!process.env.INVOCATION_ID || !!process.env.FYRDROP_MANAGED || !!process.env.DYNO || savedManaged;
  if (!managed) {
    try {
      const out = fs.openSync(path.join(updateDir, "server.log"), "a");
      const child = Bun.spawn([process.execPath, "src/server/index.ts"], {
        cwd: app,
        detached: true,
        stdio: ["ignore", out, out],
        env: { ...process.env, FYRDROP_APP_DIR: app },
      });
      child.unref();
      log(`started new server pid ${child.pid}`);
    } catch (err) {
      log(`could not start the new server: ${String(err)}`);
      fs.writeFileSync(path.join(updateDir, "failed.json"), JSON.stringify({ at: Date.now(), error: String(err) }, null, 2));
      return;
    }
  } else {
    log("restart left to the process manager");
  }

  if (pending.to && !failed) {
    writeHistory(String(pending.from ?? ""), String(pending.to ?? ""));
    fs.rmSync(pendingPath, { force: true });
  }
  if (failed) {
    // Keep the staged release out of the way of the next attempt, and let the UI show why.
    fs.rmSync(pendingPath, { force: true });
  } else {
    try {
      fs.rmSync(path.join(updateDir, "failed.json"), { force: true });
    } catch {
      /* none */
    }
  }

  // Delete staged leftovers, archives and the previous tree. A locked file on
  // Windows is retried once after the new server has had time to start.
  await sleep(2500);
  const cleanup = () => {
    // The tree just replaced stays as a rollback copy (it may hold local files the
    // release does not); only older copies are removed.
    try {
      const base = path.basename(app);
      for (const name of fs.readdirSync(path.dirname(app))) {
        const p = path.join(path.dirname(app), name);
        if (name.startsWith(`${base}.old-`) && path.resolve(p) !== path.resolve(String(pending.oldDir ?? ""))) fs.rmSync(p, { recursive: true, force: true });
        if (name.startsWith(".fyrdrop-next-")) fs.rmSync(p, { recursive: true, force: true });
      }
    } catch {
      /* retry below */
    }
    try {
      const stagingDir = path.join(updateDir, "staging");
      if (fs.existsSync(stagingDir)) for (const name of fs.readdirSync(stagingDir)) fs.rmSync(path.join(stagingDir, name), { recursive: true, force: true });
    } catch {
      /* retry below */
    }
    try {
      for (const f of fs.readdirSync(updateDir)) if (f.endsWith(".tar.gz") || f.endsWith(".zip")) fs.rmSync(path.join(updateDir, f), { force: true });
    } catch {
      /* nothing */
    }
  };
  cleanup();
  await sleep(3000);
  cleanup();
  log("cleanup finished");
}

void main();
