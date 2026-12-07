import { Hono } from "hono";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dirs } from "../db";
import { currentPin, currentSetupCode, ownerAccount } from "../lib/bootstrap";
import { getSettings } from "../lib/settings";
import { auditRequest } from "../lib/audit";
import { cancelStaging, currentVersion, lastFailure, latestRelease, readPending, scheduleRestart, stagingJob, startStaging, updateAvailable, updateMode, RUNTIME_FILE } from "../lib/update";
import type { AppEnv } from "../lib/net";
import { autostartState, setAutostart } from "../lib/autostart";

/**
 * Control channel for the tray app (FYRDrop.exe) and fyrdrop.sh on the host.
 *
 * Two locks: the request must arrive on a loopback socket (proxy headers are
 * ignored on purpose), and it must carry the token from data/keys/local.token,
 * which only someone who can read the data folder has. That person already
 * controls the instance (database, keys), so this adds no new power; it only
 * saves them a browser sign-in for "show PIN", "check for updates", "restart".
 */

const tokenFile = () => path.join(dirs.data, "keys", "local.token");
let token: string | null = null;

export function ensureLocalToken() {
  try {
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
    if (!fs.existsSync(tokenFile())) fs.writeFileSync(tokenFile(), crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
    token = fs.readFileSync(tokenFile(), "utf8").trim();
  } catch {
    token = null;
  }
}

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;

export const localRoutes = new Hono<AppEnv>();

localRoutes.use("*", async (c, next) => {
  const socket = (c.env as { ip?: string } | undefined)?.ip ?? "";
  const given = c.req.header("x-fyrdrop-local") ?? "";
  const ok =
    LOOPBACK.test(socket) &&
    !!token &&
    given.length === token.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (!ok) return c.json({ error: "Not found." }, 404);
  return next();
});

localRoutes.get("/status", async (c) => {
  const s = getSettings();
  let runtime: any = null;
  try {
    runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE(), "utf8"));
  } catch {
    /* not written */
  }
  const { release } = await latestRelease();
  return c.json({
    appName: s?.appName ?? "FYRDrop",
    version: currentVersion(),
    localUrl: runtime?.localUrl ?? null,
    urls: runtime?.urls ?? [],
    superadmin: ownerAccount()?.username ?? "admin",
    setupCode: currentSetupCode(),
    pinEnabled: s?.pinEnabled === 1,
    pin: currentPin(),
    ownerLocalOnly: s?.ownerLocalOnly === 1,
    update: {
      mode: updateMode(),
      latest: release?.version ?? null,
      tag: release?.tag ?? null,
      available: updateAvailable(release),
      job: stagingJob(),
      pending: readPending(),
      lastFailure: lastFailure(),
    },
  });
});

localRoutes.post("/update/check", async (c) => {
  const { release, error } = await latestRelease(true);
  return c.json({ current: currentVersion(), latest: release?.version ?? null, tag: release?.tag ?? null, available: updateAvailable(release), error: error ?? null });
});

/** Download + build in the background; poll /status until job.state is "ready", then POST /update/apply. */
localRoutes.post("/update/stage", async (c) => {
  if (updateMode() === "docker") return c.json({ error: "Docker installs update by pulling a new image." }, 409);
  const { release } = await latestRelease(true);
  if (!release || !updateAvailable(release)) return c.json({ error: "You already run the newest version." }, 409);
  auditRequest(c, "system.update-staged", true, `Tray app started staging ${release.tag}`, { severity: "warn", target: release.tag });
  return c.json({ ok: true, job: startStaging(release.tag) });
});

localRoutes.post("/update/apply", (c) => {
  const pending = readPending();
  if (!pending) return c.json({ error: "There is no staged update to apply." }, 400);
  auditRequest(c, "system.update-restart", true, `Tray app restarting to apply ${pending.to}`, { severity: "warn", target: pending.to });
  scheduleRestart();
  setTimeout(() => process.exit(0), 600);
  return c.json({ ok: true, to: pending.to });
});

localRoutes.post("/update/cancel", (c) => {
  cancelStaging();
  return c.json({ ok: true });
});

localRoutes.get("/autostart", (c) => c.json(autostartState()));

localRoutes.post("/autostart", async (c) => {
  const body = await c.req.json<{ enabled?: unknown }>().catch(() => null);
  if (typeof body?.enabled !== "boolean") return c.json({ error: "enabled must be true or false." }, 400);
  const r = setAutostart(body.enabled);
  auditRequest(c, "config.updated", r.ok, `Start on startup ${body.enabled ? "turned on" : "turned off"} from the host`, { severity: "warn", target: "autostart" });
  return c.json(r.ok ? { ok: true, ...r.state } : { error: r.error, ...r.state }, r.ok ? 200 : 500);
});

localRoutes.post("/restart", (c) => {
  auditRequest(c, "system.restart", true, "Restart requested from the tray app", { severity: "warn" });
  scheduleRestart();
  setTimeout(() => process.exit(0), 600);
  return c.json({ ok: true });
});

localRoutes.post("/stop", (c) => {
  auditRequest(c, "system.stop", true, "Stop requested from the tray app", { severity: "warn" });
  // Same path as Ctrl+C: listeners clean up runtime.json, discovery and sockets.
  setTimeout(() => process.emit("SIGTERM" as NodeJS.Signals), 300);
  return c.json({ ok: true });
});
