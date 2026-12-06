import crypto from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import { db } from "../db";
import { groups, groupMembers, items } from "../db/schema";

/** Every account owns one "Default" group. Items uploaded without a group land there. */
export function ensureDefaultGroup(userId: string): string {
  const existing = db
    .select()
    .from(groups)
    .where(and(eq(groups.ownerId, userId), eq(groups.isDefault, 1)))
    .limit(1)
    .get();
  if (existing) return existing.id;
  const id = crypto.randomUUID();
  db.insert(groups)
    .values({ id, name: "Default", description: "Everything uploaded without another group", color: "#6366f1", ownerId: userId, isDefault: 1, createdAt: Date.now() })
    .run();
  db.insert(groupMembers).values({ groupId: id, userId, role: "owner", addedBy: userId, createdAt: Date.now() }).run();
  return id;
}

/** Groups the user owns or belongs to. */
export function groupIdsFor(userId: string): string[] {
  const owned = db.select({ id: groups.id }).from(groups).where(eq(groups.ownerId, userId)).all();
  const member = db.select({ id: groupMembers.groupId }).from(groupMembers).where(eq(groupMembers.userId, userId)).all();
  return [...new Set([...owned.map((r) => r.id), ...member.map((r) => r.id)])];
}

export function groupAccessSet(userId: string): Set<string> {
  return new Set(groupIdsFor(userId));
}

export function isGroupMember(groupId: string, userId: string): boolean {
  if (db.select({ id: groups.id }).from(groups).where(and(eq(groups.id, groupId), eq(groups.ownerId, userId))).limit(1).get()) return true;
  return !!db
    .select({ groupId: groupMembers.groupId })
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
    .limit(1)
    .get();
}

export function canManageGroup(groupId: string, userId: string): boolean {
  return !!db.select({ id: groups.id }).from(groups).where(and(eq(groups.id, groupId), eq(groups.ownerId, userId))).limit(1).get();
}

/** Validate a list of group ids against what this user can use. */
export function usableGroupIds(raw: unknown, userId: string): string[] {
  if (!Array.isArray(raw)) return [];
  const allowed = groupAccessSet(userId);
  return [...new Set(raw.filter((v): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) && allowed.has(v)))].slice(0, 200);
}

/**
 * Delete a (non-default) group. Each item in it goes back to its own uploader's
 * Default group, so members do not lose their things to the group owner's
 * private Default group. Items without a local uploader go to the group owner's.
 */
export function dissolveGroup(g: { id: string; ownerId: string }) {
  const fallback = ensureDefaultGroup(g.ownerId);
  const rows = db.select({ id: items.id, userId: items.userId }).from(items).where(eq(items.groupId, g.id)).all();
  const targets = new Map<string, string>();
  for (const r of rows) {
    const uid = r.userId ?? "";
    let dest = targets.get(uid);
    if (!dest) {
      dest = uid ? ensureDefaultGroup(uid) : fallback;
      targets.set(uid, dest);
    }
    db.update(items).set({ groupId: dest }).where(eq(items.id, r.id)).run();
  }
  db.delete(groupMembers).where(eq(groupMembers.groupId, g.id)).run();
  db.delete(groups).where(eq(groups.id, g.id)).run();
  return { moved: rows.length, fallback };
}
