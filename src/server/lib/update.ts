import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dirs } from "../db";
import { inContainer } from "./device";
import { effectiveUpdateRepo } from "./config";

/**
 * In-app updates.
 *
 * The instance asks the public GitHub repository for the newest release, stages
 * it (git checkout for a git install, downloaded source tree for a plain or
 * portable folder), builds it, then asks for a restart. A small detached helper
 * (update-apply.ts) does the rest after the old process exits:
 *
 *   1. swaps the new files in place, entry by entry, keeping the replaced ones
 *      in data/update/rollback-<time> (data, runtime, .env and the launcher
 *      are never touched, and the folder itself never moves - Windows cannot
 *      rename a folder that holds the running tray app or runtime);
 *   2. waits for the new server to answer /health with the new version;
 *   3. puts the previous files back and restarts the old version when it
 *      does not come up in time.
 *
 * Downloads are checked against the release's SHA256SUMS when it ships one.
 * While the helper works, data/update/applying.lock exists; the tray app and
 * fyrdrop.sh wait for it to disappear before starting the server again.
 *
 * Docker is intentionally read-only here: the right way to update a container
 * is to pull the new image, so the UI shows the version and the pull command
 * instead of rewriting the image from inside.
 */

export const REPO = effectiveUpdateRepo();
const UPDATE_DIR = () => path.join(dirs.data, "update");
const STAGING_DIR = () => path.join(UPDATE_DIR(), "staging");
const PENDING = () => path.join(UPDATE_DIR(), "pending.json");
const HISTORY = () => path.join(UPDATE_DIR(), "history.json");
export const LOCK_FILE = () => path.join(UPDATE_DIR(), "applying.lock");
const LATEST_FILE = () => path.join(UPDATE_DIR(), "latest.json");
export const RUNTIME_FILE = () => path.join(dirs.data, "runtime.json");

export type UpdateMode = "docker" | "git" | "source";

/** Release tags we accept: v1.2.3, 1.2.3, 1.2.3-rc.1 (no path separators, no leading dash). */
export const TAG_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

export interface PendingUpdate {
  from: string;
  to: string;
  mode: Exclude<UpdateMode, "docker">;
  tag: string;
  staging?: string;
  fromCommit?: string;
  fromRef?: string;
  /** Whether the download matched the release's SHA256SUMS ("unsigned" when it ships none). */
  verified?: "sha256" | "unsigned";
  createdAt: number;
}

export interface ReleaseInfo {
  tag: string;
  version: string;
  notes: string;
  url: string;
  publishedAt: string;
  /** Release assets (name -> download URL); empty for a bare tag. */
  assets?: { name: string; url: string }[];
}

let currentCache: string | null = null;
export function currentVersion(): string {
  if (currentCache) return currentCache;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    currentCache = String(pkg.version ?? "0.0.0");
  } catch {
    currentCache = "0.0.0";
  }
  return currentCache;
}

export function updateMode(): UpdateMode {
  if (inContainer()) return "docker";
  if (fs.existsSync(path.join(process.cwd(), ".git"))) return "git";
  return "source";
}

export function readPending(): PendingUpdate | null {
  try {
    return JSON.parse(fs.readFileSync(PENDING(), "utf8")) as PendingUpdate;
  } catch {
    return null;
  }
}

export function writePending(p: PendingUpdate) {
  fs.mkdirSync(UPDATE_DIR(), { recursive: true });
  fs.writeFileSync(PENDING(), JSON.stringify(p, null, 2));
}

export function clearPending() {
  fs.rmSync(PENDING(), { force: true });
}

export function history(): { from: string; to: string; at: number }[] {
  try {
    const rows = JSON.parse(fs.readFileSync(HISTORY(), "utf8"));
    return Array.isArray(rows) ? rows.slice(0, 20) : [];
  } catch {
    return [];
  }
}

function pushHistory(from: string, to: string) {
  const rows = [{ from, to, at: Date.now() }, ...history()].slice(0, 20);
  fs.mkdirSync(UPDATE_DIR(), { recursive: true });
  fs.writeFileSync(HISTORY(), JSON.stringify(rows, null, 2));
}

