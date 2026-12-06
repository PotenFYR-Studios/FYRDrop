import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { db, dirs } from "../db";
import { items, shareLinks, userPins, clusterNodes, groups, groupMembers, uploads as uploadsTable } from "../db/schema";
import { makeThumbnail, makeThumbnailFromBuffer, deleteThumb, thumbPath } from "../lib/thumbs";
import { storedFileName } from "../lib/files";
import { requireSession, type SessionCtx } from "../lib/auth";
import { publish } from "../lib/events";
import { encryptString, decryptString, encryptPartsToFile, decryptedWebStream, readDecrypted } from "../lib/crypto";
import { writeStoredFile, pathForRef, deleteStoredFile, unitDirForWrite, makeRef, storageRefusal, markUsageDirty } from "../lib/storage";
import { maxUploadBytes, getSettings } from "../lib/settings";
import { userStorageBytes } from "../lib/storage";
import { userContentHeaders, ITEM_TYPES } from "../lib/content";
import { hashSecret, PIN_RE } from "../lib/secrets";
import { auditRequest } from "../lib/audit";
import { ensureDefaultGroup, groupAccessSet, isGroupMember } from "../lib/groups";
import { getIdentity, signRequest, seal, open } from "../lib/cluster";
import { notify } from "../lib/notify";
import { emit, itemPayload } from "../lib/webhooks";
import { deleteShareEvents, shareStats, shareTotals } from "../lib/share-stats";
import { zipStream, zipFits, safeZipNames, ZIP_MAX_ENTRIES, type ZipEntry } from "../lib/zip";
import { contentDisposition } from "../lib/content";
import type { AppEnv } from "../lib/net";
import { permissionsOf } from "../lib/permissions";

export const itemRoutes = new Hono<AppEnv>();

type Item = typeof items.$inferSelect;
type Scope = "everyone" | "selected" | "group" | "private";

itemRoutes.use("*", requireSession);

/** Multipart uploads are buffered by the runtime, so keep them small; big files go chunked. */
export const MULTIPART_MAX = 48 * 1024 * 1024;

/* ------------------------------ Access model ------------------------------ */

const ids = (v: string | null | undefined) => (v ? v.split(",").filter(Boolean) : []);

/** Group ids for the session user, cached per session object (one query per request). */
const groupCache = new WeakMap<object, Set<string>>();
function sessionGroups(session: SessionCtx): Set<string> {
  if (!session.user) return new Set();
  let set = groupCache.get(session);
  if (!set) {
    set = groupAccessSet(session.user.id);
    groupCache.set(session, set);
  }
  return set;
}

const modCache = new WeakMap<SessionCtx, boolean>();
/** The superadmin and admins with content.moderate may act on every item. */
function moderates(session: SessionCtx): boolean {
  if (!session.user) return false;
  let v = modCache.get(session);
  if (v === undefined) {
    v = permissionsOf(session.user).has("content.moderate");
    modCache.set(session, v);
  }
  return v;
}

/** Read gate: moderators see everything; uploaders keep their own; others need everyone/selected/group. */
function visibleTo(row: Item, session: SessionCtx) {
  const user = session.user;
  if (!user) return false;
  // Copies kept for another node are storage, not content.
  if (row.replicaOf) return false;
  if (moderates(session) || row.userId === user.id) return true;
  if (row.audience === "everyone") return true;
  if (row.audience === "selected") return ids(row.audienceUsers).includes(user.id);
  if (row.audience === "group") {
    const mine = sessionGroups(session);
    return ids(row.audienceGroups).some((g) => mine.has(g));
  }
  return false;
}

function allowedBy(scope: string, list: string, groupList: string, row: Item, session: SessionCtx) {
  const user = session.user;
  if (!user) return false;
  if (moderates(session) || row.userId === user.id) return true;
  // Write/delete never exceed read: you cannot change what you cannot see.
  if (!visibleTo(row, session)) return false;
  if (scope === "everyone") return true;
  if (scope === "selected") return ids(list).includes(user.id);
  if (scope === "group") {
    const mine = sessionGroups(session);
    return ids(groupList).some((g) => mine.has(g));
  }
  return false;
}

const canWrite = (row: Item, s: SessionCtx) => allowedBy(row.writeAccess, row.writeUsers, row.writeGroups, row, s);
const canDelete = (row: Item, s: SessionCtx) => allowedBy(row.deleteAccess, row.deleteUsers, row.deleteGroups, row, s);
const canManage = (row: Item, s: SessionCtx) => moderates(s) || (!!row.userId && row.userId === s.user?.id);

const SCOPES = new Set(["everyone", "selected", "group", "private"]);
const normScope = (v: unknown, fallback: Scope): Scope => (typeof v === "string" && SCOPES.has(v) ? (v as Scope) : fallback);
const normIds = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 500).join(",") : "";
const PRINCIPAL_RE = /^(?:[0-9a-f]{16,64}:)?[0-9a-f-]{36}$/i;
const normPrincipals = (v: unknown) =>
  Array.isArray(v)
    ? [...new Set(v.filter((x): x is string => typeof x === "string" && PRINCIPAL_RE.test(x)))].slice(0, 500).join(",")
    : "";
const normGroupIds = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 200).join(",") : "";
export const cleanCategory = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 60) : "");
export const cleanLabels = (v: unknown) => {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return [...new Set(list.map((x) => String(x).trim().toLowerCase()).filter(Boolean).map((x) => x.slice(0, 30)))].slice(0, 12).join(",");
};

/**
 * Parse an access spec. New items default to "everyone can read, only the
 * uploader (and owner) can edit/delete" - safer than the old everyone/everyone/everyone.
 */
function parseAccess(body: any, opts: { defaultGroupId?: string } = {}) {
  const fallbackRead: Scope = opts.defaultGroupId ? "group" : "everyone";
  const read = normScope(body?.read?.scope ?? body?.audience, fallbackRead);
  const write = normScope(body?.write?.scope, "private");
  const del = normScope(body?.delete?.scope, "private");
  const readGroups = read === "group" ? normGroupIds(body?.read?.groupIds ?? (opts.defaultGroupId ? [opts.defaultGroupId] : [])) : "";
  return {
    audience: read,
    audienceUsers: read === "selected" ? normPrincipals(body?.read?.userIds ?? body?.audienceUserIds) : "",
    audienceGroups: readGroups,
    writeAccess: write,
    writeUsers: write === "selected" ? normPrincipals(body?.write?.userIds) : "",
    writeGroups: write === "group" ? normGroupIds(body?.write?.groupIds) : "",
    deleteAccess: del,
    deleteUsers: del === "selected" ? normPrincipals(body?.delete?.userIds) : "",
    deleteGroups: del === "group" ? normGroupIds(body?.delete?.groupIds) : "",
  };
}

/* --------------------------------- Bundles -------------------------------- */

const BATCH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const cleanBatchName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120) : "");

/**
 * Things added in one go carry the same bundle id, chosen by the client. An id
 * that already belongs to another account is ignored, so nobody can slip
 * items into someone else's bundle.
 */
function cleanBatchId(v: unknown, userId: string): string {
  if (typeof v !== "string" || !BATCH_RE.test(v)) return "";
  const id = v.toLowerCase();
  const other = db.select({ userId: items.userId }).from(items).where(eq(items.batchId, id)).limit(1).get();
  return other && other.userId !== userId ? "" : id;
}

function expiryFrom(days: unknown): number | null {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return null;
  return Date.now() + Math.min(d, 3650) * 86_400_000;
}

function pinnedSet(userId: string | undefined) {
  if (!userId) return new Set<string>();
  return new Set(db.select({ id: userPins.itemId }).from(userPins).where(eq(userPins.userId, userId)).all().map((r) => r.id));
}

function serialize(row: Item, session: SessionCtx, opts: { withContent?: boolean; pins?: Set<string> } = {}) {
  const { content, storedName, clusterOrigin, pinned: _legacy, ...rest } = row;
  const plain = opts.withContent && content ? decryptString(content) : null;
  const pins = opts.pins ?? pinnedSet(session.user?.id);
  return {
    ...rest,
    pinned: pins.has(row.id) ? 1 : 0,
    hasContent: content != null,
    preview: plain != null ? (row.type === "url" ? plain : plain.slice(0, 240)) : undefined,
    canWrite: canWrite(row, session),
    canDelete: canDelete(row, session),
    canManage: canManage(row, session),
  };
}

