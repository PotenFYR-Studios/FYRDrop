import { useCallback, useEffect, useState } from "react";
import { api, humanSize, timeAgo, type Item } from "../api";
import { Icon, mimeIcon } from "../icons";
import { Btn, Card, Empty, PageHeader, Spinner, useToast } from "../ui";

const TRASH_DAYS = 30;

export default function Trash() {
  const { push } = useToast();
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [bulk, setBulk] = useState<"" | "restore" | "empty">("");

  const load = useCallback(async () => {
    try {
      const r = await api.trash();
      setItems(r.items);
    } catch (e: any) {
      push("err", e?.message ?? "Could not load trash");
    } finally {
      setLoading(false);
    }
  }, [push]);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (it: Item) => {
    setBusy(it.id);
    try {
      await api.restoreItem(it.id);
      push("ok", `Restored ${it.name}`);
      setItems((list) => list.filter((x) => x.id !== it.id));
    } catch (e: any) {
      push("err", e?.message ?? "Could not restore");
    } finally {
      setBusy(null);
    }
  };

  const purge = async (it: Item) => {
    if (!window.confirm(`Delete "${it.name}" forever? This cannot be undone.`)) return;
    setBusy(it.id);
    try {
      await api.purgeItem(it.id);
      push("ok", "Deleted forever");
      setItems((list) => list.filter((x) => x.id !== it.id));
    } catch (e: any) {
      push("err", e?.message ?? "Could not delete");
    } finally {
      setBusy(null);
    }
  };

  const restoreAll = async () => {
    setBulk("restore");
    try {
      const r = await api.restoreAllTrash();
      push("ok", r.restored === 1 ? "Restored 1 item" : `Restored ${r.restored} items`);
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Could not restore");
    } finally {
      setBulk("");
    }
  };

  const emptyTrash = async () => {
    if (!window.confirm(`Delete all ${items.length} item(s) in the trash forever? This cannot be undone.`)) return;
    setBulk("empty");
    try {
      const r = await api.emptyTrash();
      push("ok", r.purged === 1 ? "Deleted 1 item forever" : `Deleted ${r.purged} items forever`);
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Could not empty the trash");
    } finally {
      setBulk("");
    }
  };

  /** Whole days until the 30-day sweep removes an item. */
  const daysLeft = (deletedAt: number) => Math.max(0, Math.ceil((deletedAt + TRASH_DAYS * 86_400_000 - Date.now()) / 86_400_000));

  return (
    <div className="anim-page">
      <PageHeader
        title="Trash"
        subtitle="Deleted items stay here for 30 days. Restore them, or remove them for good."
        actions={
          items.length > 0 ? (
            <>
              <Btn size="sm" variant="soft" onClick={() => void restoreAll()} disabled={!!bulk}>
                {bulk === "restore" ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Restore all
              </Btn>
              <Btn size="sm" variant="danger" onClick={() => void emptyTrash()} disabled={!!bulk}>
                {bulk === "empty" ? <Spinner size={13} /> : <Icon name="trash" size={13} />} Empty trash
              </Btn>
            </>
          ) : undefined
        }
      />
      {loading ? (
        <div className="flex justify-center py-16"><Spinner size={26} /></div>
      ) : items.length === 0 ? (
        <Empty icon="trash" title="Trash is empty" hint="Items you delete land here for 30 days before they are removed." />
      ) : (
        <Card className="divide-y divide-[#161c28] overflow-hidden">
          {items.map((it) => (
            <div key={it.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Icon name={mimeIcon(it.mime, it.name)} size={18} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-slate-200">{it.name}</div>
                <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-slate-500">
                  <span>{humanSize(it.size)}</span>
                  {it.uploadedBy && <><span>·</span><span>{it.uploadedBy}</span></>}
                  {it.deletedAt && <><span>·</span><span>deleted {timeAgo(it.deletedAt)}</span></>}
                  {it.deletedAt && <><span>·</span><span>removed for good in {daysLeft(it.deletedAt)} day{daysLeft(it.deletedAt) === 1 ? "" : "s"}</span></>}
                </div>
              </div>
              <Btn size="sm" variant="soft" onClick={() => void restore(it)} disabled={busy === it.id || !!bulk}>
                <Icon name="refresh" size={13} /> Restore
              </Btn>
              <Btn size="sm" variant="danger" onClick={() => void purge(it)} disabled={busy === it.id || !!bulk}>
                <Icon name="trash" size={13} /> Delete forever
              </Btn>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
