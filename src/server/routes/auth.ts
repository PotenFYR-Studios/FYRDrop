import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { eq, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { sessions, users } from "../db/schema";
import { publish } from "../lib/events";
import { encryptString } from "../lib/crypto";
import { forgetInitialPassword, currentPin, ownerNeedsSetup, ownerAccount, checkSetupCode } from "../lib/bootstrap";
import { perms, requirePerm } from "../lib/permissions";
import {
  createSession,
  setSessionCookie,
  clearSessionCookie,
  revokeSession,
  revokeUserSessions,
  sessionFromContext,
  requireDevice,
  requireSession,
  publicUser,
  requestIsLocal,
  ownerBlockedHere,
  OWNER_LOCAL_ERROR,
} from "../lib/auth";
import { currentVersion } from "../lib/update";
import { clientIp, clientIpInfo } from "../lib/net";
import { getSettings, updateSettings } from "../lib/settings";
import { hashSecret, verifySecret, PIN_RE, USERNAME_RE, normalizeUsername, validatePassword } from "../lib/secrets";
import { rateLimit, recordFailure, clearFailures, lockoutRemaining, hit, retryAfter } from "../lib/security";
import { auditRequest, type LogInput } from "../lib/audit";
import { identifyDevice, parseUserAgent } from "../lib/device";
import { cleanAvatar, cleanColor } from "./users";
import { issueTicket, secondFactorMethods } from "../lib/second-factor";
import { notify } from "../lib/notify";
import type { AppEnv } from "../lib/net";
import { effectiveDefaultMaxUploadMb } from "../lib/config";

export const authRoutes = new Hono<AppEnv>();

// Auth payloads are tiny; refuse anything big before parsing (cheap DoS guard).
authRoutes.use("*", bodyLimit({ maxSize: 512 * 1024, onError: (c) => c.json({ error: "Payload too large." }, 413) }));


type AuditExtra = Omit<LogInput, "event" | "ok" | "detail" | "ip">;

function audit(c: Context, event: string, ok: boolean, detail: string, extra: AuditExtra = {}) {
  auditRequest(c, event, ok, detail, extra);
}

async function json<T>(c: Context): Promise<T | null> {
  return (await c.req.json<T>().catch(() => null)) as T | null;
}

/** Public: instance identity for the login screen. No side effects. */
authRoutes.get("/status", (c) => {
  const s = getSettings();
  const setup = !!s && ownerNeedsSetup();
  return c.json({
    needsSetup: !s,
    /** First run: the superadmin has no password yet. */
    needsOwnerSetup: setup,
    /** During setup: whether this request comes from the host machine (no setup code needed). */
    setupLocal: setup ? requestIsLocal(c) : undefined,
    ownerUsername: setup ? (ownerAccount()?.username ?? "admin") : undefined,
    appName: s?.appName ?? "FYRDrop",
    ownerName: s?.ownerName ?? "",
    maxUploadMb: s?.maxUploadMb ?? effectiveDefaultMaxUploadMb(),
    registrationOpen: s ? s.registrationOpen === 1 : true,
    /** Whether a device has to enter the instance PIN before the sign-in screen. */
    pinRequired: s?.pinEnabled === 1,
    version: currentVersion(),
  });
});

/**
 * What the server can tell about this browser before it is paired. Read-only:
 * no session is created, so the sign-in screen can show the real host name that
 * will be stored. Rate limited because it may trigger a reverse lookup.
 */
authRoutes.get("/device", rateLimit({ name: "deviceinfo", windowMs: 60_000, max: 30 }), async (c) => {
  const ipInfo = clientIpInfo(c);
  const identity = await identifyDevice({ ua: c.req.header("user-agent") ?? "", ip: ipInfo.ip });
  return c.json({
    deviceName: identity.name,
    hostName: identity.hostName,
    ip: ipInfo.ip,
    ipSource: ipInfo.source,
  });
});

/**
 * First-run setup: choose the superadmin password. No PIN is asked (the PIN
 * is optional and off on a new instance). From the host machine nothing else
 * is needed; from another device the one-time setup code from the console or
 * the tray icon proves the person has access to the host.
 */
authRoutes.post("/setup", rateLimit({ name: "setup", windowMs: 60_000, max: 10 }), async (c) => {
  if (!getSettings()) return c.json({ error: "The server is still starting. Reload in a moment." }, 503);
  if (!ownerNeedsSetup()) return c.json({ error: "This instance is already set up. Sign in instead." }, 409);
  const owner = ownerAccount();
  if (!owner) return c.json({ error: "The superadmin account is missing. Restart the server." }, 500);
  const body = await json<{ password?: string; setupCode?: string; name?: string; deviceName?: string }>(c);
  const local = requestIsLocal(c);
  if (!local) {
    const lockKey = `setup:${clientIp(c)}`;
    const wait = lockoutRemaining(lockKey);
    if (wait > 0) return c.json({ error: `Too many wrong codes. Try again in ${Math.ceil(wait / 1000)}s.` }, 429);
    if (!checkSetupCode(body?.setupCode)) {
      recordFailure(lockKey);
      audit(c, "setup.code-rejected", false, "Wrong setup code for first-run setup", { severity: "warn", target: "superadmin" });
      return c.json({ error: "That setup code is not right. It is shown in the server console and in the tray icon menu.", needsSetupCode: true }, 401);
    }
    clearFailures(lockKey);
  }
  const pwErr = validatePassword(body?.password);
  if (pwErr) return c.json({ error: pwErr }, 400);
  // The superadmin can do everything: ask a bit more than of a normal account.
  if (body!.password!.length < 10 || !/[a-z]/i.test(body!.password!) || !/[^a-z]/i.test(body!.password!)) {
    return c.json({ error: "The superadmin password needs at least 10 characters with letters and at least one digit or symbol." }, 400);
  }
  if (owner.username && body!.password!.toLowerCase().includes(owner.username)) return c.json({ error: "Password must not contain the username." }, 400);
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 40) : owner.name;
  // Re-check after the slow hash so two parallel requests cannot both win.
  const hash = await hashSecret(body!.password!);
  if (!ownerNeedsSetup()) return c.json({ error: "This instance is already set up. Sign in instead." }, 409);
  db.update(users).set({ passwordHash: hash, mustChangePassword: 0, name, lastSeenAt: Date.now() }).where(eq(users.id, owner.id)).run();
  forgetInitialPassword();
  // Sign this browser straight in as the superadmin.
  const prev = sessionFromContext(c);
  if (prev && !prev.apiKey) revokeSession(prev.token);
  const ipInfo = clientIpInfo(c);
  const ua = c.req.header("user-agent") ?? "";
  const identity = await identifyDevice({ ua, ip: ipInfo.ip, hints: body?.deviceName ? { name: body.deviceName } : undefined });
  const { token } = createSession({
    deviceName: identity.name,
    hostName: identity.hostName,
    userAgent: ua,
    ip: ipInfo.ip,
    ipSource: ipInfo.source,
    mac: identity.mac,
    deviceMeta: JSON.stringify(identity.meta),
    userId: owner.id,
  });
  setSessionCookie(c, token);
  audit(c, "setup.completed", true, `First-run setup finished on "${identity.name}"${local ? " (host machine)" : " with the setup code"}`, {
    actor: { id: owner.id, name },
    target: owner.username ?? "admin",
    severity: "warn",
  });
  publish({ scope: "settings", action: "setup-complete" });
  const fresh = db.select().from(users).where(eq(users.id, owner.id)).get();
  return c.json({ ok: true, user: publicUser(fresh) });
});

