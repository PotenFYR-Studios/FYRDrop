import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { kv, settings, users } from "../db/schema";
import { encryptString, decryptString } from "./crypto";
import fs from "node:fs";
import path from "node:path";
import { dirs } from "../db";
import { invalidateSettings } from "./settings";
import { effectiveDefaultMaxUploadMb } from "./config";
import { ensureAdminRoles } from "./permissions";

/**
 * First-boot provisioning.
 *
 * - Instance PIN: optional and off on a new instance. The owner turns it on
 *   under Admin -> Settings; it is then hashed for login and AES-encrypted so
 *   the owner (and the CLI banner, per config.showPinInLogs) can display it.
 * - Superadmin: username "admin", created without a password. The first visit
 *   asks for one (see ensureOwner). Nothing is generated or printed.
 * - Default admin groups (lib/permissions.ts).
 */

export interface BootstrapResult {
  created: boolean;
  pin: string | null;
}

const INITIAL_PW_KEY = "admin:initialPassword";

const ARGON = { algorithm: "argon2id" as const, memoryCost: 19_456, timeCost: 2 };

export const AVATAR_SVG = (letter: string, from: string, to: string) =>
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="128" height="128" rx="64" fill="url(#g)"/><text x="64" y="83" font-family="Segoe UI,sans-serif" font-size="56" font-weight="600" fill="#fff" text-anchor="middle">${letter}</text></svg>`,
  ).toString("base64");

export function generatePin(): string {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * The superadmin ("admin") is created without a password. Until it has one the
 * instance is in setup mode: the web page asks for the password (no PIN, no
 * generated credentials). Requests from the host machine need nothing else;
 * from another device the one-time setup code shown in the console and the
 * tray is required, so whoever reaches the address first cannot claim it.
 */
function ensureOwner() {
  const all = db.select().from(users).all();
  let owner = all.find((u) => u.role === "owner");
  if (!owner) {
    const now = Date.now();
    const taken = new Set(all.map((u) => u.username));
    const username = taken.has("admin") ? `admin${crypto.randomInt(100, 999)}` : "admin";
    owner = {
      id: crypto.randomUUID(),
      username,
      name: "Superadmin",
      passwordHash: null,
      mustChangePassword: 0,
      quotaMb: 0,
      avatar: AVATAR_SVG("A", "#6366f1", "#22d3ee"),
      color: "#6366f1",
      role: "owner",
      isBlocked: 0,
      email: null,
      emailVerified: 0,
      totpSecret: null,
      totpEnabled: 0,
      recoveryCodes: "",
      createdAt: now,
      lastSeenAt: now,
    };
    db.insert(users).values(owner).run();
  }
  // Older versions generated a one-time password. If it was never replaced,
  // drop it and fall back to the setup page instead of printing credentials.
  const legacy = db.select().from(kv).where(eq(kv.key, INITIAL_PW_KEY)).get();
  if (legacy) {
    if (owner.mustChangePassword) db.update(users).set({ passwordHash: null, mustChangePassword: 0 }).where(eq(users.id, owner.id)).run();
    db.delete(kv).where(eq(kv.key, INITIAL_PW_KEY)).run();
  }
  if (ownerNeedsSetup()) ensureSetupCode();
}

/** The superadmin has no password yet: the instance is waiting for first-run setup. */
export function ownerNeedsSetup(): boolean {
  const owner = db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.role, "owner")).limit(1).get();
  return !!owner && !owner.passwordHash;
}

export function ownerAccount() {
  return db.select().from(users).where(eq(users.role, "owner")).limit(1).get();
}

/* ------------------------------- Setup code -------------------------------- */

let setupCode: string | null = null;
const setupCodeFile = () => path.join(dirs.data, "setup-code.txt");

/** One-time code for finishing setup from another device; also written for the tray app. */
export function ensureSetupCode(): string {
  if (!setupCode) {
    setupCode = Array.from({ length: 3 }, () => String(crypto.randomInt(1000, 10000))).join("-");
    try {
      fs.writeFileSync(setupCodeFile(), setupCode + "\n", { mode: 0o600 });
    } catch {
      /* the console still shows it */
    }
  }
  return setupCode;
}

export function currentSetupCode(): string | null {
  return ownerNeedsSetup() ? ensureSetupCode() : null;
}

export function checkSetupCode(input: unknown): boolean {
  if (!setupCode || typeof input !== "string") return false;
  const a = Buffer.from(input.replace(/\s+/g, "").trim());
  const b = Buffer.from(setupCode);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function clearSetupCode() {
  setupCode = null;
  fs.rmSync(setupCodeFile(), { force: true });
}

export function ensureBootstrap(): BootstrapResult {
  const existing = db.select().from(settings).limit(1).get();
  ensureAdminRoles();
  if (existing) {
    ensureOwner();
    if (existing.pinEnabled && !existing.pinEnc) {
      // Pre-upgrade installs stored only the PIN hash; rotate so the banner can show it.
      const rotated = generatePin();
      storePin(rotated);
      console.log(`  note: PIN rotated for banner display - new PIN: ${rotated}`);
      return { created: false, pin: rotated };
    }
    return { created: false, pin: currentPin() };
  }

  // A new instance has no PIN: people go straight to the account sign-in.
  const now = Date.now();
  db.insert(settings)
    .values({
      appName: "FYRDrop",
      ownerName: "admin",
      pinHash: "",
      pinEnc: "",
      pinEnabled: 0,
      maxUploadMb: effectiveDefaultMaxUploadMb(),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  invalidateSettings();
  ensureOwner();
  return { created: true, pin: null };
}

/** The instance PIN, or null when the PIN step is turned off. */
export function currentPin(): string | null {
  const s = db.select().from(settings).limit(1).get();
  if (!s?.pinEnabled || !s.pinEnc) return null;
  try {
    return decryptString(s.pinEnc);
  } catch {
    return null;
  }
}

/** Called once the superadmin chose a password (kept for older call sites). */
export function forgetInitialPassword() {
  db.delete(kv).where(eq(kv.key, INITIAL_PW_KEY)).run();
  clearSetupCode();
}

export function storePin(pin: string) {
  const s = db.select().from(settings).limit(1).get();
  if (!s) return;
  db.update(settings)
    .set({ pinHash: Bun.password.hashSync(pin, ARGON), pinEnc: encryptString(pin), pinEnabled: 1, updatedAt: Date.now() })
    .where(eq(settings.id, s.id))
    .run();
  invalidateSettings();
}