function load(id: string) {
  const row = db.select().from(items).where(eq(items.id, id)).limit(1).get();
  if (!row || row.deletedAt || (row.expiresAt && row.expiresAt <= Date.now())) return null;
  return row;
}

function baseRow(c: Context, partial: Partial<Item> & Pick<Item, "type" | "name" | "mime" | "size">): Item {
  const s = c.get("session") as SessionCtx;
  return {
    id: crypto.randomUUID(),
    storedName: null,
    thumbName: null,
    content: null,
    uploadedBy: s.user?.name ?? s.deviceName,
    userId: s.user?.id ?? null,
    clusterOrigin: null,
    replicaOf: null,
    groupId: "",
    category: "",
    labels: "",
    batchId: "",
    batchName: "",
    audience: "everyone",
    audienceUsers: "",
    audienceGroups: "",
    writeAccess: "private",
    writeUsers: "",
    writeGroups: "",
    deleteAccess: "private",
    deleteUsers: "",
    deleteGroups: "",
    pinned: 0,
    downloads: 0,
    deletedAt: null,
    createdAt: Date.now(),
    expiresAt: null,
    ...partial,
  };
}

/** Tell local accounts that were just given read access by name. */
function notifyShared(rows: Item[], session: SessionCtx, before = "") {
  const prev = new Set(ids(before));
  const byUser = new Map<string, Item[]>();
  for (const row of rows) {
    if (row.audience !== "selected") continue;
    for (const uid of ids(row.audienceUsers)) {
      // Remote principals ("<node>:<uuid>") are told by their own instance.
      if (uid.includes(":") || prev.has(uid) || uid === session.user?.id) continue;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid)!.push(row);
    }
  }
  const who = session.user?.name ?? session.deviceName;
  for (const [uid, list] of byUser) {
    const first = list[0]!;
    const link = first.type === "text" ? "/notepad" : first.type === "url" ? "/links" : first.type === "image" ? "/gallery" : "/files";
    notify(uid, "item.shared", {
      title: list.length === 1 ? `${who} shared "${first.name}" with you` : `${who} shared ${list.length} items with you`,
      body: list.slice(0, 10).map((r) => r.name).join("\n"),
      link,
    });
  }
}

/* --------------------------------- Listing -------------------------------- */

/** List items (optionally ?type=file|text|image|url). Expired ones are hidden. */
itemRoutes.get("/", (c) => {
  const type = c.req.query("type");
  if (type && !ITEM_TYPES.has(type)) return c.json({ error: "Unknown type." }, 400);
  const now = Date.now();
  const live = and(isNull(items.deletedAt), or(isNull(items.expiresAt), gt(items.expiresAt, now)));
  const rows = db
    .select()
    .from(items)
    .where(type ? and(eq(items.type, type), live) : live)
    .orderBy(sql`${items.createdAt} desc`)
    .all();
  const session = c.get("session");
  const pins = pinnedSet(session.user?.id);
  const group = c.req.query("group") ?? "";
  const category = c.req.query("category") ?? "";
  const label = (c.req.query("label") ?? "").toLowerCase();
  const filtered = rows.filter((r) => {
    if (!visibleTo(r, session)) return false;
    if (group && r.groupId !== group) return false;
    if (category && r.category !== category) return false;
    if (label && !ids(r.labels.replace(/,/g, ",")).map((x) => x.toLowerCase()).includes(label)) return false;
    return true;
  });
  return c.json({
    items: filtered.map((r) => serialize(r, session, { withContent: r.type === "text" || r.type === "url", pins })),
  });
});

/** Global search across everything the caller can read. */
itemRoutes.get("/search", (c) => {
  const session = c.get("session");
  const me = session.user;
  if (!me) return c.json({ error: "Sign in first." }, 401);
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 80);
  if (q.length < 2) return c.json({ items: [], groups: [] });
  const now = Date.now();
  const rows = db
    .select()
    .from(items)
    .where(and(isNull(items.deletedAt), or(isNull(items.expiresAt), gt(items.expiresAt, now))))
    .all();
  const hits: any[] = [];
  for (const r of rows) {
    if (!visibleTo(r, session)) continue;
    let match = [r.name, r.category, r.labels].some((v) => v && v.toLowerCase().includes(q));
    if (!match && (r.type === "text" || r.type === "url") && r.content) {
      try {
        match = decryptString(r.content).toLowerCase().includes(q);
      } catch {
        match = false;
      }
    }
    if (match) hits.push({ id: r.id, name: r.name, type: r.type, mime: r.mime, category: r.category, labels: r.labels, groupId: r.groupId });
    if (hits.length >= 40) break;
  }
  const groupRows = db
    .select()
    .from(groups)
    .all()
    .filter((g) => g.name.toLowerCase().includes(q) && (g.ownerId === me.id || !!db.select().from(groupMembers).where(and(eq(groupMembers.groupId, g.id), eq(groupMembers.userId, me.id))).limit(1).get()))
    .slice(0, 10)
    .map((g) => ({ id: g.id, name: g.name }));
  return c.json({ items: hits, groups: groupRows });
});

/** The signed-in user's quick links. */
itemRoutes.get("/pinned/all", (c) => {
  const session = c.get("session");
  const pins = pinnedSet(session.user?.id);
  if (pins.size === 0) return c.json({ items: [] });
  const now = Date.now();
  const rows = db
    .select()
    .from(items)
    .where(and(inArray(items.id, [...pins]), isNull(items.deletedAt), or(isNull(items.expiresAt), gt(items.expiresAt, now))))
    .orderBy(sql`${items.createdAt} desc`)
    .all();
  return c.json({ items: rows.filter((r) => visibleTo(r, session)).map((r) => serialize(r, session, { withContent: true, pins })) });
});

/* --------------------------------- Uploads -------------------------------- */

function parseFormAccess(form: FormData, defaultGroupId: string) {
  const raw = form.get("access");
  if (typeof raw === "string" && raw.length < 64_000) {
    try {
      return parseAccess(JSON.parse(raw), { defaultGroupId });
    } catch {
      /* fall through */
    }
  }
  return parseAccess(
    { audience: form.get("audience"), audienceUserIds: String(form.get("audienceUserIds") ?? "").split(",").filter(Boolean) },
    { defaultGroupId },
  );
}

/** Small uploads (multipart). Images get gallery thumbnails. */
itemRoutes.post(
  "/upload",
  bodyLimit({ maxSize: MULTIPART_MAX, onError: (c) => c.json({ error: "Upload too large for a single request - the client should use chunked upload." }, 413) }),
  async (c) => {
    const limit = maxUploadBytes();
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ error: "Invalid upload." }, 400);
    const files = form.getAll("files").filter((f): f is File => f instanceof File).slice(0, 50);
    if (files.length === 0) return c.json({ error: "No files provided." }, 400);
    // Check every file first: one oversized file must not leave the others half-stored.
    const tooBig = files.find((f) => f.size > limit);
    if (tooBig) return c.json({ error: `"${tooBig.name}" exceeds the ${Math.round(limit / 1024 / 1024)} MB limit.` }, 413);
    const total = files.reduce((n, f) => n + f.size, 0);
    const account = c.get("session").user;
    if (account?.quotaMb && userStorageBytes(account.id) + pendingUploadBytes(account.id) + total > account.quotaMb * 1024 * 1024) {
      return c.json({ error: "Your personal storage quota is full. Delete something or ask the owner to raise it." }, 507);
    }
    const refusal = storageRefusal(total);
    if (refusal) return c.json({ error: refusal }, 507);
    const expiresAt = expiryFrom(form.get("expiresDays"));
    const session = c.get("session");
    const userId = session.user!.id;
    const wanted = String(form.get("groupId") ?? "");
    const groupId = wanted && isGroupMember(wanted, userId) ? wanted : ensureDefaultGroup(userId);
    const access = parseFormAccess(form, groupId);
    const category = cleanCategory(form.get("category"));
    const labels = cleanLabels(form.get("labels"));
    const batchId = cleanBatchId(form.get("batchId"), userId);
    const batchName = batchId ? cleanBatchName(form.get("batchName")) : "";

    const created: Item[] = [];
    for (const file of files) {
      const name = (file.name || "file").slice(0, 200);
      const storedName = storedFileName(name);
      const buf = Buffer.from(await file.arrayBuffer());
      const { ref } = writeStoredFile(storedName, buf);
      const mime = (file.type || "application/octet-stream").slice(0, 100);
      const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
      const thumbName = isImage ? await makeThumbnailFromBuffer(buf, storedName) : null;
      const row = baseRow(c, {
        type: isImage ? "image" : "file",
        name,
        mime,
        size: buf.byteLength,
        storedName: ref,
        thumbName,
        expiresAt,
        groupId,
        category,
        labels,
        batchId,
        batchName,
        ...access,
      });
      db.insert(items).values(row).run();
      created.push(row);
    }
    publish({ scope: "items", action: "created" });
    notifyShared(created, session);
    for (const r of created) emit(r.userId, "item.created", { item: itemPayload(r) });
    auditRequest(c, "item.upload", true, `Uploaded ${created.length} file(s)`, {
      target: created.map((r) => r.name).join(", ").slice(0, 160),
      meta: { count: created.length, bytes: created.reduce((n, r) => n + r.size, 0) },
    });
    const pins = pinnedSet(session.user?.id);
    return c.json({ items: created.map((r) => serialize(r, session, { pins })) }, 201);
  },
);