/** A device that only registered itself (no PIN, no account yet) is kept for a day. */
const UNPAIRED_TTL_MS = 24 * 60 * 60_000;

/**
 * Stage 1 - register this device. With the instance PIN turned on the PIN is
 * checked first; without it the page registers itself and goes on to the
 * account sign-in, which is then the only gate.
 */
authRoutes.post("/login", async (c) => {
  const s = getSettings();
  if (!s) return c.json({ error: "Setup required.", needsSetup: true }, 409);
  const pinOn = s.pinEnabled === 1;
  // PIN guesses stay tightly limited; self-registration allows a household behind one address.
  const rlKey = `${pinOn ? "pin" : "pair"}:${clientIp(c)}`;
  if (!hit(rlKey, 60_000, pinOn ? 10 : 30)) {
    c.header("Retry-After", String(retryAfter(rlKey)));
    return c.json({ error: "Too many attempts - wait a moment and try again." }, 429);
  }
  if (!pinOn) {
    // Already registered: keep the session instead of piling up device rows.
    const have = sessionFromContext(c);
    if (have && !have.apiKey) return c.json({ ok: true, appName: s.appName, needsAccount: !have.user, deviceName: have.deviceName });
  }
  const body = await json<{ pin?: string; deviceName?: string; device?: unknown }>(c);
  const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
  const ipInfo = clientIpInfo(c);
  const ua = c.req.header("user-agent") ?? "";
  // Older clients only send deviceName; new ones send a full device hints object.
  const hints = body?.device ?? (body?.deviceName ? { name: body.deviceName } : undefined);
  // Cheap label for failed attempts: reverse DNS costs a network round trip and
  // should not slow down (or amplify) wrong-PIN responses.
  const quick = parseUserAgent(ua);
  const attemptedName =
    (typeof (hints as { name?: unknown } | undefined)?.name === "string" && (hints as { name: string }).name.trim().slice(0, 60)) ||
    (quick.os === "Unknown OS" ? "Unknown device" : `${quick.browser} on ${quick.os}`);
  if (pinOn) {
    if (!PIN_RE.test(pin)) return c.json({ error: "PIN must be 4-10 digits." }, 400);
    const lockKey = `pin:${clientIp(c)}`;
    const wait = lockoutRemaining(lockKey);
    if (wait > 0) return c.json({ error: `Too many wrong PINs. Try again in ${Math.ceil(wait / 1000)}s.` }, 429);
    if (!(await verifySecret(pin, s.pinHash))) {
      recordFailure(lockKey);
      audit(c, "login.failed", false, `PIN rejected for ${attemptedName}`, {
        actor: { name: attemptedName },
        target: attemptedName,
        meta: { device: attemptedName, ip: ipInfo.ip, ipSource: ipInfo.source },
      });
      return c.json({ error: "Wrong PIN." }, 401);
    }
    clearFailures(lockKey);
  }
  // Only now spend time resolving the host name and neighbour table.
  const identity = await identifyDevice({ ua, ip: ipInfo.ip, hints });
  const deviceName = identity.name;
  // Re-pairing replaces any previous session cookie on this browser.
  const prev = sessionFromContext(c);
  if (prev) revokeSession(prev.token);
  const { token } = createSession({
    deviceName,
    hostName: identity.hostName,
    userAgent: ua,
    ip: ipInfo.ip,
    ipSource: ipInfo.source,
    reportedIp: String((identity.meta.reportedIp as string) ?? ""),
    mac: identity.mac,
    deviceMeta: JSON.stringify(identity.meta),
    // Without a PIN anyone can register a device, so it only lives long once an account signs in.
    ttlMs: pinOn ? undefined : UNPAIRED_TTL_MS,
  });
  setSessionCookie(c, token, pinOn ? undefined : UNPAIRED_TTL_MS);
  audit(c, "login.ok", true, pinOn ? `${deviceName} paired with the instance PIN` : `${deviceName} opened the sign-in page (no instance PIN)`, {
    actor: { name: deviceName },
    target: deviceName,
    meta: { device: deviceName, host: identity.hostName, ip: ipInfo.ip, ipSource: ipInfo.source, pin: pinOn },
  });
  publish({ scope: "sessions", action: "login" });
  return c.json({ ok: true, appName: s.appName, needsAccount: true, deviceName });
});