export function markApplied(p: PendingUpdate) {
  pushHistory(p.from, p.to);
  clearPending();
  cleanup();
}

/* ------------------------------ GitHub lookup ----------------------------- */

let latestCache: { at: number; value: ReleaseInfo | null; error?: string } | null = null;

export function normalizeVersion(v: string) {
  return v.replace(/^v/i, "").trim();
}

export function isNewer(current: string, candidate: string): boolean {
  const a = normalizeVersion(current).split(".").map(Number);
  const b = normalizeVersion(candidate).split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number.isFinite(a[i]) ? a[i]! : 0;
    const y = Number.isFinite(b[i]) ? b[i]! : 0;
    if (y > x) return true;
    if (y < x) return false;
  }
  return false;
}

export async function latestRelease(force = false): Promise<{ release: ReleaseInfo | null; error?: string }> {
  if (!force && latestCache && Date.now() - latestCache.at < 10 * 60_000) return { release: latestCache.value, error: latestCache.error };
  let release: ReleaseInfo | null = null;
  let error: string | undefined;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "FYRDrop-updater" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const list = (await res.json()) as any[];
      const pick = list.find((r) => r && !r.draft && !r.prerelease && typeof r.tag_name === "string");
      if (pick) {
        release = {
          tag: pick.tag_name,
          version: normalizeVersion(pick.tag_name),
          notes: String(pick.body ?? "").slice(0, 5000),
          url: String(pick.html_url ?? `https://github.com/${REPO}/releases`),
          publishedAt: String(pick.published_at ?? ""),
          assets: Array.isArray(pick.assets)
            ? pick.assets
                .filter((a: any) => typeof a?.name === "string" && typeof a?.browser_download_url === "string")
                .map((a: any) => ({ name: String(a.name), url: String(a.browser_download_url) }))
            : [],
        };
      }
    } else if (res.status !== 404) {
      error = `GitHub returned ${res.status}`;
    }
    if (!release) {
      // No releases yet: fall back to the newest tag.
      const tagsRes = await fetch(`https://api.github.com/repos/${REPO}/tags?per_page=20`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "FYRDrop-updater" },
        signal: AbortSignal.timeout(10_000),
      });
      if (tagsRes.ok) {
        const tags = (await tagsRes.json()) as any[];
        const tag = tags.find((t) => typeof t?.name === "string" && /^v?\d+\.\d+\.\d+/.test(t.name));
        if (tag) {
          release = {
            tag: tag.name,
            version: normalizeVersion(tag.name),
            notes: "Tag " + tag.name,
            url: `https://github.com/${REPO}/releases/tag/${tag.name}`,
            publishedAt: "",
          };
        }
      }
    }
  } catch (err) {
    error = String(err).slice(0, 200);
  }
  latestCache = { at: Date.now(), value: release, error };
  try {
    fs.mkdirSync(UPDATE_DIR(), { recursive: true });
    fs.writeFileSync(
      LATEST_FILE(),
      JSON.stringify({ checkedAt: Date.now(), current: currentVersion(), latest: release?.version ?? null, tag: release?.tag ?? null, available: !!release && isNewer(currentVersion(), release.version), error: error ?? null }, null, 2),
    );
  } catch {
    /* read-only data dir */
  }
  return { release, error };
}

export function updateAvailable(release: ReleaseInfo | null | undefined) {
  return !!release && isNewer(currentVersion(), release.version);
}

/* ---------------------------- Download checks ----------------------------- */

const ASSET_HOSTS = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "codeload.github.com"]);

async function download(url: string, dest: string, timeoutMs = 180_000) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !ASSET_HOSTS.has(u.hostname)) throw new Error(`refusing to download from ${u.hostname}`);
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "FYRDrop-updater" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

function sha256File(file: string) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Expected hash for `name` from a SHA256SUMS file ("<hex>  <name>" lines). */
export function expectedHash(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2]!.trim() === name) return m[1]!.toLowerCase();
  }
  return null;
}

