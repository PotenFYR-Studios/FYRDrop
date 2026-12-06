import crypto from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { adminRoleMembers, adminRoles, kv, users } from "../db/schema";
import { sessionFromContext, type UserRow } from "./auth";

/**
 * Admin permissions.
 *
 * There is exactly one superadmin: the account with role "owner" (username
 * "admin" on a new instance). It holds every permission. Everybody else is a
 * normal user whose admin rights come from admin groups - named permission
 * sets the superadmin creates and fills. A few default groups are seeded so a
 * new instance can hand out rights without designing them first.
 *
 * Some things stay with the superadmin alone and are not grantable: managing
 * admin groups, the superadmin's own account, and instance-wide security
 * switches that could lock the superadmin out.
 */

export const PERMISSIONS = {
  "users.view": { label: "See every account", group: "People" },
  "users.manage": { label: "Edit, block, sign out and reset passwords of accounts", group: "People" },
  "devices.manage": { label: "See and sign out every device", group: "People" },
  "content.moderate": { label: "Open, edit and delete anyone's items", group: "Content" },
  "groups.manage": { label: "Manage and delete anyone's sharing groups", group: "Content" },
  "logs.view": { label: "Read the activity and security log", group: "Monitoring" },
  "storage.manage": { label: "Storage units, usage and cleanup", group: "Instance" },
  "settings.manage": { label: "Instance settings, PIN, mail, HTTPS and certificates", group: "Instance" },
  "backups.manage": { label: "Create, download and restore backups", group: "Instance" },
  "cluster.manage": { label: "Link and manage cluster nodes", group: "Instance" },
  "updates.manage": { label: "Install updates and restart the server", group: "Instance" },
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

const DEFAULT_ROLES: { key: string; name: string; description: string; color: string; permissions: Permission[] }[] = [
  {
    key: "administrators",
    name: "Administrators",
    description: "Full administration, except admin groups and the superadmin account.",
    color: "#f43f5e",
    permissions: ALL_PERMISSIONS,
  },
  {
    key: "user-managers",
    name: "User managers",
    description: "Look after accounts and devices.",
    color: "#6366f1",
    permissions: ["users.view", "users.manage", "devices.manage"],
  },
  {
    key: "moderators",
    name: "Moderators",
    description: "Keep shared content tidy.",
    color: "#22c55e",
    permissions: ["users.view", "content.moderate", "groups.manage", "logs.view"],
  },
  {
    key: "auditors",
    name: "Auditors",
    description: "Read-only view of people and the activity log.",
    color: "#f59e0b",
    permissions: ["users.view", "logs.view"],
  },
];

const SEED_KEY = "migr:admin-roles";

export function cleanPermissions(raw: unknown): Permission[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((p): p is Permission => typeof p === "string" && p in PERMISSIONS))];
}

const parse = (csv: string) => cleanPermissions(csv.split(",").map((s) => s.trim()));

/**
 * Seed the default admin groups once and enforce the single-superadmin rule:
 * an older instance may have more than one "owner"; the oldest keeps it and
 * the others become members of Administrators so nobody loses access.
 */
export function ensureAdminRoles() {
  const now = Date.now();
  if (!db.select().from(kv).where(eq(kv.key, SEED_KEY)).get()) {
    for (const r of DEFAULT_ROLES) {
      db.insert(adminRoles)
        .values({ id: `builtin-${r.key}`, name: r.name, description: r.description, color: r.color, permissions: r.permissions.join(","), builtin: 1, createdAt: now })
        .onConflictDoNothing()
        .run();
    }
    db.insert(kv).values({ key: SEED_KEY, value: "1" }).onConflictDoNothing().run();
  }
  const owners = db.select().from(users).where(eq(users.role, "owner")).orderBy(asc(users.createdAt)).all();
  if (owners.length > 1) {
    const admins = db.select().from(adminRoles).where(eq(adminRoles.id, "builtin-administrators")).get();
    for (const extra of owners.slice(1)) {
      db.update(users).set({ role: "user" }).where(eq(users.id, extra.id)).run();
      if (admins) db.insert(adminRoleMembers).values({ roleId: admins.id, userId: extra.id, addedBy: owners[0]!.id, createdAt: now }).onConflictDoNothing().run();
    }
  }
}