/** Who is on this device right now (paired device, optional account). */
authRoutes.get("/me", requireDevice, (c) => {
  const session = c.get("session");
  const u = session.user;
  return c.json({
    paired: true,
    deviceName: session.deviceName,
    hostName: session.hostName,
    ipSource: session.ipSource,
    reportedIp: session.reportedIp,
    mac: session.mac,
    user: publicUser(u),
    mustChangePassword: !!u && (!!u.mustChangePassword || !u.passwordHash),
    permissions: u && !(u.role === "owner" && ownerBlockedHere(c)) ? [...perms(c)] : [],
    superadmin: u?.role === "owner",
  });
});

/** Bind the current device session to an account by rotating it into a fresh session. */
export function rotateInto(c: Context, userId: string) {
  const prev = c.get("session");
  revokeSession(prev.token);
  const ipInfo = clientIpInfo(c);
  const { token } = createSession({
    deviceName: prev.deviceName,
    hostName: prev.hostName,
    userAgent: c.req.header("user-agent") ?? prev.userAgent,
    ip: ipInfo.ip,
    ipSource: ipInfo.source,
    reportedIp: prev.reportedIp,
    mac: prev.mac,
    deviceMeta: prev.deviceMeta,
    userId,
  });
  setSessionCookie(c, token);
  db.update(users).set({ lastSeenAt: Date.now() }).where(eq(users.id, userId)).run();
}

