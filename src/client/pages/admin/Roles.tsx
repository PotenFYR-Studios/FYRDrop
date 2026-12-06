import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type AdminRole, type DirectoryUser, type Permission, type RoleMember } from "../../api";
import { Icon } from "../../icons";
import { Avatar, Badge, Btn, Card, Input, Label, Modal, PageHeader, Spinner, Textarea, useSync, useToast } from "../../ui";
import { useAuth } from "../../App";

type PermInfo = { key: Permission; label: string; group: string };

const COLORS = ["#f43f5e", "#6366f1", "#22c55e", "#f59e0b", "#06b6d4", "#a855f7", "#64748b"];

/**
 * Admin groups (superadmin only): named permission sets. Put people in a group
 * to hand them part of the administration without sharing the superadmin.
 */
export default function AdminRoles() {
  const { user } = useAuth();
  const { push } = useToast();
  const [roles, setRoles] = useState<AdminRole[] | null>(null);
  const [perms, setPerms] = useState<PermInfo[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<AdminRole | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.adminRoles();
      setRoles(r.roles);
      setPerms(r.permissions);
    } catch (e: any) {
      push("err", e?.message ?? "Could not load admin groups");
      setRoles([]);
    }
  }, [push]);

  useEffect(() => {
    void load();
  }, [load]);
  useSync(() => void load(), { scopes: ["settings"] });

  if (user?.role !== "owner") {
    return (
      <div className="anim-page">
        <PageHeader title="Admin groups" />
        <Card className="p-6 text-sm text-slate-400">Only the superadmin manages admin groups.</Card>
      </div>
    );
  }

  const remove = async (r: AdminRole) => {
    if (!window.confirm(`Delete the admin group "${r.name}"? Its ${r.memberCount} member(s) lose these permissions.`)) return;
    try {
      await api.deleteAdminRole(r.id);
      push("ok", "Admin group deleted");
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Could not delete");
    }
  };

  return (
    <div className="anim-page">
      <PageHeader
        title="Admin groups"
        subtitle="You are the only superadmin. Give other people admin rights by adding them to a group; each group grants a set of permissions."
        actions={
          <Btn onClick={() => setEditing("new")}>
            <Icon name="plus" size={15} /> New admin group
          </Btn>
        }
      />
      {roles === null ? (
        <div className="flex justify-center py-16"><Spinner size={26} /></div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {roles.map((r) => (
            <Card key={r.id} className="p-0">
              <div className="flex items-start gap-3 p-4">
                <span className="mt-1 h-3 w-3 shrink-0 rounded-full" style={{ background: r.color }} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-white">{r.name}</span>
                    {r.builtin && <Badge>default</Badge>}
                    <Badge tone="info">{r.memberCount} member{r.memberCount === 1 ? "" : "s"}</Badge>
                  </div>
                  {r.description && <p className="mt-0.5 text-xs text-slate-500">{r.description}</p>}
                  <div className="mt-2 flex flex-wrap gap-1">
                    {r.permissions.length === 0 ? (
                      <span className="text-[11px] text-slate-600">No permissions</span>
                    ) : (
                      r.permissions.map((p) => (
                        <span key={p} className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-slate-300" title={perms.find((x) => x.key === p)?.label}>
                          {p}
                        </span>
                      ))
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Btn size="sm" variant="ghost" onClick={() => setEditing(r)} title="Edit permissions">
                    <Icon name="edit" size={14} />
                  </Btn>
                  {!r.builtin && (
                    <Btn size="sm" variant="ghost" onClick={() => void remove(r)} title="Delete">
                      <Icon name="trash" size={14} />
                    </Btn>
                  )}
                </div>
              </div>
              <div className="border-t border-[#161c28]">
                <button onClick={() => setOpen(open === r.id ? null : r.id)} className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-xs text-slate-400 hover:bg-white/[0.02] hover:text-slate-200">
                  <Icon name="users" size={13} /> Members
                  <Icon name={open === r.id ? "chevronUp" : "chevronDown"} size={13} className="ml-auto" />
                </button>
                {open === r.id && <Members role={r} onChanged={load} />}
              </div>
            </Card>
          ))}
        </div>
      )}
      <Card className="mt-6 p-4 text-xs leading-relaxed text-slate-500">
        <div className="mb-1 flex items-center gap-2 font-medium text-slate-300">
          <Icon name="shieldCheck" size={14} /> How it works
        </div>
        A person's permissions are everything their groups grant together. Admin groups, the superadmin account and the "host machine only" switch stay with the
        superadmin, and an admin can never change another admin's account. Changes apply at once on every open page.
      </Card>
      {editing && <RoleEditor role={editing === "new" ? null : editing} perms={perms} onClose={() => setEditing(null)} onSaved={load} />}
    </div>
  );
}

function Members({ role, onChanged }: { role: AdminRole; onChanged: () => Promise<void> }) {
  const { push } = useToast();
  const [members, setMembers] = useState<RoleMember[] | null>(null);
  const [people, setPeople] = useState<DirectoryUser[]>([]);
  const [pick, setPick] = useState("");

  const load = useCallback(async () => {
    const [m, d] = await Promise.all([api.adminRoleMembers(role.id), api.directory()]);
    setMembers(m.members);
    setPeople(d.users.filter((u) => u.role !== "owner"));
  }, [role.id]);

  useEffect(() => {
    void load().catch((e) => push("err", e?.message ?? "Could not load members"));
  }, [load, push]);

  const candidates = useMemo(() => people.filter((p) => !members?.some((m) => m.id === p.id)), [people, members]);

  const add = async () => {
    if (!pick) return;
    try {
      await api.addAdminRoleMember(role.id, pick);
      setPick("");
      await load();
      await onChanged();
    } catch (e: any) {
      push("err", e?.message ?? "Could not add");
    }
  };

  const remove = async (m: RoleMember) => {
    try {
      await api.removeAdminRoleMember(role.id, m.id);
      await load();
      await onChanged();
    } catch (e: any) {
      push("err", e?.message ?? "Could not remove");
    }
  };

  if (!members) return <div className="flex justify-center p-4"><Spinner /></div>;
  return (
    <div className="space-y-2 px-4 pb-4">
      {members.length === 0 && <div className="text-xs text-slate-600">Nobody yet.</div>}
      {members.map((m) => (
        <div key={m.id} className="flex items-center gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5">
          <Avatar user={m} size={24} />
          <span className="min-w-0 flex-1 truncate text-sm text-slate-200">
            {m.name} <span className="text-[11px] text-slate-500">{m.username ? `@${m.username}` : ""}</span>
          </span>
          <button onClick={() => void remove(m)} className="rounded p-1 text-slate-500 hover:bg-red-500/10 hover:text-red-300" aria-label={`Remove ${m.name}`}>
            <Icon name="x" size={13} />
          </button>
        </div>
      ))}
      <div className="flex gap-2 pt-1">
        <select value={pick} onChange={(e) => setPick(e.target.value)} className="min-w-0 flex-1 rounded-xl border border-[#2a3247] bg-[#12161f] px-3 py-2 text-sm text-slate-200">
          <option value="">Add a person…</option>
          {candidates.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.username ? ` (@${p.username})` : ""}
            </option>
          ))}
        </select>
        <Btn size="sm" onClick={() => void add()} disabled={!pick}>
          <Icon name="plus" size={14} /> Add
        </Btn>
      </div>
    </div>
  );
}