/* --- Chunked upload for huge files ---------------------------------------
 * POST /upload/begin  {name,size,mime,chunkSize,access} -> {uploadId, chunkSize, chunkCount}
 * PUT  /upload/chunk/:uploadId/:index (raw bytes, streamed to disk)
 * POST /upload/finish {uploadId, expiresDays}
 * POST /upload/abort  {uploadId}
 * Uploads are bound to the account that started them and expire after 6 h idle.
 */

type Upload = {
  name: string;
  mime: string;
  size: number;
  chunkSize: number;
  total: number;
  received: Set<number>;
  lastActivity: number;
  createdAt: number;
  userId: string;
  fingerprint: string;
  access: ReturnType<typeof parseAccess>;
  groupId: string;
  category: string;
  labels: string;
  batchId: string;
  batchName: string;
  finishing: boolean;
};
const activeUploads = new Map<string, Upload>();
/** Unfinished uploads are kept for 7 days of inactivity so a closed tab or a reboot can resume them. */
const UPLOAD_IDLE_MS = 7 * 24 * 60 * 60_000;
const MAX_UPLOADS_PER_USER = 12;
const partPath = (id: string, i: number) => path.join(dirs.tmp, `${id}.${i}.part`);
const UUID_RE = /^[0-9a-f-]{36}$/i;
let uploadsLoaded = false;

/** Rebuild the in-memory table from the database and the part files on disk (after a restart). */
function loadUploads() {
  if (uploadsLoaded) return;
  uploadsLoaded = true;
  for (const r of db.select().from(uploadsTable).all()) {
    const total = Math.ceil(r.size / r.chunkSize);
    const received = new Set<number>();
    for (let i = 0; i < total; i++) {
      const expected = i === total - 1 ? r.size - i * r.chunkSize : r.chunkSize;
      try {
        if (fs.statSync(partPath(r.id, i)).size === expected) received.add(i);
      } catch {
        /* not uploaded yet */
      }
    }
    let meta: any = {};
    try {
      meta = JSON.parse(r.meta);
    } catch {
      /* corrupt meta -> defaults */
    }
    activeUploads.set(r.id, {
      name: r.name,
      mime: r.mime,
      size: r.size,
      chunkSize: r.chunkSize,
      total,
      received,
      lastActivity: r.lastActivity,
      createdAt: r.createdAt,
      userId: r.userId,
      fingerprint: r.fingerprint,
      access: meta.access ?? parseAccess({}, { defaultGroupId: meta.groupId ?? "" }),
      groupId: meta.groupId ?? "",
      category: meta.category ?? "",
      labels: meta.labels ?? "",
      batchId: typeof meta.batchId === "string" ? meta.batchId : "",
      batchName: typeof meta.batchName === "string" ? meta.batchName : "",
      finishing: false,
    });
  }
}

/** Bytes reserved by this account's unfinished chunked uploads (optionally leaving one out). */
function pendingUploadBytes(userId: string, except?: string) {
  loadUploads();
  let n = 0;
  for (const [id, u] of activeUploads) if (u.userId === userId && id !== except) n += u.size;
  return n;
}

/** Forget every unfinished upload of an account (used when the account is deleted). */
export function dropUploadsOf(userId: string) {
  loadUploads();
  for (const [id, u] of [...activeUploads]) if (u.userId === userId) dropUpload(id);
  db.delete(uploadsTable).where(eq(uploadsTable.userId, userId)).run();
}

function dropUpload(id: string) {
  const u = activeUploads.get(id);
  activeUploads.delete(id);
  touchThrottle.delete(id);
  db.delete(uploadsTable).where(eq(uploadsTable.id, id)).run();
  if (!u) return;
  for (let i = 0; i < u.total; i++) fs.rmSync(partPath(id, i), { force: true });
}

const touchThrottle = new Map<string, number>();
function touchUpload(id: string, u: Upload) {
  u.lastActivity = Date.now();
  // One DB write per upload per 30 s is plenty for the idle sweep.
  if (u.lastActivity - (touchThrottle.get(id) ?? 0) < 30_000) return;
  touchThrottle.set(id, u.lastActivity);
  db.update(uploadsTable).set({ lastActivity: u.lastActivity }).where(eq(uploadsTable.id, id)).run();
}

/** Called by the maintenance timer: forget idle uploads and their temp parts. */
export function sweepUploads() {
  loadUploads();
  const now = Date.now();
  for (const [id, u] of activeUploads) if (!u.finishing && now - u.lastActivity > UPLOAD_IDLE_MS) dropUpload(id);
  // Parts that belong to no known upload (crash mid-abort, deleted row) go after a day.
  try {
    for (const f of fs.readdirSync(dirs.tmp)) {
      const id = f.split(".")[0]!;
      if (activeUploads.has(id)) continue;
      const p = path.join(dirs.tmp, f);
      try {
        if (now - fs.statSync(p).mtimeMs > 24 * 60 * 60_000) fs.rmSync(p, { force: true });
      } catch {
        /* gone */
      }
    }
  } catch {
    /* tmp missing */
  }
}

function ownUpload(c: Context): [string, Upload] | null {
  loadUploads();
  const id = String(c.req.param("uploadId") ?? "");
  const u = activeUploads.get(id);
  if (!u || u.userId !== (c.get("session") as SessionCtx).user?.id) return null;
  return [id, u];
}

function describeUpload(id: string, u: Upload) {
  const received = [...u.received].sort((a, b) => a - b);
  return {
    uploadId: id,
    name: u.name,
    mime: u.mime,
    size: u.size,
    fingerprint: u.fingerprint,
    chunkSize: u.chunkSize,
    chunkCount: u.total,
    received,
    receivedBytes: received.reduce((n, i) => n + (i === u.total - 1 ? u.size - i * u.chunkSize : u.chunkSize), 0),
    createdAt: u.createdAt,
    lastActivity: u.lastActivity,
    finishing: u.finishing,
  };
}

/** Unfinished uploads of the signed-in account, so the UI can offer to resume them after a reload. */
itemRoutes.get("/upload/pending", (c) => {
  loadUploads();
  const me = c.get("session").user!.id;
  const list = [...activeUploads].filter(([, u]) => u.userId === me).map(([id, u]) => describeUpload(id, u));
  list.sort((a, b) => b.lastActivity - a.lastActivity);
  return c.json({ uploads: list });
});

itemRoutes.get("/upload/status/:uploadId", (c) => {
  const found = ownUpload(c);
  if (!found) return c.json({ error: "Unknown uploadId." }, 404);
  return c.json(describeUpload(found[0], found[1]));
});