/** Stage 2a - sign in to an existing account (user or admin). */
authRoutes.post("/account/login", rateLimit({ name: "acct", windowMs: 60_000, max: 15 }), requireDevice, async (c) => {
  const body = await json<{ username?: string; password?: string }>(c);
  const username = normalizeUsername(body?.username);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!username || !password || password.length > 128) return c.json({ error: "Username and password are required." }, 400);
  const lockKey = `acct:${username}`;
  const wait = lockoutRemaining(lockKey);
  if (wait > 0) return c.json({ error: `Account temporarily locked. Try again in ${Math.ceil(wait / 1000)}s.` }, 429);
  const u = db.select().from(users).where(eq(users.username, username)).limit(1).get();
  const ok = await verifySecret(password, u?.passwordHash);
  if (!u || !ok) {
    recordFailure(lockKey);
    audit(c, "account.login-failed", false, `Wrong password for "${username}"`, { actor: { name: username }, target: username, meta: { device: c.get("session").deviceName } });
    return c.json({ error: "Wrong username or password." }, 401);
  }
  if (u.role === "owner" && ownerBlockedHere(c)) {
    audit(c, "account.login-blocked", false, `Superadmin sign-in refused from ${clientIp(c)} (host machine only)`, { actor: { id: u.id, name: u.name }, target: username, severity: "warn" });
    return c.json({ error: OWNER_LOCAL_ERROR, ownerLocalOnly: true }, 403);
  }
  if (u.isBlocked) {
    audit(c, "account.login-blocked", false, `Blocked account "${username}" tried to sign in`, { actor: { name: username }, target: username, meta: { device: c.get("session").deviceName } });
    return c.json({ error: "This account has been blocked by the administrator." }, 403);
  }
  clearFailures(lockKey);
  const methods = secondFactorMethods(u);
  if (methods.length > 0) {
    // Password is right, but the account wants a second factor before the session is bound.
    const ticket = issueTicket(u.id, c.get("session").token);
    audit(c, "account.login-2fa-required", true, `${u.name} passed the password step; waiting for the second factor`, { actor: { id: u.id, name: u.name }, target: c.get("session").deviceName, meta: { methods } });
    return c.json({ ok: true, needs2fa: true, ticket, methods });
  }
  return finishAccountLogin(c, u, "password");
});

/** Rotate into the account and answer like a completed sign-in (shared with the 2FA step). */
export function finishAccountLogin(c: Context, u: typeof users.$inferSelect, via: string) {
  // Second factors and passkeys end here too: the host-only rule applies to every route in.
  if (u.role === "owner" && ownerBlockedHere(c)) return c.json({ error: OWNER_LOCAL_ERROR, ownerLocalOnly: true }, 403);
  const device = c.get("session").deviceName;
  rotateInto(c, u.id);
  audit(c, "account.login", true, `${u.name} signed in on "${device}"${via === "password" ? "" : ` (${via})`}`, { actor: { id: u.id, name: u.name }, target: device, meta: { username: u.username, device, via } });
  publish({ scope: "sessions", action: "account-login" });
  const ip = clientIp(c);
  notify(u.id, "security.login", {
    title: `New sign-in on "${device}"`,
    body: `Your account was signed in${via === "password" ? " with your password" : ` with a ${via.replace(/ ".*"$/, "")}`} from ${ip} at ${new Date().toUTCString()}.\nIf this was not you, change your password and sign that device out under Profile.`,
    link: "/profile",
  });
  return c.json({ ok: true, user: publicUser(u), mustChangePassword: !!u.mustChangePassword });
}