/** Every permission the account holds (the superadmin holds all). */
export function permissionsOf(user: Pick<UserRow, "id" | "role" | "isBlocked"> | null | undefined): Set<Permission> {
  if (!user || user.isBlocked) return new Set();
  if (user.role === "owner") return new Set(ALL_PERMISSIONS);
  const rows = db
    .select({ permissions: adminRoles.permissions })
    .from(adminRoleMembers)
    .innerJoin(adminRoles, eq(adminRoles.id, adminRoleMembers.roleId))
    .where(eq(adminRoleMembers.userId, user.id))
    .all();
  const out = new Set<Permission>();
  for (const r of rows) for (const p of parse(r.permissions)) out.add(p);
  return out;
}

const reqCache = new WeakMap<Request, Set<Permission>>();

/** Permissions of the signed-in account on this request (cached per request). API keys get none. */
export function perms(c: Context): Set<Permission> {
  const raw = c.req.raw;
  const hit = reqCache.get(raw);
  if (hit) return hit;
  const s = sessionFromContext(c);
  const out = !s || s.apiKey ? new Set<Permission>() : permissionsOf(s.user);
  reqCache.set(raw, out);
  return out;
}

export function can(c: Context, perm: Permission): boolean {
  return perms(c).has(perm);
}

export function isSuperadmin(c: Context): boolean {
  const s = sessionFromContext(c);
  return !!s?.user && !s.apiKey && s.user.role === "owner";
}

/** Whether this account has any admin right at all (shows the admin area). */
export function hasAnyPermission(user: Pick<UserRow, "id" | "role" | "isBlocked"> | null | undefined) {
  return permissionsOf(user).size > 0;
}

/**
 * Gate for routes mounted behind requireSession: the account must hold at
 * least one of the given permissions.
 */
export function requirePerm(...needed: Permission[]): MiddlewareHandler {
  return async (c, next) => {
    const p = perms(c);
    if (!needed.some((n) => p.has(n))) return c.json({ error: "You don't have permission to do that." }, 403);
    return next();
  };
}

/** Admin rights of other accounts may only be touched by someone who outranks them. */
export function canManageAccount(c: Context, target: Pick<UserRow, "id" | "role" | "isBlocked">): boolean {
  if (target.role === "owner") return false;
  if (isSuperadmin(c)) return true;
  // A delegated admin cannot act on another admin (no lateral escalation).
  return permissionsOf(target).size === 0;
}

export function rolesOfUsers(userIds: string[]): Map<string, { id: string; name: string; color: string }[]> {
  const out = new Map<string, { id: string; name: string; color: string }[]>();
  if (!userIds.length) return out;
  const rows = db
    .select({ userId: adminRoleMembers.userId, id: adminRoles.id, name: adminRoles.name, color: adminRoles.color })
    .from(adminRoleMembers)
    .innerJoin(adminRoles, eq(adminRoles.id, adminRoleMembers.roleId))
    .where(inArray(adminRoleMembers.userId, userIds.slice(0, 5000)))
    .all();
  for (const r of rows) {
    const list = out.get(r.userId) ?? [];
    list.push({ id: r.id, name: r.name, color: r.color });
    out.set(r.userId, list);
  }
  return out;
}

export function listRoles() {
  const counts = new Map(
    db
      .select({ roleId: adminRoleMembers.roleId, n: sql<number>`count(*)` })
      .from(adminRoleMembers)
      .groupBy(adminRoleMembers.roleId)
      .all()
      .map((r) => [r.roleId, r.n]),
  );
  return db
    .select()
    .from(adminRoles)
    .all()
    .map((r) => ({ ...r, builtin: r.builtin === 1, permissions: parse(r.permissions), memberCount: counts.get(r.id) ?? 0 }))
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}

export function roleMembers(roleId: string) {
  return db
    .select({ id: users.id, username: users.username, name: users.name, avatar: users.avatar, color: users.color, addedAt: adminRoleMembers.createdAt })
    .from(adminRoleMembers)
    .innerJoin(users, eq(users.id, adminRoleMembers.userId))
    .where(eq(adminRoleMembers.roleId, roleId))
    .all();
}

export function newRoleId() {
  return crypto.randomUUID();
}

export function removeUserFromRoles(userId: string) {
  db.delete(adminRoleMembers).where(eq(adminRoleMembers.userId, userId)).run();
}

export function isMember(roleId: string, userId: string) {
  return !!db.select().from(adminRoleMembers).where(and(eq(adminRoleMembers.roleId, roleId), eq(adminRoleMembers.userId, userId))).get();
}