function RoleEditor({ role, perms, onClose, onSaved }: { role: AdminRole | null; perms: PermInfo[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const { push } = useToast();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [color, setColor] = useState(role?.color ?? COLORS[1]!);
  const [selected, setSelected] = useState<Set<Permission>>(new Set(role?.permissions ?? []));
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => [...new Set(perms.map((p) => p.group))], [perms]);

  const toggle = (p: Permission) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });

  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const body = { name: name.trim(), description: description.trim(), color, permissions: [...selected] };
      if (role) await api.updateAdminRole(role.id, body);
      else await api.createAdminRole(body);
      push("ok", role ? "Admin group saved" : "Admin group created");
      await onSaved();
      onClose();
    } catch (e: any) {
      push("err", e?.message ?? "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={role ? `Edit "${role.name}"` : "New admin group"} wide>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div>
            <Label>Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="Helpdesk" />
          </div>
          <div>
            <Label>Colour</Label>
            <div className="flex gap-1.5 pt-1.5">
              {COLORS.map((c) => (
                <button key={c} type="button" onClick={() => setColor(c)} className={`h-6 w-6 rounded-full ${color === c ? "ring-2 ring-white/70 ring-offset-2 ring-offset-[#0e121c]" : ""}`} style={{ background: c }} aria-label={`Colour ${c}`} />
              ))}
            </div>
          </div>
        </div>
        <div>
          <Label>Description</Label>
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} maxLength={200} />
        </div>
        <div className="space-y-3">
          {groups.map((g) => (
            <div key={g}>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">{g}</div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {perms
                  .filter((p) => p.group === g)
                  .map((p) => (
                    <label key={p.key} className={`flex cursor-pointer items-start gap-2 rounded-xl border px-3 py-2 text-xs transition ${selected.has(p.key) ? "border-indigo-400/40 bg-indigo-500/10 text-slate-100" : "border-white/10 bg-white/[0.02] text-slate-400 hover:border-white/20"}`}>
                      <input type="checkbox" checked={selected.has(p.key)} onChange={() => toggle(p.key)} className="mt-0.5 accent-indigo-500" />
                      <span>
                        <span className="block font-medium">{p.label}</span>
                        <span className="mono text-[10px] text-slate-500">{p.key}</span>
                      </span>
                    </label>
                  ))}
              </div>
            </div>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <Btn variant="ghost" onClick={onClose}>
            Cancel
          </Btn>
          <Btn onClick={() => void save()} disabled={busy || !name.trim()}>
            <Icon name="check" size={15} /> {busy ? "Saving…" : "Save"}
          </Btn>
        </div>
      </div>
    </Modal>
  );
}