/* --------------------------------- Staging -------------------------------- */

function exec(cmd: string[], cwd: string, timeout = 300_000): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout });
    const out = `${r.stdout?.toString?.() ?? ""}${r.stderr?.toString?.() ?? ""}`;
    return { ok: r.exitCode === 0, out: out.slice(-4000) };
  } catch (err) {
    return { ok: false, out: String(err) };
  }
}

export function cleanup() {
  try {
    const dir = STAGING_DIR();
    if (fs.existsSync(dir)) {
      for (const entry of fs.readdirSync(dir)) {
        const p = path.join(dir, entry);
        // Anything older than an hour is abandoned staging work.
        try {
          if (Date.now() - fs.statSync(p).mtimeMs > 60 * 60_000) fs.rmSync(p, { recursive: true, force: true });
        } catch {
          /* gone */
        }
      }
    }
  } catch {
    /* update dir missing */
  }
}

/** Download and build a release into DATA_DIR/update/staging/<tag>. */
export async function stageRelease(tag: string): Promise<{ ok: boolean; error?: string; staging?: string }> {
  const mode = updateMode();
  if (mode === "docker") return { ok: false, error: "Docker installs update by pulling a new image." };
  // Strict: the tag ends up in a directory name and in git/tar arguments.
  if (!TAG_RE.test(tag)) return { ok: false, error: "Invalid release tag." };
  const version = normalizeVersion(tag);
  fs.mkdirSync(STAGING_DIR(), { recursive: true });
  const fromVersion = currentVersion();
  const staging = path.join(STAGING_DIR(), version);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const app = process.cwd();

  if (mode === "git") {
    fs.rmSync(staging, { recursive: true, force: true });
    // The checkout happens in the restart helper; make sure it can succeed first.
    const dirty = exec(["git", "status", "--porcelain", "--untracked-files=no"], app);
    if (!dirty.ok) return { ok: false, error: `git status failed: ${dirty.out.slice(0, 200)}` };
    if (dirty.out.trim()) return { ok: false, error: "This checkout has local changes. Commit or stash them, then try again." };
    const fetched = exec(["git", "fetch", "--force", "origin", `refs/tags/${tag}:refs/tags/${tag}`], app, 120_000);
    if (!fetched.ok) return { ok: false, error: `Could not fetch ${tag}: ${fetched.out.slice(0, 200)}` };
    const target = exec(["git", "rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], app);
    if (!target.ok) return { ok: false, error: `The tag ${tag} was not found.` };
    const commit = exec(["git", "rev-parse", "HEAD"], app);
    const ref = exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], app);
    writePending({
      from: fromVersion,
      to: version,
      mode: "git",
      tag,
      fromCommit: commit.ok ? commit.out.trim() : undefined,
      fromRef: ref.ok ? ref.out.trim() : undefined,
      createdAt: Date.now(),
    });
    return { ok: true };
  }

  const tar = path.join(UPDATE_DIR(), `${version}.tar.gz`);
  // Prefer the release's own source archive, verified against SHA256SUMS; a bare
  // tag (no release assets) falls back to GitHub's generated tarball over HTTPS.
  const { release } = await latestRelease();
  const assets = release?.tag === tag ? (release.assets ?? []) : await releaseAssets(tag);
  const srcName = `fyrdrop-${tag}-source.tar.gz`;
  const srcAsset = assets.find((a) => a.name === srcName);
  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS");
  let verified: "sha256" | "unsigned" = "unsigned";
  try {
    if (srcAsset) {
      await download(srcAsset.url, tar);
      if (sumsAsset) {
        const sumsFile = path.join(UPDATE_DIR(), `${version}.sums`);
        await download(sumsAsset.url, sumsFile, 30_000);
        const want = expectedHash(fs.readFileSync(sumsFile, "utf8"), srcName);
        fs.rmSync(sumsFile, { force: true });
        if (!want) throw new Error(`SHA256SUMS has no entry for ${srcName}`);
        const got = sha256File(tar);
        if (got !== want) {
          fs.rmSync(tar, { force: true });
          return { ok: false, error: `The download is corrupt or was tampered with (SHA-256 mismatch). Nothing was changed.` };
        }
        verified = "sha256";
      }
    } else {
      await download(`https://codeload.github.com/${REPO}/tar.gz/refs/tags/${encodeURIComponent(tag)}`, tar);
    }
  } catch (err) {
    fs.rmSync(tar, { force: true });
    return { ok: false, error: `Download failed: ${String(err).slice(0, 160)}` };
  }

  const extract = exec(["tar", "-xzf", tar, "-C", staging, "--strip-components=1"], UPDATE_DIR());
  if (!extract.ok) {
    fs.rmSync(tar, { force: true });
    return { ok: false, error: `Could not unpack the release: ${extract.out.slice(0, 200)}` };
  }
  fs.rmSync(tar, { force: true });

  if (!fs.existsSync(path.join(staging, "src", "server", "index.ts"))) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: "The release does not look like FYRDrop." };
  }

  const bun = process.execPath;
  const install = exec([bun, "install", "--frozen-lockfile"], staging);
  if (!install.ok) return { ok: false, error: `Dependency install failed: ${install.out.slice(0, 200)}` };
  // Release archives may ship the built client; only build when they do not.
  if (!fs.existsSync(path.join(staging, "dist", "public", "index.html"))) {
    const build = exec([bun, "run", "build"], staging);
    if (!build.ok) return { ok: false, error: `Build failed: ${build.out.slice(0, 200)}` };
  }
  if (!fs.existsSync(path.join(staging, "dist", "public", "index.html"))) return { ok: false, error: "The build produced no frontend." };

  writePending({ from: fromVersion, to: version, mode: "source", tag, staging, verified, createdAt: Date.now() });
  return { ok: true, staging };
}

