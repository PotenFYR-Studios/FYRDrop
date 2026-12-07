import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inContainer } from "./device";

/**
 * "Start FYRDrop when this computer starts", switchable from Admin > Settings,
 * the Windows tray menu and `fyrdrop.sh autostart`. All three write the same
 * entry, so whichever was used last wins and every view shows the same state:
 *
 *  - Windows: HKCU\...\Run value "FYRDrop-<hash of the folder>" that runs
 *    FYRDrop.exe --autostart (the tray launcher computes the same name).
 *  - Linux: a systemd user unit when systemd --user is available, else an XDG
 *    autostart entry; both run ./fyrdrop.sh.
 *  - macOS: a LaunchAgent that runs ./fyrdrop.sh start at login.
 *  - Docker: not applicable; the container restart policy does this.
 */

export interface AutostartState {
  supported: boolean;
  enabled: boolean;
  /** How it is done on this host, for the UI. */
  method: "windows-run" | "systemd-user" | "xdg" | "launchagent" | null;
  /** Why it cannot be switched here, when unsupported. */
  reason?: string;
  /** Extra note, e.g. switched off in Task Manager. */
  note?: string;
}

export function appDir(): string {
  return path.resolve(process.env.FYRDROP_APP_DIR || process.cwd());
}

/**
 * The folder the launcher sits in. Portable installs keep the app in
 * <folder>/.fyrdrop.bin with FYRDrop.exe / fyrdrop.sh one level up; a source
 * checkout has them side by side. The launchers pass FYRDROP_LAUNCHER.
 */
function launcherDir(): string {
  const given = process.env.FYRDROP_LAUNCHER;
  if (given) return path.dirname(path.resolve(given));
  const app = appDir();
  return path.basename(app).toLowerCase() === ".fyrdrop.bin" ? path.dirname(app) : app;
}