/** Stage 2b - first visit: create an account (normal user). */
authRoutes.post("/account/register", rateLimit({ name: "reg", windowMs: 10 * 60_000, max: 10 }), requireDevice, async (c) => {
  const s = getSettings();
  if (ownerNeedsSetup()) return c.json({ error: "This instance is not set up yet. The host has to choose the superadmin password first.", needsOwnerSetup: true }, 409);
  if (s && s.registrationOpen !== 1) return c.json({ error: "New accounts are disabled by the administrator." }, 403);
  const body = await json<{ username?: string; name?: string; password?: string; avatar?: string | null; color?: string }>(c);
  const username = normalizeUsername(body?.username);
  if (!USERNAME_RE.test(username)) {
    return c.json({ error: "Username must be 3-32 characters: lowercase letters, digits, dot, dash or underscore." }, 400);
  }
  const name = (typeof body?.name === "string" ? body.name.trim() : "") || username;
  if (name.length > 40) return c.json({ error: "Display name is too long (max 40 characters)." }, 400);
  const pwErr = validatePassword(body?.password);
  if (pwErr) return c.json({ error: pwErr }, 400);
  if (body!.password!.toLowerCase().includes(username)) return c.json({ error: "Password must not contain your username." }, 400);
  const avatar = cleanAvatar(body?.avatar);
  if (avatar === false) return c.json({ error: "Avatar must be a PNG/JPEG/WebP image under ~150 KB." }, 400);
  const passwordHash = await hashSecret(body!.password!);
  const now = Date.now();
  const row = {
    id: crypto.randomUUID(),
    username,
    name,
    passwordHash,
    mustChangePassword: 0,
    avatar,
    color: cleanColor(body?.color),
    role: "user",
    isBlocked: 0,
    email: null,
    emailVerified: 0,
    totpSecret: null,
    totpEnabled: 0,
    recoveryCodes: "",
    quotaMb: 0,
    createdAt: now,
    lastSeenAt: now,
  };
  try {
    db.insert(users).values(row).run();
  } catch {
    // Unique index - also closes the check-then-insert race between two registrations.
    return c.json({ error: "That username is already taken." }, 409);
  }
  rotateInto(c, row.id);
  audit(c, "account.registered", true, `${name} created the account "${username}"`, { actor: { id: row.id, name }, target: username, meta: { username, device: c.get("session").deviceName } });
  publish({ scope: "sessions", action: "profile-created" });
  return c.json({ ok: true, user: publicUser(row) }, 201);
});

/** Switch account: leave the account but keep this device paired (no PIN needed again). */
authRoutes.post("/account/logout", requireDevice, (c) => {
  const prev = c.get("session");
  revokeSession(prev.token);
  // Without the instance PIN a device with no account is only kept for a day (same as /login).
  const ttl = getSettings()?.pinEnabled === 1 ? undefined : UNPAIRED_TTL_MS;
  const ipInfo = clientIpInfo(c);
  const { token } = createSession({
    deviceName: prev.deviceName,
    hostName: prev.hostName,
    userAgent: c.req.header("user-agent") ?? "",
    ip: ipInfo.ip,
    ipSource: ipInfo.source,
    reportedIp: prev.reportedIp,
    mac: prev.mac,
    deviceMeta: prev.deviceMeta,
    ttlMs: ttl,
  });
  setSessionCookie(c, token, ttl);
  publish({ scope: "sessions", action: "account-logout" });
  return c.json({ ok: true });
});