itemRoutes.post("/upload/begin", async (c) => {
  loadUploads();
  const limit = maxUploadBytes();
  const body = await c.req.json<any>().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim().slice(0, 200) : "";
  const size = Number(body?.size ?? 0);
  if (!name || !Number.isSafeInteger(size) || size <= 0) return c.json({ error: "name and size are required." }, 400);
  if (size > limit) return c.json({ error: `File exceeds the configured limit of ${Math.round(limit / 1024 / 1024)} MB.` }, 413);
  const userId = c.get("session").user!.id;
  const fingerprint = typeof body?.fingerprint === "string" ? body.fingerprint.slice(0, 400) : "";
  const resumeId = typeof body?.resumeId === "string" && UUID_RE.test(body.resumeId) ? body.resumeId : "";

  // Resume: an explicit uploadId, or the same file (fingerprint) started earlier by this account.
  let existing: [string, Upload] | undefined;
  if (resumeId) {
    const u = activeUploads.get(resumeId);
    if (u && u.userId === userId) existing = [resumeId, u];
    else return c.json({ error: "That unfinished upload no longer exists - start it again." }, 404);
  }
  if (!existing && fingerprint) existing = [...activeUploads].find(([, u]) => u.userId === userId && u.fingerprint === fingerprint && !u.finishing);
  if (existing) {
    const [id, u] = existing;
    if (u.size !== size || u.name !== name) {
      if (resumeId) return c.json({ error: "That is not the same file - pick the original file to resume." }, 409);
    } else if (u.finishing) {
      return c.json({ error: "This upload is already being finalised." }, 409);
    } else {
      if (fingerprint && !u.fingerprint) u.fingerprint = fingerprint;
      touchUpload(id, u);
      return c.json({ ...describeUpload(id, u), resumed: true });
    }
  }

  const refusal = storageRefusal(size);
  if (refusal) return c.json({ error: refusal }, 507);
  const me = c.get("session").user!;
  // Unfinished uploads count too, or several parallel uploads could each pass the check.
  if (me.quotaMb && userStorageBytes(me.id) + pendingUploadBytes(me.id) + size > me.quotaMb * 1024 * 1024) {
    return c.json({ error: "Your personal storage quota is full. Delete something or ask the owner to raise it." }, 507);
  }
  let mine = 0;
  for (const u of activeUploads.values()) if (u.userId === userId) mine++;
  if (mine >= MAX_UPLOADS_PER_USER) return c.json({ error: "Too many unfinished uploads - resume or discard one first." }, 429);
  const chunkSize = Math.min(Math.max(Number(body?.chunkSize) || 8 * 1024 * 1024, 1024 * 1024), 32 * 1024 * 1024);
  const uploadId = crypto.randomUUID();
  const wanted = typeof body?.groupId === "string" ? body.groupId : "";
  const groupId = wanted && isGroupMember(wanted, userId) ? wanted : ensureDefaultGroup(userId);
  const now = Date.now();
  const batchId = cleanBatchId(body?.batchId, userId);
  const upload: Upload = {
    name,
    mime: typeof body?.mime === "string" && body.mime ? body.mime.slice(0, 100) : "application/octet-stream",
    size,
    chunkSize,
    total: Math.ceil(size / chunkSize),
    received: new Set(),
    lastActivity: now,
    createdAt: now,
    userId,
    fingerprint,
    access: parseAccess(body?.access ?? body, { defaultGroupId: groupId }),
    groupId,
    category: cleanCategory(body?.category),
    labels: cleanLabels(body?.labels),
    batchId,
    batchName: batchId ? cleanBatchName(body?.batchName) : "",
    finishing: false,
  };
  db.insert(uploadsTable)
    .values({
      id: uploadId,
      userId,
      name: upload.name,
      mime: upload.mime,
      size,
      chunkSize,
      fingerprint,
      meta: JSON.stringify({ access: upload.access, groupId, category: upload.category, labels: upload.labels, batchId: upload.batchId, batchName: upload.batchName }),
      createdAt: now,
      lastActivity: now,
    })
    .run();
  activeUploads.set(uploadId, upload);
  return c.json({ ...describeUpload(uploadId, upload), resumed: false }, 201);
});

itemRoutes.put(
  "/upload/chunk/:uploadId/:index",
  bodyLimit({ maxSize: 32 * 1024 * 1024 + 1024, onError: (c) => c.json({ error: "Chunk too large." }, 413) }),
  async (c) => {
    const found = ownUpload(c);
    if (!found) return c.json({ error: "Unknown uploadId - restart the upload." }, 404);
    const [id, upload] = found;
    if (upload.finishing) return c.json({ error: "Upload is being finalised." }, 409);
    const index = Number(c.req.param("index"));
    if (!Number.isInteger(index) || index < 0 || index >= upload.total) return c.json({ error: "Invalid chunk index." }, 400);
    const expected = index === upload.total - 1 ? upload.size - index * upload.chunkSize : upload.chunkSize;
    const declared = Number(c.req.header("content-length") ?? expected);
    if (declared !== expected) return c.json({ error: `Chunk ${index}: expected ${expected} bytes.` }, 400);
    // Stream straight to disk - never hold the chunk in memory. Write to a temp
    // name and rename so a retried/parallel chunk can't leave a torn file.
    const tmp = `${partPath(id, index)}.${crypto.randomBytes(4).toString("hex")}`;
    const written = await Bun.write(tmp, new Response(c.req.raw.body));
    if (written !== expected) {
      fs.rmSync(tmp, { force: true });
      return c.json({ error: `Chunk ${index}: expected ${expected} bytes, got ${written}.` }, 400);
    }
    fs.renameSync(tmp, partPath(id, index));
    upload.received.add(index);
    touchUpload(id, upload);
    return c.json({ ok: true, received: upload.received.size, of: upload.total });
  },
);

itemRoutes.post("/upload/abort", async (c) => {
  loadUploads();
  const body = await c.req.json<{ uploadId?: string }>().catch(() => null);
  const u = activeUploads.get(body?.uploadId ?? "");
  if (u && u.userId === c.get("session").user?.id && !u.finishing) dropUpload(body!.uploadId!);
  return c.json({ ok: true });
});

itemRoutes.post("/upload/finish", async (c) => {
  loadUploads();
  const body = await c.req.json<{ uploadId?: string; expiresDays?: number }>().catch(() => null);
  const uploadId = body?.uploadId ?? "";
  const upload = activeUploads.get(uploadId);
  if (!upload || upload.userId !== c.get("session").user?.id) return c.json({ error: "Unknown uploadId." }, 404);
  // A double-click / retry must not assemble the same upload twice.
  if (upload.finishing) return c.json({ error: "Upload is already being finalised." }, 409);
  upload.finishing = true;

  const parts = Array.from({ length: upload.total }, (_, i) => partPath(uploadId, i));
  const missing = parts.map((p, i) => (fs.existsSync(p) ? -1 : i)).filter((i) => i >= 0);
  if (missing.length > 0) {
    upload.finishing = false;
    return c.json({ error: `Missing chunks: ${missing.slice(0, 20).join(", ")}` }, 400);
  }
  // Space may have run out while the chunks were arriving.
  const account = c.get("session").user!;
  if (account.quotaMb && userStorageBytes(account.id) + upload.size > account.quotaMb * 1024 * 1024) {
    upload.finishing = false;
    return c.json({ error: "Your personal storage quota is full. Delete something or ask the owner to raise it." }, 507);
  }
  const storedName = storedFileName(upload.name);
  const unit = unitDirForWrite(upload.size);
  const ref = makeRef(unit.id, storedName);
  const target = path.join(unit.dir, storedName);
  let plainSize = 0;
  try {
    fs.mkdirSync(unit.dir, { recursive: true });
    plainSize = await encryptPartsToFile(parts, target);
  } catch (err) {
    fs.rmSync(target, { force: true });
    upload.finishing = false;
    console.error("[upload] assembly failed:", err);
    // Keep the parts so the client can retry the finish step.
    return c.json({ error: "Could not store the file. Try finishing the upload again." }, 500);
  }
  dropUpload(uploadId);
  markUsageDirty();
  if (plainSize !== upload.size) {
    fs.rmSync(target, { force: true });
    return c.json({ error: `Size mismatch after assembly (${plainSize} != ${upload.size}).` }, 400);
  }
  const isImage = upload.mime.startsWith("image/") && upload.mime !== "image/svg+xml";
  const thumbName = isImage ? await makeThumbnail(ref, upload.mime, upload.size) : null;
  const row = baseRow(c, {
    type: isImage ? "image" : "file",
    name: upload.name,
    mime: upload.mime,
    size: upload.size,
    storedName: ref,
    thumbName,
    userId: upload.userId,
    groupId: upload.groupId,
    category: upload.category,
    labels: upload.labels,
    batchId: upload.batchId,
    batchName: upload.batchName,
    expiresAt: expiryFrom(body?.expiresDays),
    ...upload.access,
  });
  db.insert(items).values(row).run();
  publish({ scope: "items", action: "created" });
  notifyShared([row], c.get("session"));
  emit(row.userId, "item.created", { item: itemPayload(row) });
  auditRequest(c, "item.upload", true, `Uploaded ${row.name} in ${upload.total} chunk(s)`, {
    target: row.name,
    meta: { size: row.size, chunks: upload.total, chunked: true },
  });
  return c.json({ item: serialize(row, c.get("session")) }, 201);
});

/* ------------------------------ Notes & links ----------------------------- */