/** FNV-1a over the lower-cased folder path; identical to Program.StableHash in FYRDropTray.cs. */
export function folderHash(dir: string): string {
  let h = 2166136261;
  const s = dir.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function run(cmd: string[]): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}` };
  } catch (e) {
    return { ok: false, out: e instanceof Error ? e.message : String(e) };
  }
}

/* --------------------------------- Windows -------------------------------- */

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const APPROVED_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const winValue = () => `FYRDrop-${folderHash(launcherDir())}`;
const winExe = () => path.join(launcherDir(), "FYRDrop.exe");

function windowsState(): AutostartState {
  if (!fs.existsSync(winExe())) {
    return {
      supported: false,
      enabled: false,
      method: "windows-run",
      reason: "Needs FYRDrop.exe, the tray launcher. Start FYRDrop with it (or build it with `bun run launcher:windows`).",
    };
  }
  const enabled = run(["reg", "query", RUN_KEY, "/v", winValue()]).ok;
  let note: string | undefined;
  if (enabled) {
    // Task Manager > Startup keeps its own on/off switch; an odd first byte means "disabled".
    const a = run(["reg", "query", APPROVED_KEY, "/v", winValue()]);
    const m = a.ok ? /REG_BINARY\s+([0-9A-F]{2})/i.exec(a.out) : null;
    if (m && parseInt(m[1]!, 16) % 2 === 1) note = "Switched off in Task Manager > Startup apps. Turning it on here clears that.";
  }
  return { supported: true, enabled, method: "windows-run", note };
}

function windowsSet(on: boolean): string | null {
  if (on) {
    const r = run(["reg", "add", RUN_KEY, "/v", winValue(), "/t", "REG_SZ", "/d", `"${winExe()}" --autostart`, "/f"]);
    if (!r.ok) return r.out.trim() || "reg add failed";
    run(["reg", "delete", APPROVED_KEY, "/v", winValue(), "/f"]);
    return null;
  }
  const r = run(["reg", "delete", RUN_KEY, "/v", winValue(), "/f"]);
  return r.ok || !windowsState().enabled ? null : r.out.trim() || "reg delete failed";
}

/* ---------------------------------- Linux --------------------------------- */

const home = () => os.homedir();
const script = () => path.join(launcherDir(), "fyrdrop.sh");
const unitFile = () => path.join(home(), ".config", "systemd", "user", "fyrdrop.service");
const xdgFile = () => path.join(home(), ".config", "autostart", "fyrdrop.desktop");
const hasSystemdUser = () => !!Bun.which("systemctl") && run(["systemctl", "--user", "show-environment"]).ok;

function linuxState(): AutostartState {
  if (!fs.existsSync(script())) return { supported: false, enabled: false, method: null, reason: "fyrdrop.sh was not found in the app folder." };
  if (hasSystemdUser()) {
    const enabled = fs.existsSync(unitFile()) && run(["systemctl", "--user", "is-enabled", "fyrdrop.service"]).out.trim() === "enabled";
    if (enabled || !fs.existsSync(xdgFile())) {
      return { supported: true, enabled, method: "systemd-user", note: "Starts with your user session. For start at boot without signing in: loginctl enable-linger" };
    }
  }
  return { supported: true, enabled: fs.existsSync(xdgFile()), method: "xdg", note: "Starts when you sign in to the desktop." };
}

function linuxSet(on: boolean): string | null {
  const dir = launcherDir();
  if (!on) {
    if (fs.existsSync(unitFile())) {
      run(["systemctl", "--user", "disable", "fyrdrop.service"]);
      fs.rmSync(unitFile(), { force: true });
      run(["systemctl", "--user", "daemon-reload"]);
    }
    fs.rmSync(xdgFile(), { force: true });
    return null;
  }
  if (hasSystemdUser()) {
    fs.mkdirSync(path.dirname(unitFile()), { recursive: true });
    fs.writeFileSync(
      unitFile(),
      `[Unit]\nDescription=FYRDrop (${dir})\nAfter=network-online.target\n\n[Service]\nWorkingDirectory=${dir}\nExecStart=${script()} run\nRestart=always\nRestartSec=3\nEnvironment=FYRDROP_MANAGED=1\n\n[Install]\nWantedBy=default.target\n`,
    );
    run(["systemctl", "--user", "daemon-reload"]);
    // enable without --now: this server is already running; systemd takes over from the next login/boot.
    const r = run(["systemctl", "--user", "enable", "fyrdrop.service"]);
    return r.ok ? null : r.out.trim() || "systemctl enable failed";
  }
  fs.mkdirSync(path.dirname(xdgFile()), { recursive: true });
  const icon = path.join(appDir(), "src", "client", "public", "favicon.svg");
  fs.writeFileSync(xdgFile(), `[Desktop Entry]\nType=Application\nName=FYRDrop\nExec=${script()} start\nIcon=${icon}\nX-GNOME-Autostart-enabled=true\n`);
  return null;
}

/* ---------------------------------- macOS --------------------------------- */

const LABEL = "studio.potenfyr.fyrdrop";
const plistFile = () => path.join(home(), "Library", "LaunchAgents", `${LABEL}.plist`);
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function macState(): AutostartState {
  if (!fs.existsSync(script())) return { supported: false, enabled: false, method: null, reason: "fyrdrop.sh was not found in the app folder." };
  return { supported: true, enabled: fs.existsSync(plistFile()), method: "launchagent", note: "Starts when you log in." };
}

function macSet(on: boolean): string | null {
  if (!on) {
    fs.rmSync(plistFile(), { force: true });
    return null;
  }
  fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
  fs.writeFileSync(
    plistFile(),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${LABEL}</string>\n  <key>ProgramArguments</key><array><string>${xml(script())}</string><string>start</string></array>\n  <key>WorkingDirectory</key><string>${xml(launcherDir())}</string>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`,
  );
  return null;
}

/* ---------------------------------- API ----------------------------------- */

export function autostartState(): AutostartState {
  if (inContainer()) return { supported: false, enabled: false, method: null, reason: "Runs in Docker: use the container restart policy (restart: unless-stopped)." };
  try {
    if (process.platform === "win32") return windowsState();
    if (process.platform === "darwin") return macState();
    if (process.platform === "linux") return linuxState();
  } catch (e) {
    return { supported: false, enabled: false, method: null, reason: e instanceof Error ? e.message : String(e) };
  }
  return { supported: false, enabled: false, method: null, reason: `Not available on ${process.platform}.` };
}

export function setAutostart(on: boolean): { ok: true; state: AutostartState } | { ok: false; error: string; state: AutostartState } {
  const before = autostartState();
  if (!before.supported) return { ok: false, error: before.reason ?? "Not available here.", state: before };
  let err: string | null;
  try {
    err = process.platform === "win32" ? windowsSet(on) : process.platform === "darwin" ? macSet(on) : linuxSet(on);
  } catch (e) {
    err = e instanceof Error ? e.message : String(e);
  }
  const state = autostartState();
  if (err || state.enabled !== on) return { ok: false, error: err ?? "The change did not stick.", state };
  return { ok: true, state };
}
