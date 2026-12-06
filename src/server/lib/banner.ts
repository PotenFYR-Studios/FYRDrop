import { sql } from "drizzle-orm";
import { db, dirs } from "../db";
import { clusterNodes, items, sessions, users } from "../db/schema";
import { currentPin, currentSetupCode, ownerAccount } from "./bootstrap";
import { readConfig } from "./config";
import { listUnits } from "./storage";
import { getSettings } from "./settings";
import { currentVersion } from "./update";

const count = (t: typeof items | typeof users | typeof sessions | typeof clusterNodes) => db.select({ n: sql<number>`count(*)` }).from(t).get()?.n ?? 0;

/** Pretty CLI startup banner (box drawing) - printed on every boot. */
export function printBanner(opts: { port: number; scheme: "http" | "https"; urls: string[]; tlsNote?: string }) {
  const conf = readConfig();
  const pinOn = getSettings()?.pinEnabled === 1;
  const pin = conf.showPinInLogs ? currentPin() : null;
  const setupCode = currentSetupCode();
  const appName = getSettings()?.appName ?? "FYRDrop";
  let units = 0;
  try {
    units = listUnits().length;
  } catch {
    /* storage not ready */
  }

  const W = 66;
  const pad = (s: string) => (s.length > W ? s.slice(0, W) : s + " ".repeat(W - s.length));
  const line = (s = "") => console.log(`│ ${pad(s)} │`);
  const sep = () => console.log(`├${"─".repeat(W + 2)}┤`);

  console.log(`╭${"─".repeat(W + 2)}╮`);
  // Name the instance only when the owner renamed it; otherwise "FYRDrop · FYRDrop".
  const title = appName.trim() && appName.trim() !== "FYRDrop" ? `FYRDrop · ${appName.trim()}` : "FYRDrop";
  line(`  ${title} · v${currentVersion()}`);
  sep();
  line(`Instance PIN  ${!pinOn ? "off - turn it on under Admin > Settings" : pin ?? "(hidden - showPinInLogs is off)"}`);
  if (setupCode) {
    line(`First run     choose the superadmin password at the address below`);
    line(`Superadmin    ${ownerAccount()?.username ?? "admin"} (no password yet - nothing is generated)`);
    line(`Setup code    ${setupCode}   needed only from another device`);
  }
  line(`Network       ${opts.scheme.toUpperCase()} · port ${opts.port}${opts.tlsNote ? ` · ${opts.tlsNote}` : ""}`);
  for (const u of opts.urls.slice(0, 3)) line(`              ${u}`);
  sep();
  line(`Items ${count(items)} · Users ${count(users)} · Devices ${count(sessions)} · Cluster ${count(clusterNodes)} · Units ${units}`);
  line(`Data          ${dirs.data}`);
  sep();
  line(`Sign in at    ${opts.scheme}://localhost:${opts.port}`);
  console.log(`╰${"─".repeat(W + 2)}╯`);
}