itemRoutes.post("/text", async (c) => {
  const body = await c.req.json<any>().catch(() => null);
  const content = typeof body?.content === "string" ? body.content : "";
  if (!content.trim()) return c.json({ error: "Text content is required." }, 400);
  if (content.length > 1_000_000) return c.json({ error: "Text is too long (max 1 MB)." }, 400);
  const title = (typeof body?.title === "string" && body.title.trim() ? body.title.trim() : content.trim().split("\n")[0]!).slice(0, 120);
  const userId = c.get("session").user!.id;
  const wanted = typeof body?.groupId === "string" ? body.groupId : "";
  const groupId = wanted && isGroupMember(wanted, userId) ? wanted : ensureDefaultGroup(userId);
  const row = baseRow(c, {
    type: "text",
    name: title || "Untitled note",
    mime: "text/plain",
    size: Buffer.byteLength(content),
    content: encryptString(content),
    expiresAt: expiryFrom(body?.expiresDays),
    groupId,
    category: cleanCategory(body?.category),
    labels: cleanLabels(body?.labels),
    ...parseAccess(body?.access ?? body, { defaultGroupId: groupId }),
  });
  db.insert(items).values(row).run();
  publish({ scope: "items", action: "created", id: row.id });
  notifyShared([row], c.get("session"));
  emit(row.userId, "item.created", { item: itemPayload(row) });
  auditRequest(c, "item.note", true, `Created note "${row.name}"`, {
    target: row.name,
    meta: { size: row.size, read: row.audience, write: row.writeAccess, delete: row.deleteAccess },
  });
  return c.json({ item: serialize(row, c.get("session"), { withContent: true }) }, 201);
});

itemRoutes.post("/url", async (c) => {
  const body = await c.req.json<any>().catch(() => null);
  const raw = (typeof body?.url === "string" ? body.url : "").trim();
  if (!raw) return c.json({ error: "URL is required." }, 400);
  if (raw.length > 4096) return c.json({ error: "URL is too long." }, 400);
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return c.json({ error: "Invalid URL." }, 400);
  }
  if (!["http:", "https:"].includes(url.protocol)) return c.json({ error: "Only http(s) URLs are allowed." }, 400);
  if (url.username || url.password) return c.json({ error: "URLs with embedded credentials are not allowed." }, 400);
  const href = url.toString();
  const userId = c.get("session").user!.id;
  const batchId = cleanBatchId(body?.batchId, userId);
  const wanted = typeof body?.groupId === "string" ? body.groupId : "";
  const groupId = wanted && isGroupMember(wanted, userId) ? wanted : ensureDefaultGroup(userId);
  const row = baseRow(c, {
    type: "url",
    name: (typeof body?.title === "string" && body.title.trim() ? body.title.trim() : url.hostname).slice(0, 120),
    mime: "text/uri-list",
    size: href.length,
    content: encryptString(href),
    expiresAt: expiryFrom(body?.expiresDays),
    groupId,
    category: cleanCategory(body?.category),
    labels: cleanLabels(body?.labels),
    batchId,
    batchName: batchId ? cleanBatchName(body?.batchName) : "",
    ...parseAccess(body?.access ?? body, { defaultGroupId: groupId }),
  });
  db.insert(items).values(row).run();
  publish({ scope: "items", action: "created", id: row.id });
  notifyShared([row], c.get("session"));
  emit(row.userId, "item.created", { item: itemPayload(row) });
  auditRequest(c, "item.link", true, `Saved link "${row.name}"`, {
    target: row.name,
    meta: { url: href, read: row.audience },
  });
  return c.json({ item: serialize(row, c.get("session"), { withContent: true }) }, 201);
});

/* ----------------------------- Bundle actions ----------------------------- */

/** Live members of a bundle that the caller can see, oldest first. */
function batchRows(batchId: string, session: SessionCtx): Item[] {
  if (!BATCH_RE.test(batchId)) return [];
  const now = Date.now();
  return db
    .select()
    .from(items)
    .where(and(eq(items.batchId, batchId.toLowerCase()), isNull(items.deletedAt), or(isNull(items.expiresAt), gt(items.expiresAt, now))))
    .orderBy(sql`${items.createdAt} asc`)
    .all()
    .filter((r) => visibleTo(r, session));
}

/** Rename a bundle, or dissolve it so its items stand alone again. */
itemRoutes.patch("/batch/:batchId", async (c) => {
  const session = c.get("session");
  const rows = batchRows(c.req.param("batchId"), session).filter((r) => canManage(r, session));
  if (rows.length === 0) return c.json({ error: "Bundle not found, or it is not yours to change." }, 404);
  const body = await c.req.json<{ name?: string; ungroup?: boolean }>().catch(() => null);
  const idList = rows.map((r) => r.id);
  if (body?.ungroup === true) {
    db.update(items).set({ batchId: "", batchName: "" }).where(inArray(items.id, idList)).run();
    publish({ scope: "items", action: "updated" });
    auditRequest(c, "item.bundle-ungrouped", true, `Ungrouped a bundle of ${rows.length} item(s)`, { target: rows[0]!.batchName || rows[0]!.name, meta: { count: rows.length } });
    return c.json({ ok: true, count: rows.length });
  }
  if (typeof body?.name !== "string") return c.json({ error: "Nothing to update." }, 400);
  const name = cleanBatchName(body.name);
  db.update(items).set({ batchName: name }).where(inArray(items.id, idList)).run();
  publish({ scope: "items", action: "updated" });
  auditRequest(c, "item.bundle-renamed", true, `Renamed a bundle to "${name || "(no name)"}"`, { target: name, meta: { count: rows.length } });
  return c.json({ ok: true, name, count: rows.length });
});

/** Move a whole bundle to trash (only the members the caller may delete). */
itemRoutes.delete("/batch/:batchId", (c) => {
  const session = c.get("session");
  const all = batchRows(c.req.param("batchId"), session);
  const rows = all.filter((r) => canDelete(r, session));
  if (rows.length === 0) return c.json({ error: all.length ? "You do not have delete access to these items." : "Bundle not found." }, all.length ? 403 : 404);
  const idList = rows.map((r) => r.id);
  db.update(items).set({ deletedAt: Date.now() }).where(inArray(items.id, idList)).run();
  db.delete(shareLinks).where(inArray(shareLinks.itemId, idList)).run();
  db.delete(userPins).where(inArray(userPins.itemId, idList)).run();
  publish({ scope: "items", action: "deleted" });
  for (const r of rows) emit(r.userId, "item.deleted", { item: itemPayload(r), permanent: false });
  auditRequest(c, "item.trashed", true, `Moved a bundle of ${rows.length} item(s) to trash`, {
    target: rows[0]!.batchName || rows.map((r) => r.name).join(", ").slice(0, 160),
    meta: { count: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0), skipped: all.length - rows.length },
    severity: "warn",
  });
  return c.json({ ok: true, trashed: rows.length, skipped: all.length - rows.length });
});

/** Download a bundle (?batch=) or a hand-picked selection (?ids=a,b,c) as one .zip. */
itemRoutes.get("/zip", (c) => {
  const session = c.get("session");
  const batch = c.req.query("batch") ?? "";
  let rows: Item[];
  if (batch) {
    rows = batchRows(batch, session);
  } else {
    const wanted = [...new Set((c.req.query("ids") ?? "").split(",").filter((x) => UUID_RE.test(x)))].slice(0, 900);
    const now = Date.now();
    rows = (wanted.length ? db.select().from(items).where(inArray(items.id, wanted)).all() : []).filter(
      (r) => !r.deletedAt && (!r.expiresAt || r.expiresAt > now) && visibleTo(r, session),
    );
  }
  if (rows.length === 0) return c.json({ error: "Nothing to download." }, 404);
  const names = safeZipNames(
    rows.map((r) => (r.type === "url" ? `${r.name}.url.txt` : r.type === "text" && !/\.[a-z0-9]{1,8}$/i.test(r.name) ? `${r.name}.txt` : r.name)),
  );
  const entries: ZipEntry[] = [];
  for (const [i, r] of rows.entries()) {
    if (r.type === "text" || r.type === "url") {
      const body = Buffer.from(decryptString(r.content ?? ""));
      entries.push({ name: names[i]!, size: body.byteLength, mtime: r.createdAt, open: () => body });
      continue;
    }
    const fp = pathForRef(r.storedName ?? "");
    if (!fs.existsSync(fp)) continue;
    entries.push({ name: names[i]!, size: r.size, mtime: r.createdAt, open: () => decryptedWebStream(fp) as ReadableStream<Uint8Array> });
  }
  if (entries.length === 0) return c.json({ error: "The stored files are missing." }, 410);
  if (entries.length > ZIP_MAX_ENTRIES || !zipFits(entries)) {
    return c.json({ error: "This selection is too large for one archive (4 GB or 2000 files). Download the files one by one." }, 413);
  }
  db.update(items).set({ downloads: sql`${items.downloads} + 1` }).where(inArray(items.id, rows.map((r) => r.id))).run();
  publish({ scope: "items", action: "download" });
  const appName = (getSettings()?.appName || "FYRDrop").replace(/\s+/g, "-");
  const label = (batch && rows[0]!.batchName) || `${appName}-${new Date().toISOString().slice(0, 10)}`;
  auditRequest(c, "item.download", true, `Downloaded ${entries.length} item(s) as a zip`, {
    target: label,
    meta: { count: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0), zip: true, bundle: !!batch },
  });
  return c.body(zipStream(entries), 200, {
    "content-type": "application/zip",
    "content-disposition": contentDisposition("attachment", `${label.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 100) || "bundle"}.zip`),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "same-origin",
  });
});