async function releaseAssets(tag: string): Promise<{ name: string; url: string }[]> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "FYRDrop-updater" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const r = (await res.json()) as any;
    return Array.isArray(r?.assets) ? r.assets.map((a: any) => ({ name: String(a.name), url: String(a.browser_download_url) })) : [];
  } catch {
    return [];
  }
}

/* ------------------------- Background staging job ------------------------- */

export type StageJob = { state: "idle" | "staging" | "ready" | "failed"; tag?: string; error?: string; at: number };
let job: StageJob = { state: "idle", at: 0 };

/** Stage without holding an HTTP request open for minutes (install + build). */
export function startStaging(tag: string): StageJob {
  if (job.state === "staging") return job;
  job = { state: "staging", tag, at: Date.now() };
  void stageRelease(tag)
    .then((r) => {
      job = r.ok ? { state: "ready", tag, at: Date.now() } : { state: "failed", tag, error: r.error, at: Date.now() };
    })
    .catch((err) => {
      job = { state: "failed", tag, error: String(err).slice(0, 200), at: Date.now() };
    });
  return job;
}

export function stagingJob(): StageJob {
  if (job.state === "idle" && readPending()) return { state: "ready", tag: readPending()!.tag, at: readPending()!.createdAt };
  return job;
}

export function cancelStaging() {
  job = { state: "idle", at: Date.now() };
  const p = readPending();
  if (p?.staging) fs.rmSync(p.staging, { recursive: true, force: true });
  try {
    for (const f of fs.readdirSync(UPDATE_DIR())) if (f.endsWith(".tar.gz")) fs.rmSync(path.join(UPDATE_DIR(), f), { force: true });
  } catch {
    /* no update dir */
  }
  clearPending();
  cleanup();
}

/** Start the detached helper that swaps files, starts the new server and cleans up. */
export function scheduleRestart() {
  const app = process.cwd();
  fs.mkdirSync(UPDATE_DIR(), { recursive: true });
  // Written before this process exits, so a supervisor (tray app, fyrdrop.sh)
  // that sees the server stop knows to wait for the helper instead of restarting
  // the old files underneath it. The helper removes it.
  let healthUrl: string | undefined;
  try {
    healthUrl = JSON.parse(fs.readFileSync(RUNTIME_FILE(), "utf8"))?.healthUrl;
  } catch {
    /* helper falls back to runtime.json of the new server */
  }
  fs.writeFileSync(LOCK_FILE(), JSON.stringify({ pid: process.pid, at: Date.now(), healthUrl }));
  const log = fs.openSync(path.join(UPDATE_DIR(), "apply.log"), "a");
  const child = Bun.spawn([process.execPath, path.join(app, "src", "server", "lib", "update-apply.ts"), app], {
    cwd: UPDATE_DIR(),
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, FYRDROP_APP_DIR: app },
  });
  child.unref();
}

