import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { adminRoleMembers, adminRoles, users } from "../db/schema";
import { requireOwner } from "../lib/auth";
import { auditRequest } from "../lib/audit";
import { publish } from "../lib/events";
import { notify } from "../lib/notify";
import { PERMISSIONS, cleanPermissions, isMember, listRoles, newRoleId, roleMembers } from "../lib/permissions";
import type { AppEnv } from "../lib/net";

/**
 * Admin groups (superadmin only): named permission sets and their members.
 * Delegated admins can never edit these, so nobody can grant themselves more.
 */
export const roleRoutes = new Hono<AppEnv>();
roleRoutes.use("*", requireOwner);

const COLOR_RE = /^#[0-9a-f]{6}$/i;

const changed = (userId?: string) => {
  // Members' open tabs reload their permissions (nav, admin pages).
  publish({ scope: "settings", action: "roles", userId });
};

roleRoutes.get("/", (c) =>
  c.json({
    roles: listRoles(),
    permissions: Object.entries(PERMISSIONS).map(([key, v]) => ({ key, label: v.label, group: v.group })),
  }),
);

roleRoutes.post("/", async (c) => {
  const b = await c.req.json<{ name?: string; description?: string; color?: string; permissions?: string[] }>().catch(() => null);
  const name = String(b?.name ?? "").trim().slice(0, 40);
  if (!name) return c.json({ error: "Give the admin group a name." }, 400);
  if (db.select().from(adminRoles).all().some((r) => r.name.toLowerCase() === name.toLowerCase())) return c.json({ error: "An admin group with that name exists." }, 409);
  const row = {
    id: newRoleId(),
    name,
    description: String(b?.description ?? "").trim().slice(0, 200),
    color: COLOR_RE.test(String(b?.color)) ? String(b!.color) : "#6366f1",
    permissions: cleanPermissions(b?.permissions).join(","),
    builtin: 0,
    createdAt: Date.now(),
  };
  db.insert(adminRoles).values(row).run();
  auditRequest(c, "roles.created", true, `Created the admin group "${name}"`, { target: name, severity: "warn", meta: { permissions: row.permissions } });
  changed();
  return c.json({ ok: true, id: row.id }, 201);
});

roleRoutes.patch("/:id", async (c) => {
  const role = db.select().from(adminRoles).where(eq(adminRoles.id, c.req.param("id"))).get();
  if (!role) return c.json({ error: "Not found." }, 404);
  const b = await c.req.json<{ name?: string; description?: string; color?: string; permissions?: string[] }>().catch(() => null);
  const patch: Partial<typeof adminRoles.$inferInsert> = {};
  if (typeof b?.name === "string") {
    const name = b.name.trim().slice(0, 40);
    if (!name) return c.json({ error: "Name cannot be empty." }, 400);
    if (db.select().from(adminRoles).all().some((r) => r.id !== role.id && r.name.toLowerCase() === name.toLowerCase())) return c.json({ error: "An admin group with that name exists." }, 409);
    patch.name = name;
  }
  if (typeof b?.description === "string") patch.description = b.description.trim().slice(0, 200);
  if (typeof b?.color === "string" && COLOR_RE.test(b.color)) patch.color = b.color;
  if (Array.isArray(b?.permissions)) patch.permissions = cleanPermissions(b!.permissions).join(",");
  if (!Object.keys(patch).length) return c.json({ error: "Nothing to update." }, 400);
  db.update(adminRoles).set(patch).where(eq(adminRoles.id, role.id)).run();
  auditRequest(c, "roles.updated", true, `Updated the admin group "${patch.name ?? role.name}"`, {
    target: role.name,
    severity: "warn",
    meta: { fields: Object.keys(patch), permissions: patch.permissions ?? role.permissions },
  });
  changed();
  return c.json({ ok: true });
});

roleRoutes.delete("/:id", (c) => {
  const role = db.select().from(adminRoles).where(eq(adminRoles.id, c.req.param("id"))).get();
  if (!role) return c.json({ error: "Not found." }, 404);
  if (role.builtin) return c.json({ error: "Default admin groups cannot be deleted. Remove its permissions or members instead." }, 400);
  db.delete(adminRoleMembers).where(eq(adminRoleMembers.roleId, role.id)).run();
  db.delete(adminRoles).where(eq(adminRoles.id, role.id)).run();
  auditRequest(c, "roles.deleted", true, `Deleted the admin group "${role.name}"`, { target: role.name, severity: "warn" });
  changed();
  return c.json({ ok: true });
});

roleRoutes.get("/:id/members", (c) => {
  const role = db.select().from(adminRoles).where(eq(adminRoles.id, c.req.param("id"))).get();
  if (!role) return c.json({ error: "Not found." }, 404);
  return c.json({ members: roleMembers(role.id) });
});

roleRoutes.post("/:id/members", async (c) => {
  const role = db.select().from(adminRoles).where(eq(adminRoles.id, c.req.param("id"))).get();
  if (!role) return c.json({ error: "Not found." }, 404);
  const b = await c.req.json<{ userId?: string }>().catch(() => null);
  const u = db.select().from(users).where(eq(users.id, String(b?.userId ?? ""))).get();
  if (!u) return c.json({ error: "No such account." }, 404);
  if (u.role === "owner") return c.json({ error: "The superadmin already has every permission." }, 400);
  if (u.isBlocked) return c.json({ error: "Unblock the account first." }, 400);
  if (isMember(role.id, u.id)) return c.json({ ok: true });
  db.insert(adminRoleMembers).values({ roleId: role.id, userId: u.id, addedBy: c.get("session").user!.id, createdAt: Date.now() }).run();
  auditRequest(c, "roles.member-added", true, `Added ${u.name} to the admin group "${role.name}"`, { target: u.username ?? u.name, severity: "warn" });
  notify(u.id, "security.account", { title: `You were added to the admin group "${role.name}"`, body: "New admin pages are available in the sidebar.", link: "/admin" });
  changed(u.id);
  return c.json({ ok: true });
});

roleRoutes.delete("/:id/members/:userId", (c) => {
  const role = db.select().from(adminRoles).where(eq(adminRoles.id, c.req.param("id"))).get();
  if (!role) return c.json({ error: "Not found." }, 404);
  const userId = c.req.param("userId");
  const u = db.select().from(users).where(eq(users.id, userId)).get();
  db.delete(adminRoleMembers).where(and(eq(adminRoleMembers.roleId, role.id), eq(adminRoleMembers.userId, userId))).run();
  auditRequest(c, "roles.member-removed", true, `Removed ${u?.name ?? userId} from the admin group "${role.name}"`, { target: u?.username ?? userId, severity: "warn" });
  if (u) notify(u.id, "security.account", { title: `You were removed from the admin group "${role.name}"`, link: "/" });
  changed(userId);
  return c.json({ ok: true });
});