/** Move an item between groups, set its category and labels. */
itemRoutes.patch("/:id/meta", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (!canWrite(row, session)) return c.json({ error: "You do not have write access to this item." }, 403);
  const body = await c.req.json<any>().catch(() => null);
  const patch: Partial<Item> = {};
  if (body?.groupId !== undefined) {
    const wanted = String(body.groupId);
    patch.groupId = wanted && isGroupMember(wanted, session.user!.id) ? wanted : ensureDefaultGroup(session.user!.id);
  }
  if (body?.category !== undefined) patch.category = cleanCategory(body.category);
  if (body?.labels !== undefined) patch.labels = cleanLabels(body.labels);
  if (Object.keys(patch).length === 0) return c.json({ error: "Nothing to update." }, 400);
  db.update(items).set(patch).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "updated", id: row.id });
  emit(row.userId, "item.updated", { item: itemPayload(load(row.id) ?? row) });
  auditRequest(c, "item.meta", true, `Updated the group, category or labels on "${row.name}"`, {
    target: row.name,
    meta: { groupId: patch.groupId ?? row.groupId, category: patch.category ?? row.category, labels: patch.labels ?? row.labels },
  });
  return c.json({ item: serialize(load(row.id)!, session, { withContent: row.type === "text" || row.type === "url" }) });
});

/* ------------------------------ Share tokens ------------------------------ */

const TOKEN_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; // 56 unambiguous characters
const TOKEN_LEN = 12; // 56^12 ≈ 2^69.7
// Largest multiple of 56 below 256: bytes at or above it are dropped, so every character is equally likely.
const TOKEN_CUTOFF = 256 - (256 % TOKEN_ALPHABET.length);

/** Uniformly random share token (rejection sampling, no modulo bias). */
export function randomShareToken(len = TOKEN_LEN): string {
  let out = "";
  while (out.length < len) {
    for (const b of crypto.randomBytes(len * 2)) {
      if (b >= TOKEN_CUTOFF) continue;
      out += TOKEN_ALPHABET[b % TOKEN_ALPHABET.length];
      if (out.length === len) break;
    }
  }
  return out;
}

/** A random token no live link uses yet. */
function freshShareToken(): string {
  for (;;) {
    const token = randomShareToken();
    if (!db.select({ token: shareLinks.token }).from(shareLinks).where(eq(shareLinks.token, token)).limit(1).get()) return token;
  }
}

/** One-click share link: reuses a live link if there is one, otherwise creates a 7 day, no-PIN link. */
itemRoutes.post("/:id/quick-link", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can share this." }, 403);
  const now = Date.now();
  const existing = db
    .select()
    .from(shareLinks)
    .where(eq(shareLinks.itemId, row.id))
    .all()
    .find((l) => (!l.expiresAt || l.expiresAt > now) && (l.maxDownloads == null || l.downloads < l.maxDownloads) && !l.pinHash);
  if (existing) return c.json({ token: existing.token, url: `/s/${existing.token}`, reused: true });
  const token = freshShareToken();
  db.insert(shareLinks)
    .values({
      token,
      itemId: row.id,
      createdAt: now,
      expiresAt: now + 7 * 86_400_000,
      maxDownloads: null,
      createdBy: session.user?.name ?? session.deviceName,
      pinHash: null,
      note: "Quick link",
      allowedUsers: "",
    })
    .run();
  publish({ scope: "items", action: "shared", id: row.id });
  auditRequest(c, "share.quick", true, `Created a quick link for "${row.name}"`, { target: row.name, meta: { expiresInDays: 7 } });
  return c.json({ token, url: `/s/${token}`, reused: false }, 201);
});


/** Sealed request to a linked peer: AES-256-GCM body plus an HMAC signature. */
async function peerCall(node: typeof clusterNodes.$inferSelect, method: "GET" | "POST", path: string, payload?: any, timeoutMs = 20_000) {
  const key = Buffer.from(decryptString(node.secret), "base64");
  const body = payload === undefined ? "" : JSON.stringify(seal(key, payload));
  const headers: Record<string, string> = { ...signRequest(key, getIdentity().id, method, path, body) };
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(`${node.baseUrl}${path}`, { method, headers, body: body || undefined, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      msg = String(JSON.parse(text)?.error ?? msg);
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return text ? open(key, JSON.parse(text)) : null;
}

/** Place a copy of an item on the linked node with the most free space. */
itemRoutes.post("/:id/replicate", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can replicate this." }, 403);
  const nodes = db.select().from(clusterNodes).all().filter((n) => n.publicKey && n.status === "linked");
  if (nodes.length === 0) return c.json({ error: "No linked cluster instances." }, 409);
  const need = row.storedName ? row.size : 4096;
  const candidates: { node: typeof nodes[number]; free: number }[] = [];
  for (const node of nodes) {
    try {
      const manifest = (await peerCall(node, "GET", "/api/cluster-node/manifest", undefined, 8_000)) as any;
      candidates.push({ node, free: Number(manifest?.storage?.freeBytes ?? -1) });
    } catch {
      /* unreachable peers are skipped */
    }
  }
  if (candidates.length === 0) return c.json({ error: "No peer answered." }, 502);
  candidates.sort((a, b) => b.free - a.free);
  const pick = candidates.find((x) => x.free < 0 || x.free >= Math.ceil(need * 1.15));
  if (!pick) return c.json({ error: "No linked instance has enough free space for this item." }, 507);
  const item = row;
  let fileData: string | undefined;
  if (item.storedName) {
    const fp = pathForRef(item.storedName);
    if (!fs.existsSync(fp)) return c.json({ error: "Stored file missing." }, 410);
    if (item.size > 64 * 1024 * 1024) return c.json({ error: "File too large for cluster replication (max 64 MB)." }, 413);
    fileData = readDecrypted(fp).toString("base64");
  }
  try {
    const data = (await peerCall(
      pick.node,
      "POST",
      "/api/cluster-node/push",
      { item: { type: item.type, name: item.name, mime: item.mime, size: item.size, content: item.content ? decryptString(item.content) : null, fileData, uploadedBy: item.uploadedBy } },
      300_000,
    )) as any;
    auditRequest(c, "cluster.placed", true, `Placed "${item.name}" on ${pick.node.name}`, { target: item.name, meta: { node: pick.node.name, freeBytes: pick.free } });
    return c.json({ ok: true, node: { id: pick.node.id, name: pick.node.name }, remoteId: data?.id, freeBytes: pick.free });
  } catch (err) {
    return c.json({ error: String(err).slice(0, 240) }, 502);
  }
});

/* ------------------------------- Share links ------------------------------ */

itemRoutes.post("/:id/share", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  // A public link widens who can read the item, so only its owner or uploader may make one
  // (someone it was shared with "selected" or by group must not be able to publish it).
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can share this." }, 403);
  const body = await c.req.json<any>().catch(() => null);
  const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
  if (pin && !PIN_RE.test(pin)) return c.json({ error: "Link PIN must be 4-10 digits." }, 400);
  const maxDl = Number(body?.maxDownloads);
  // URL-safe tokens: 12 random characters, or a custom alias the user picks.
  const wanted = typeof body?.alias === "string" ? body.alias.trim() : "";
  let token = "";
  if (wanted) {
    if (!/^[a-z0-9][a-z0-9_-]{2,31}$/i.test(wanted)) return c.json({ error: "Alias must be 3-32 letters, numbers, dashes or underscores." }, 400);
    if (db.select({ token: shareLinks.token }).from(shareLinks).where(eq(shareLinks.token, wanted)).limit(1).get()) {
      return c.json({ error: "That alias is already taken." }, 409);
    }
    token = wanted;
  } else {
    token = freshShareToken();
  }
  db.insert(shareLinks)
    .values({
      token,
      itemId: row.id,
      createdAt: Date.now(),
      expiresAt: expiryFrom(body?.expiresDays),
      maxDownloads: Number.isInteger(maxDl) && maxDl > 0 ? Math.min(maxDl, 1_000_000) : null,
      createdBy: session.user?.name ?? session.deviceName,
      pinHash: pin ? await hashSecret(pin) : null,
      note: typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null,
      allowedUsers: normIds(body?.allowedUserIds),
      createdById: session.user?.id ?? null,
    })
    .run();
  publish({ scope: "items", action: "shared", id: row.id });
  emit(row.userId, "share.created", { item: itemPayload(row), expiresAt: expiryFrom(body?.expiresDays), maxDownloads: Number.isInteger(maxDl) && maxDl > 0 ? maxDl : null, pin: !!pin });
  auditRequest(c, "share.link-created", true, `Created a share link for "${row.name}"`, {
    target: row.name,
    meta: {
      pin: !!pin,
      maxDownloads: Number.isInteger(maxDl) && maxDl > 0 ? maxDl : null,
      expiresInDays: Number(body?.expiresDays) || 0,
      restrictedToAccounts: !!(body?.allowedUserIds && String(body.allowedUserIds).length),
    },
  });
  return c.json({ token, url: `/s/${token}` }, 201);
});