/** Change (or, for legacy profiles, set) the account password. */
authRoutes.post("/account/password", rateLimit({ name: "pw", windowMs: 60_000, max: 10 }), requireDevice, async (c) => {
  const session = c.get("session");
  const u = session.user;
  if (!u) return c.json({ error: "Sign in to your account first." }, 401);
  const body = await json<{ currentPassword?: string; newPassword?: string }>(c);
  const wait = lockoutRemaining(`acct:${u.username}`);
  if (wait > 0) return c.json({ error: `Too many wrong passwords. Try again in ${Math.ceil(wait / 1000)}s.` }, 429);
  if (u.passwordHash) {
    const ok = await verifySecret(typeof body?.currentPassword === "string" ? body.currentPassword : "", u.passwordHash);
    if (!ok) {
      recordFailure(`acct:${u.username}`);
      return c.json({ error: "Current password is wrong." }, 403);
    }
  }
  const pwErr = validatePassword(body?.newPassword);
  if (pwErr) return c.json({ error: pwErr }, 400);
  if (body!.newPassword === body!.currentPassword) return c.json({ error: "Choose a password you haven't used here before." }, 400);
  if (u.username && body!.newPassword!.toLowerCase().includes(u.username)) return c.json({ error: "Password must not contain your username." }, 400);
  db.update(users)
    .set({ passwordHash: await hashSecret(body!.newPassword!), mustChangePassword: 0 })
    .where(eq(users.id, u.id))
    .run();
  if (u.role === "owner") forgetInitialPassword();
  // Every other device signed into this account must re-authenticate.
  const kicked = revokeUserSessions(u.id, session.token);
  notify(u.id, "security.account", { title: "Your password was changed", body: kicked ? `${kicked} other device(s) were signed out.` : "", link: "/profile" });
  audit(c, "account.password-changed", true, `${u.name} changed the password`, { actor: { id: u.id, name: u.name }, target: u.username ?? "", meta: { signedOutDevices: kicked } });
  return c.json({ ok: true, signedOut: kicked });
});

/** Full sign-out: forget this device entirely (PIN needed next time). */
authRoutes.post("/logout", (c) => {
  const session = sessionFromContext(c);
  if (session) revokeSession(session.token);
  clearSessionCookie(c);
  publish({ scope: "sessions", action: "logout" });
  return c.json({ ok: true });
});

/** Owner view of instance settings, including the current PIN so it can be shown and rotated. */
authRoutes.get("/settings", requireSession, requirePerm("settings.manage"), (c) => {
  const s = getSettings();
  if (!s) return c.json({ error: "Setup required." }, 409);
  return c.json({
    appName: s.appName,
    ownerName: s.ownerName,
    maxUploadMb: s.maxUploadMb,
    pin: currentPin() ?? "",
    pinEnabled: s.pinEnabled === 1,
    registrationOpen: s.registrationOpen === 1,
    ipWhitelist: s.ipWhitelist,
    ipWhitelistEnabled: s.ipWhitelistEnabled === 1,
    storageQuotaMb: s.storageQuotaMb,
    ownerLocalOnly: s.ownerLocalOnly === 1,
    superadmin: c.get("session").user?.role === "owner",
    yourIpIsLocal: requestIsLocal(c),
  });
});

