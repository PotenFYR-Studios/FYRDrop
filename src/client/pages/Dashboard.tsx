import { useCallback, useEffect, useState } from "react";
import { api, humanSize, type Item } from "../api";
import { Badge, Card, Empty, ItemMeta, Spinner, StatCard, useSync, useToast } from "../ui";
import { Icon, mimeIcon, type IconName } from "../icons";
import { Link } from "react-router-dom";
import { useAuth, useCan } from "../App";

/** Pick a glyph for any item: notes, links and images by type, files by mime. */
function typeIcon(item: Item): IconName {
  if (item.type === "text") return "note";
  if (item.type === "image") return "image";
  if (item.type === "url") return "link";
  return mimeIcon(item.mime, item.name);
}

/** Coloured tile per item type so the activity list scans at a glance. */
function typeTone(item: Item): string {
  if (item.type === "text") return "from-amber-400/20 to-amber-400/5 border-amber-300/20 text-amber-200";
  if (item.type === "image") return "from-fuchsia-500/20 to-fuchsia-500/5 border-fuchsia-400/20 text-fuchsia-200";
  if (item.type === "url") return "from-cyan-400/20 to-cyan-400/5 border-cyan-300/20 text-cyan-200";
  return "from-indigo-500/20 to-indigo-500/5 border-indigo-400/20 text-indigo-200";
}

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

const QUICK_ACTIONS: { to: string; label: string; hint: string; icon: IconName; tone: string }[] = [
  { to: "/files", label: "Upload files", hint: "Drop, paste or browse", icon: "upload", tone: "from-indigo-500/25 to-indigo-500/5 text-indigo-200 border-indigo-400/25" },
  { to: "/notepad", label: "New note", hint: "Write or import text", icon: "note", tone: "from-amber-400/25 to-amber-400/5 text-amber-200 border-amber-300/25" },
  { to: "/links", label: "Save a link", hint: "Keep URLs handy", icon: "link", tone: "from-cyan-400/25 to-cyan-400/5 text-cyan-200 border-cyan-300/25" },
  { to: "/transfer", label: "Device transfer", hint: "Peer-to-peer, direct", icon: "transfer", tone: "from-emerald-400/25 to-emerald-400/5 text-emerald-200 border-emerald-300/25" },
];

function itemHref(it: Item): string {
  if (it.type === "image") return "/gallery";
  if (it.type === "text") return "/notepad";
  if (it.type === "url") return "/links";
  return "/files";
}