/** Link creator: by account id, or by name for links made before ids were recorded. */
function ownsLink(l: typeof shareLinks.$inferSelect, session: SessionCtx) {
  if (!session.user) return false;
  return l.createdById ? l.createdById === session.user.id : l.createdBy === session.user.name;
}

function publicLink(l: typeof shareLinks.$inferSelect, now = Date.now()) {
  const { pinHash, createdById, ...rest } = l;
  return {
    ...rest,
    hasPin: !!pinHash,
    url: `/s/${l.token}`,
    active: (!l.expiresAt || l.expiresAt > now) && (l.maxDownloads === null || l.downloads < l.maxDownloads),
  };
}

/** Every share link the account can see the numbers for: links it made, plus links on items it manages. */
itemRoutes.get("/shares/mine", (c) => {
  const session = c.get("session");
  const me = session.user!;
  const all = db.select().from(shareLinks).all();
  const itemIds = [...new Set(all.map((l) => l.itemId))];
  const rows = itemIds.length ? db.select().from(items).where(inArray(items.id, itemIds.slice(0, 900))).all() : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const mine = all.filter((l) => {
    const it = byId.get(l.itemId);
    return it && !it.deletedAt && (ownsLink(l, session) || (it.userId === me.id));
  });
  const totals = shareTotals(mine.map((l) => l.token));
  const now = Date.now();
  return c.json({
    links: mine
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((l) => {
        const it = byId.get(l.itemId)!;
        const t = totals.get(l.token) ?? { views: 0, downloads: 0, lastAt: null };
        return { ...publicLink(l, now), item: { id: it.id, name: it.name, type: it.type, mime: it.mime, size: it.size }, views: t.views, lastAccessAt: t.lastAt };
      }),
  });
});

itemRoutes.get("/:id/share/:token/stats", (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  const link = db.select().from(shareLinks).where(and(eq(shareLinks.token, c.req.param("token")), eq(shareLinks.itemId, row.id))).get();
  if (!link) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, session) && !ownsLink(link, session)) return c.json({ error: "Not allowed." }, 403);
  const days = Math.min(Math.max(Number(c.req.query("days") ?? 30) || 30, 7), 180);
  return c.json({ link: publicLink(link), item: { id: row.id, name: row.name }, ...shareStats(link.token, days) });
});

/** Existing links for an item (manager only; never exposes PIN hashes). */
itemRoutes.get("/:id/share", (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  const now = Date.now();
  const manager = canManage(row, session);
  const links = db
    .select()
    .from(shareLinks)
    .where(eq(shareLinks.itemId, row.id))
    .all()
    .filter((l) => manager || ownsLink(l, session))
    .map(({ pinHash, ...l }) => ({
      ...l,
      hasPin: !!pinHash,
      url: `/s/${l.token}`,
      active: (!l.expiresAt || l.expiresAt > now) && (l.maxDownloads === null || l.downloads < l.maxDownloads),
    }));
  return c.json({ links });
});

itemRoutes.delete("/:id/share/:token", (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  const link = db.select().from(shareLinks).where(and(eq(shareLinks.token, c.req.param("token")), eq(shareLinks.itemId, row.id))).get();
  if (!link) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, session) && !ownsLink(link, session)) return c.json({ error: "Not allowed." }, 403);
  db.delete(shareLinks).where(eq(shareLinks.token, link.token)).run();
  deleteShareEvents(link.token);
  auditRequest(c, "share.link-revoked", true, `Revoked a share link for "${row.name}"`, {
    target: row.name,
    meta: { linkCreatedBy: link.createdBy },
  });
  return c.json({ ok: true });
});

/* ------------------------------ Serving bytes ----------------------------- */

function serve(c: Context, row: Item, inline: boolean) {
  if (row.type === "text" || row.type === "url") {
    const body = decryptString(row.content ?? "");
    const name = row.type === "url" ? `${row.name}.url.txt` : row.name.endsWith(".txt") ? row.name : `${row.name}.txt`;
    return c.body(body, 200, userContentHeaders({ mime: "text/plain", name, inline }));
  }
  const fp = pathForRef(row.storedName ?? "");
  if (!fs.existsSync(fp)) return c.json({ error: "Stored file is missing." }, 410);
  // Stream-decrypt on the way out - no full buffering for huge files.
  return c.body(decryptedWebStream(fp), 200, userContentHeaders({ mime: row.mime, name: row.name, inline, size: row.size }));
}

itemRoutes.get("/:id/download", (c) => {
  const row = load(c.req.param("id"));
  if (!row || !visibleTo(row, c.get("session"))) return c.json({ error: "Not found." }, 404);
  // Atomic increment: concurrent downloads never lose a count.
  db.update(items).set({ downloads: sql`${items.downloads} + 1` }).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "download", id: row.id });
  auditRequest(c, "item.download", true, `Downloaded "${row.name}"`, { target: row.name, meta: { size: row.size, type: row.type } });
  return serve(c, row, false);
});

/** Inline preview inside FYRDrop (safe media types only; others download). */
itemRoutes.get("/:id/preview", (c) => {
  const row = load(c.req.param("id"));
  if (!row || !visibleTo(row, c.get("session"))) return c.json({ error: "Not found." }, 404);
  return serve(c, row, true);
});

itemRoutes.get("/:id/thumb", (c) => {
  const row = load(c.req.param("id"));
  if (!row || !row.thumbName || !visibleTo(row, c.get("session"))) return c.json({ error: "Not found." }, 404);
  const fp = thumbPath(row.thumbName);
  if (!fs.existsSync(fp)) return c.json({ error: "Thumbnail missing." }, 410);
  return new Response(Bun.file(fp), {
    headers: { "content-type": "image/webp", "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" },
  });
});

/* -------------------------------- Mutations ------------------------------- */

/** Change who can read (works after upload too). */
itemRoutes.patch("/:id/audience", async (c) => {
  const row = load(c.req.param("id"));
  if (!row) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, c.get("session"))) return c.json({ error: "Only the owner or uploader can change this." }, 403);
  const body = await c.req.json<any>().catch(() => null);
  const acc = parseAccess({
    read: { scope: body?.audience, userIds: body?.audienceUserIds, groupIds: body?.audienceGroupIds ?? ids(row.audienceGroups) },
    write: { scope: row.writeAccess, userIds: ids(row.writeUsers) },
    delete: { scope: row.deleteAccess, userIds: ids(row.deleteUsers) },
  });
  db.update(items).set({ audience: acc.audience, audienceUsers: acc.audienceUsers, audienceGroups: acc.audienceGroups }).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "audience", id: row.id });
  emit(row.userId, "item.updated", { item: itemPayload(load(row.id) ?? row), change: "audience" });
  notifyShared([load(row.id)!], c.get("session"), row.audience === "selected" ? row.audienceUsers : "");
  auditRequest(c, "item.audience", true, `Changed who can read "${row.name}"`, { target: row.name, meta: { read: acc.audience } });
  return c.json({ ok: true, audience: acc.audience, audienceUsers: acc.audienceUsers, audienceGroups: acc.audienceGroups });
});