/* ------------------------------ Runtime info ------------------------------ */

/**
 * data/runtime.json tells the tray app, fyrdrop.sh and the update helper where
 * this server listens and which version it runs. Removed on a clean shutdown.
 */
export function writeRuntimeInfo(info: { port: number; scheme: "http" | "https"; host: string; urls: string[] }) {
  const local = info.host && info.host !== "0.0.0.0" && info.host !== "::" ? (info.host.includes(":") ? `[${info.host}]` : info.host) : "127.0.0.1";
  try {
    fs.writeFileSync(
      RUNTIME_FILE(),
      JSON.stringify(
        {
          pid: process.pid,
          version: currentVersion(),
          port: info.port,
          scheme: info.scheme,
          localUrl: `${info.scheme}://${local === "127.0.0.1" ? "localhost" : local}:${info.port}`,
          healthUrl: `${info.scheme}://${local}:${info.port}/health`,
          urls: info.urls.map((u) => /https?:\/\/\S+/.exec(u)?.[0]).filter(Boolean),
          startedAt: Date.now(),
        },
        null,
        2,
      ),
    );
  } catch {
    /* read-only data dir */
  }
}

export function clearRuntimeInfo() {
  try {
    const cur = JSON.parse(fs.readFileSync(RUNTIME_FILE(), "utf8"));
    if (cur?.pid === process.pid) fs.rmSync(RUNTIME_FILE(), { force: true });
  } catch {
    /* none */
  }
}

/* --------------------------- Periodic update check -------------------------- */

const NOTIFIED_KEY = () => path.join(UPDATE_DIR(), "notified.json");

/**
 * Look for a new release a minute after boot and then every 6 hours, and tell
 * the people who can install it once per version. Off with UPDATE_CHECK=0
 * (and always off in Docker, where updates are image pulls).
 */
export function startUpdateWatcher(onNew: (r: ReleaseInfo) => void) {
  if (process.env.UPDATE_CHECK === "0" || updateMode() === "docker") return;
  const tick = async () => {
    const { release } = await latestRelease(true);
    if (!release || !updateAvailable(release)) return;
    let seen = "";
    try {
      seen = JSON.parse(fs.readFileSync(NOTIFIED_KEY(), "utf8"))?.version ?? "";
    } catch {
      /* never notified */
    }
    if (seen === release.version) return;
    fs.mkdirSync(UPDATE_DIR(), { recursive: true });
    fs.writeFileSync(NOTIFIED_KEY(), JSON.stringify({ version: release.version, at: Date.now() }));
    onNew(release);
  };
  setTimeout(() => void tick().catch(() => {}), 60_000).unref?.();
  setInterval(() => void tick().catch(() => {}), 6 * 3600_000).unref?.();
}

/** Called at boot: if the running version is the staged target, the update landed. */
export function finalizeOnBoot() {
  const pending = readPending();
  if (pending && normalizeVersion(currentVersion()) === normalizeVersion(pending.to)) {
    markApplied(pending);
    return true;
  }
  // A failed helper leaves its reason behind for the UI to show once.
  try {
    const failed = JSON.parse(fs.readFileSync(path.join(UPDATE_DIR(), "failed.json"), "utf8"));
    if (failed?.at && Date.now() - Number(failed.at) < 24 * 3600_000) return false;
  } catch {
    /* no failure marker */
  }
  cleanup();
  return false;
}

export function lastFailure(): { at: number; error: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(UPDATE_DIR(), "failed.json"), "utf8"));
  } catch {
    return null;
  }
}