export default function Dashboard() {
  const { push } = useToast();
  const { user } = useAuth();
  const can = useCan();
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<Item[]>([]);
  const [pinned, setPinned] = useState<Item[]>([]);
  const [devices, setDevices] = useState(0);

  const reload = useCallback(async () => {
    try {
      const [all, pin, sess] = await Promise.all([api.items(), api.pinned(), api.sessions()]);
      setItems(all.items);
      setPinned(pin.items);
      setDevices(sess.sessions.filter((s) => s.active).length || sess.sessions.length);
    } catch (e: any) {
      push("err", e.message ?? "Failed to load dashboard");
    } finally {
      setLoading(false);
    }
  }, [push]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useSync(() => void reload());

  const storage = items.reduce((s, i) => s + i.size, 0);
  const downloads = items.reduce((s, i) => s + i.downloads, 0);
  const recent = items.slice(0, 8);

  const togglePin = async (item: Item) => {
    try {
      await api.setPin(item.id, !item.pinned);
      push("ok", item.pinned ? "Unpinned" : "Pinned to quick links");
    } catch (e: any) {
      push("err", e.message ?? "Failed to update pin");
    }
  };

  return (
    <div className="anim-page">
      <section className="glass relative mb-7 overflow-hidden rounded-3xl p-6 sm:p-8">
        <div className="glow-blob -right-6 -top-16 h-56 w-56 bg-indigo-500 opacity-40" />
        <div className="glow-blob -bottom-24 left-1/3 h-56 w-56 bg-cyan-400 opacity-20" />
        <div className="relative flex flex-wrap items-end justify-between gap-6">
          <div className="min-w-0">
            <div className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-300/80">Dashboard</div>
            <h1 className="text-gradient mt-2 text-3xl font-bold leading-tight tracking-tight sm:text-4xl">
              {greeting()}{user?.name ? `, ${user.name.split(" ")[0]}` : ""}
            </h1>
            <p className="mt-2 max-w-xl text-sm text-slate-400">Files, notes, links and images from all your devices, encrypted at rest and shared on your terms.</p>
          </div>
        </div>
        <div className="relative mt-6 grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
          {QUICK_ACTIONS.map((a) => (
            <Link
              key={a.to}
              to={a.to}
              className="group flex flex-col items-start gap-2.5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3 transition-all sm:flex-row sm:items-center sm:gap-3 duration-200 hover:-translate-y-0.5 hover:border-white/20 hover:bg-white/[0.06]"
            >
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] ${a.tone}`}>
                <Icon name={a.icon} size={18} />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-white">{a.label}</span>
                <span className="hidden truncate text-[11px] text-slate-500 sm:block">{a.hint}</span>
              </span>
              <Icon name="arrowRight" size={14} className="ml-auto hidden shrink-0 text-slate-600 transition group-hover:translate-x-0.5 group-hover:text-slate-300 sm:block" />
            </Link>
          ))}
        </div>
      </section>

      {loading ? (
        <div className="flex justify-center py-16">
          <Spinner size={26} />
        </div>
      ) : (
        <div className="space-y-7">
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <StatCard label="Items" value={items.length} sub="across all types" icon="folder" tone="indigo" />
            <StatCard label="Storage used" value={humanSize(storage)} sub="sum of all items" icon="drive" tone="cyan" />
            <StatCard label="Downloads" value={downloads} sub="total download count" icon="download" tone="emerald" />
            <Link to={can("devices.manage") ? "/admin/devices" : "/profile"} className="block" title="Open devices">
              <StatCard label="Devices" value={devices} sub={can("devices.manage") ? "active sessions, view all" : "signed in to your account"} icon="smartphone" tone="violet" />
            </Link>
          </div>

          <section>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
                <Icon name="star" size={18} className="text-amber-400" />
                Quick Links
              </h2>
              <Badge tone="info">{pinned.length} pinned</Badge>
            </div>
            {pinned.length === 0 ? (
              <Empty icon="star" title="Nothing pinned yet" hint="Pin a file, note, link or image to reach it from here." />
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                {pinned.map((p) => (
                  <Card key={p.id} className="hover-lift group p-4">
                    <div className="flex items-start justify-between gap-2">
                      <Link to={itemHref(p)} className="flex min-w-0 flex-1 items-center gap-2.5 transition hover:opacity-90">
                        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br ${typeTone(p)}`}>
                          <Icon name={typeIcon(p)} size={17} />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-white" title={p.name}>{p.name}</div>
                          <div className="flex items-center gap-1 text-[11px] text-slate-500">
                            <span>{humanSize(p.size)}</span>
                            <span aria-hidden="true">·</span>
                            <Icon name="download" size={11} />
                            <span>{p.downloads}</span>
                          </div>
                        </div>
                      </Link>
                      <button
                        onClick={() => void togglePin(p)}
                        title={p.pinned ? "Unpin" : "Pin"}
                        aria-label={p.pinned ? "Unpin" : "Pin"}
                        className={`shrink-0 rounded-lg p-1 transition hover:scale-110 hover:bg-white/5 ${p.pinned ? "text-amber-400" : "text-slate-600"}`}
                      >
                        <Icon name="star" size={15} filled={!!p.pinned} />
                      </button>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </section>

          <section>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
                <Icon name="clock" size={18} className="text-slate-400" />
                Recent activity
              </h2>
              <div className="flex items-center gap-3">
                {can("logs.view") && (
                  <Link to="/admin/logs" className="inline-flex items-center gap-1 text-xs text-slate-500 transition hover:text-slate-300">
                    <Icon name="history" size={12} /> Activity
                  </Link>
                )}
                <Link to="/files" className="inline-flex items-center gap-1 text-xs text-indigo-400 transition hover:text-indigo-300">
                  View all
                  <Icon name="arrowRight" size={13} />
                </Link>
              </div>
            </div>
            {recent.length === 0 ? (
              <Empty title="No items yet" hint="Upload a file, drop a note or share a link to get started." />
            ) : (
              <Card className="divide-y divide-white/[0.05] overflow-hidden">
                {recent.map((it) => (
                  <Link key={it.id} to={itemHref(it)} className="group flex items-center gap-3.5 px-4 py-3 transition hover:bg-white/[0.035]">
                    <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br ${typeTone(it)}`}>
                      <Icon name={typeIcon(it)} size={17} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-slate-100" title={it.name}>{it.name}</div>
                      <ItemMeta item={it} />
                    </div>
                    {it.pinned ? (
                      <Badge tone="warn">
                        <Icon name="star" size={11} filled />
                        pinned
                      </Badge>
                    ) : null}
                  </Link>
                ))}
              </Card>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