itemRoutes.patch("/:id/content", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (row.type !== "text") return c.json({ error: "Only notes can be edited." }, 400);
  if (!canWrite(row, session)) return c.json({ error: "You do not have write access to this item." }, 403);
  const body = await c.req.json<{ content?: string; title?: string }>().catch(() => null);
  if (typeof body?.content !== "string") return c.json({ error: "content is required." }, 400);
  if (body.content.length > 1_000_000) return c.json({ error: "Content too large." }, 413);
  db.update(items)
    .set({
      content: encryptString(body.content),
      size: Buffer.byteLength(body.content),
      name: typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : row.name,
    })
    .where(eq(items.id, row.id))
    .run();
  publish({ scope: "items", action: "updated", id: row.id });
  emit(row.userId, "item.updated", { item: itemPayload(load(row.id) ?? row) });
  return c.json({ item: serialize(load(row.id)!, session, { withContent: true }) });
});

/** Rename any item (write access). */
itemRoutes.patch("/:id/name", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (!canWrite(row, session)) return c.json({ error: "You do not have write access to this item." }, 403);
  const body = await c.req.json<{ name?: string }>().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim().slice(0, 200) : "";
  if (!name) return c.json({ error: "Name is required." }, 400);
  db.update(items).set({ name }).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "updated", id: row.id });
  emit(row.userId, "item.updated", { item: itemPayload(load(row.id) ?? row) });
  auditRequest(c, "item.renamed", true, `Renamed "${row.name}" to "${name}"`, { target: name, meta: { from: row.name } });
  return c.json({ item: serialize(load(row.id)!, session, { withContent: row.type === "text" || row.type === "url" }) });
});

/** Set read/write/delete access (owner or uploader). */
itemRoutes.patch("/:id/access", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row) return c.json({ error: "Not found." }, 404);
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can change access." }, 403);
  const body = await c.req.json<any>().catch(() => null);
  db.update(items).set(parseAccess(body)).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "access", id: row.id });
  emit(row.userId, "item.updated", { item: itemPayload(load(row.id) ?? row), change: "access" });
  notifyShared([load(row.id)!], session, row.audience === "selected" ? row.audienceUsers : "");
  auditRequest(c, "item.access", true, `Changed access on "${row.name}"`, { target: row.name, meta: { ...parseAccess(body) } });
  return c.json({ item: serialize(load(row.id)!, session, { withContent: row.type === "text" || row.type === "url" }) });
});

/** Personal quick-link pin. */
itemRoutes.patch("/:id/pin", async (c) => {
  const row = load(c.req.param("id"));
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  const body = await c.req.json<{ pinned?: boolean }>().catch(() => null);
  const userId = session.user!.id;
  if (body?.pinned) {
    db.insert(userPins).values({ userId, itemId: row.id, createdAt: Date.now() }).onConflictDoNothing().run();
  } else {
    db.delete(userPins).where(and(eq(userPins.userId, userId), eq(userPins.itemId, row.id))).run();
  }
  publish({ scope: "items", action: "pinned", id: row.id });
  return c.json({ ok: true, pinned: !!body?.pinned });
});

/** Items the signed-in user can restore. */
itemRoutes.get("/trash/list", (c) => {
  const session = c.get("session");
  const now = Date.now();
  const rows = db
    .select()
    .from(items)
    .where(and(sql`${items.deletedAt} is not null`, or(isNull(items.expiresAt), gt(items.expiresAt, now))))
    .orderBy(sql`${items.deletedAt} desc`)
    .all();
  const mine = rows.filter((r) => r.userId === session.user?.id || moderates(session));
  const pins = pinnedSet(session.user?.id);
  return c.json({ items: mine.map((r) => serialize(r, session, { withContent: r.type === "text" || r.type === "url", pins })) });
});

/** Trashed items the caller may restore or erase (own items; the owner sees everyone's). */
function manageableTrash(session: SessionCtx): Item[] {
  return db
    .select()
    .from(items)
    .where(sql`${items.deletedAt} is not null`)
    .all()
    .filter((r) => canManage(r, session));
}

/** Erase one trashed item: its bytes, thumbnail, links, pins and link statistics. */
function eraseItem(row: Item) {
  for (const l of db.select({ token: shareLinks.token }).from(shareLinks).where(eq(shareLinks.itemId, row.id)).all()) deleteShareEvents(l.token);
  db.delete(shareLinks).where(eq(shareLinks.itemId, row.id)).run();
  db.delete(userPins).where(eq(userPins.itemId, row.id)).run();
  if (row.storedName) deleteStoredFile(row.storedName);
  deleteThumb(row.thumbName);
  db.delete(items).where(eq(items.id, row.id)).run();
}

/** Restore everything in the caller's trash. */
itemRoutes.post("/trash/restore-all", (c) => {
  const session = c.get("session");
  const now = Date.now();
  // Items whose own expiry has passed would come back invisible; they stay for the sweep.
  const rows = manageableTrash(session).filter((r) => !r.expiresAt || r.expiresAt > now);
  if (rows.length === 0) return c.json({ ok: true, restored: 0 });
  db.update(items).set({ deletedAt: null }).where(inArray(items.id, rows.map((r) => r.id))).run();
  publish({ scope: "items", action: "restored" });
  auditRequest(c, "item.restored", true, `Restored ${rows.length} item(s) from trash`, { target: "trash", meta: { count: rows.length } });
  return c.json({ ok: true, restored: rows.length });
});

/** Empty the caller's trash for good. */
itemRoutes.post("/trash/empty", (c) => {
  const session = c.get("session");
  const rows = manageableTrash(session);
  for (const row of rows) {
    eraseItem(row);
    emit(row.userId, "item.deleted", { item: itemPayload(row), permanent: true });
  }
  if (rows.length) publish({ scope: "items", action: "purged" });
  auditRequest(c, "item.purged", true, `Emptied the trash: ${rows.length} item(s) deleted forever`, {
    target: "trash",
    severity: "warn",
    meta: { count: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0) },
  });
  return c.json({ ok: true, purged: rows.length });
});

itemRoutes.post("/:id/restore", (c) => {
  const row = db.select().from(items).where(eq(items.id, c.req.param("id"))).limit(1).get();
  const session = c.get("session");
  if (!row || !row.deletedAt) return c.json({ error: "Not found in trash." }, 404);
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can restore this." }, 403);
  db.update(items).set({ deletedAt: null }).where(eq(items.id, row.id)).run();
  publish({ scope: "items", action: "restored", id: row.id });
  auditRequest(c, "item.restored", true, `Restored "${row.name}" from trash`, { target: row.name });
  return c.json({ ok: true });
});

itemRoutes.delete("/:id/purge", (c) => {
  const row = db.select().from(items).where(eq(items.id, c.req.param("id"))).limit(1).get();
  const session = c.get("session");
  if (!row || !row.deletedAt) return c.json({ error: "Not found in trash." }, 404);
  if (!canManage(row, session)) return c.json({ error: "Only the owner or uploader can delete this forever." }, 403);
  eraseItem(row);
  publish({ scope: "items", action: "purged", id: row.id });
  emit(row.userId, "item.deleted", { item: itemPayload(row), permanent: true });
  auditRequest(c, "item.purged", true, `Deleted "${row.name}" forever`, { target: row.name, severity: "warn" });
  return c.json({ ok: true });
});

itemRoutes.delete("/:id", (c) => {
  const row = db.select().from(items).where(eq(items.id, c.req.param("id"))).limit(1).get();
  const session = c.get("session");
  if (!row || !visibleTo(row, session)) return c.json({ error: "Not found." }, 404);
  if (!canDelete(row, session)) return c.json({ error: "You do not have delete access to this item." }, 403);
  // Trash, not erase: links and pins stop working at once, bytes stay for 30 days.
  db.update(items).set({ deletedAt: Date.now() }).where(eq(items.id, row.id)).run();
  db.delete(shareLinks).where(eq(shareLinks.itemId, row.id)).run();
  db.delete(userPins).where(eq(userPins.itemId, row.id)).run();
  publish({ scope: "items", action: "deleted", id: row.id });
  emit(row.userId, "item.deleted", { item: itemPayload(row), permanent: false });
  auditRequest(c, "item.trashed", true, `Moved "${row.name}" to trash`, { target: row.name, meta: { type: row.type, size: row.size }, severity: "warn" });
  return c.json({ ok: true, trashed: true });
});