/** Instance settings (owner only): name, limits, PIN rotation, whitelist, registration. */
authRoutes.post("/settings", requireSession, requirePerm("settings.manage"), async (c) => {
  const s = getSettings();
  if (!s) return c.json({ error: "Setup required." }, 409);
  const body = await json<{
    appName?: string;
    ownerName?: string;
    currentPin?: string;
    newPin?: string;
    pinEnabled?: boolean;
    maxUploadMb?: number;
    ipWhitelist?: string;
    ipWhitelistEnabled?: boolean;
    registrationOpen?: boolean;
    storageQuotaMb?: number;
    ownerLocalOnly?: boolean;
  }>(c);
  if (!body) return c.json({ error: "Invalid body." }, 400);
  const patch: Record<string, unknown> = {};
  if (typeof body.ownerLocalOnly === "boolean") {
    // Only the superadmin decides where it may sign in, and never in a way that locks this session out.
    if (c.get("session").user?.role !== "owner") return c.json({ error: "Only the superadmin can change this." }, 403);
    if (body.ownerLocalOnly && !requestIsLocal(c)) {
      return c.json({ error: "Turn this on from the host machine (http://localhost), otherwise you would lock yourself out." }, 400);
    }
    patch.ownerLocalOnly = body.ownerLocalOnly ? 1 : 0;
  }
  if (typeof body.appName === "string") patch.appName = body.appName.trim().slice(0, 60) || "FYRDrop";
  if (typeof body.ownerName === "string") patch.ownerName = body.ownerName.trim().slice(0, 60);
  if (body.maxUploadMb !== undefined) {
    const v = Number(body.maxUploadMb);
    if (!Number.isFinite(v) || v < 1 || v > 1_048_576) return c.json({ error: "maxUploadMb must be between 1 and 1048576 (1 TB)." }, 400);
    patch.maxUploadMb = Math.round(v);
  }
  if (typeof body.ipWhitelist === "string") {
    const entries = body.ipWhitelist.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200);
    for (const e of entries) {
      const [base, bits] = e.split("/");
      const okBase = /^\d{1,3}(\.\d{1,3}){3}$/.test(base ?? "") && base!.split(".").every((o) => Number(o) <= 255);
      const okBits = bits === undefined || (/^\d{1,2}$/.test(bits) && Number(bits) <= 32);
      if (!okBase || !okBits) return c.json({ error: `"${e}" is not a valid IPv4 or CIDR entry.` }, 400);
    }
    patch.ipWhitelist = entries.join(",");
  }
  if (typeof body.ipWhitelistEnabled === "boolean") patch.ipWhitelistEnabled = body.ipWhitelistEnabled ? 1 : 0;
  if (typeof body.registrationOpen === "boolean") patch.registrationOpen = body.registrationOpen ? 1 : 0;
  if (body.storageQuotaMb !== undefined) {
    const v = Number(body.storageQuotaMb);
    if (!Number.isFinite(v) || v < 0 || v > 16_777_216) return c.json({ error: "storageQuotaMb must be between 0 and 16777216 (16 TB)." }, 400);
    patch.storageQuotaMb = Math.round(v);
  }
  if (body.newPin !== undefined && body.pinEnabled !== false) {
    const np = String(body.newPin).trim();
    if (!PIN_RE.test(np)) return c.json({ error: "New PIN must be 4-10 digits." }, 400);
    patch.pinHash = await hashSecret(np);
    patch.pinEnc = encryptString(np);
  }
  if (typeof body.pinEnabled === "boolean") {
    if (body.pinEnabled) {
      // Turning the PIN on needs a PIN: the one sent now, or the one already stored.
      if (!patch.pinHash && !s.pinHash) return c.json({ error: "Choose a PIN (4-10 digits) to turn the instance PIN on." }, 400);
      patch.pinEnabled = 1;
    } else {
      patch.pinEnabled = 0;
      patch.pinHash = "";
      patch.pinEnc = "";
    }
  }
  updateSettings(patch);
  // Devices that registered while there was no PIN never passed it. Once the PIN is turned on,
  // the ones not yet signed in to an account must enter it like everyone else.
  let unpairedSignedOut = 0;
  if (patch.pinEnabled === 1 && !s.pinEnabled) {
    for (const row of db.select({ token: sessions.token }).from(sessions).where(isNull(sessions.userId)).all()) {
      revokeSession(row.token);
      unpairedSignedOut++;
    }
  }
  const pinNote = patch.pinEnabled === 0 ? ["pin turned off"] : patch.pinEnabled === 1 && !s.pinEnabled ? ["pin turned on"] : patch.pinHash ? ["pin"] : [];
  const changed = Object.keys(patch).filter((k) => k !== "pinHash" && k !== "pinEnc" && k !== "pinEnabled").concat(pinNote);
  audit(c, "settings.updated", true, `Instance settings updated: ${changed.join(", ") || "no changes"}`, {
    target: "instance settings",
    severity: pinNote.length ? "warn" : "info",
    meta: { changed, unpairedSignedOut },
  });
  publish({ scope: "settings", action: "updated" });
  const fresh = getSettings();
  return c.json({ ok: true, appName: fresh?.appName, maxUploadMb: fresh?.maxUploadMb, pinEnabled: fresh?.pinEnabled === 1 });
});

/** Account count for the login screen hint (no names - avoids user enumeration). */
authRoutes.get("/accounts/count", requireDevice, (c) => {
  const n = db.select({ n: sql<number>`count(*)` }).from(users).get()?.n ?? 0;
  return c.json({ count: n });
});
