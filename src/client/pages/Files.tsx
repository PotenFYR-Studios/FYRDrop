import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { api, fileFingerprint, humanSize, isHttpUrl, PAUSE, runLimited, timeAgo, uploadFile, zipUrl, type GroupSummary, type Item, type PendingUpload, type RemoteItem } from "../api";
import { BundleCard, groupBundles, type Bundle } from "../components/Bundles";
import { Badge, Btn, Card, Empty, ItemMeta, Label, Modal, PageHeader, Progress, Spinner, useSync, useToast } from "../ui";
import { Icon, mimeIcon } from "../icons";
import ShareWizard from "./ShareWizard";
import { AccessChips, AccessDialog, PreviewModal, UploadAccessDialog, type AccessState, type BundleChoice, defaultAccess, toPayload } from "../components/Access";

type UploadJob = { id: string; name: string; pct: number };
type Tab = "all" | "file" | "image";

export default function Files() {
  const { push } = useToast();
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<Item[]>([]);
  const [remoteItems, setRemoteItems] = useState<RemoteItem[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [expiresDays, setExpiresDays] = useState(0);
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState<File[]>([]);
  const [shareItem, setShareItem] = useState<Item | null>(null);
  const [preview, setPreview] = useState<Item | null>(null);
  const [accessItem, setAccessItem] = useState<Item | null>(null);
  const [metaItem, setMetaItem] = useState<Item | null>(null);
  const [metaGroup, setMetaGroup] = useState("");
  const [metaCategory, setMetaCategory] = useState("");
  const [metaLabels, setMetaLabels] = useState("");
  const [metaBusy, setMetaBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupId, setGroupId] = useState("");
  const [category, setCategory] = useState("");
  const [labels, setLabels] = useState("");
  const [params] = useSearchParams();
  const groupFilter = params.get("group") ?? "";
  const [categoryFilter, setCategoryFilter] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const jobsRef = useRef(new Map<string, AbortController>());
  const [unfinished, setUnfinished] = useState<PendingUpload[]>([]);
  const resumeRef = useRef<HTMLInputElement>(null);
  const [resumeTarget, setResumeTarget] = useState<PendingUpload | null>(null);
  const activeFingerprints = useRef(new Set<string>());

  // Leaving the page pauses anything still in flight; the server keeps the parts
  // and the upload shows up under "Unfinished uploads" next time.
  useEffect(
    () => () => {
      for (const c of jobsRef.current.values()) c.abort(PAUSE);
      jobsRef.current.clear();
    },
    [],
  );

  const reloadUnfinished = useCallback(() => {
    api
      .pendingUploads()
      .then((r) => setUnfinished(r.uploads.filter((u) => !activeFingerprints.current.has(u.fingerprint))))
      .catch(() => {});
  }, []);
  useEffect(() => reloadUnfinished(), [reloadUnfinished]);

  const reload = useCallback(async () => {
    try {
      const [files, imgs] = await Promise.all([api.items("file"), api.items("image")]);
      const all = [...files.items, ...imgs.items].sort((a, b) => b.createdAt - a.createdAt);
      setItems(all);
    } catch (e: any) {
      push("err", e.message ?? "Failed to load files");
    } finally {
      setLoading(false);
    }
  }, [push]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useSync(() => void reload());

  // Paste files/images straight into the page (Ctrl+V), not just drag & drop.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) {
        e.preventDefault();
        setPending(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  const visible = items.filter((i) => {
    if (tab !== "all" && i.type !== tab) return false;
    if (groupFilter && i.groupId !== groupFilter) return false;
    if (categoryFilter && i.category !== categoryFilter) return false;
    return true;
  });

  const categories = [...new Set(items.map((i) => i.category).filter(Boolean))].sort();

  useEffect(() => {
    api
      .groups()
      .then((r) => setGroups(r.groups))
      .catch(() => {});
    api
      .remoteItems()
      .then((r) => setRemoteItems(r.items))
      .catch(() => {});
  }, []);

  const runUpload = async (files: File[], access: AccessState | null, resumeId?: string, bundle?: BundleChoice) => {
    if (files.length === 0) return;
    const payload = toPayload(access ?? defaultAccess());
    let failed = 0;
    // Two at a time keeps memory and the uplink sane on phones / small servers.
    await runLimited(files, 2, async (file) => {
      const job: UploadJob = { id: `${file.name}-${file.size}-${Math.random()}`, name: file.name, pct: 0 };
      const controller = new AbortController();
      const fp = fileFingerprint(file);
      jobsRef.current.set(job.id, controller);
      activeFingerprints.current.add(fp);
      setUnfinished((u) => u.filter((x) => x.fingerprint !== fp && x.uploadId !== resumeId));
      setJobs((j) => [...j, job]);
      try {
        await uploadFile(file, {
          expiresDays,
          access: payload,
          groupId: groupId || undefined,
          category: category.trim() || undefined,
          labels: labels.trim() || undefined,
          signal: controller.signal,
          resumeId,
          batchId: bundle?.batchId || undefined,
          batchName: bundle?.batchName || undefined,
          onResumed: (pct) => push("info", `${file.name}: resuming at ${pct}%`),
          onProgress: (pct) => setJobs((j) => j.map((x) => (x.id === job.id ? { ...x, pct } : x))),
        });
      } catch (e: any) {
        failed++;
        if (e?.name === "AbortError") {
          if (controller.signal.reason === PAUSE) push("info", `${file.name}: paused - resume it any time`);
          else push("info", `${file.name}: cancelled`);
        } else push("err", `${file.name}: ${e.message ?? "upload failed"}`);
      } finally {
        jobsRef.current.delete(job.id);
        activeFingerprints.current.delete(fp);
        setJobs((j) => j.filter((x) => x.id !== job.id));
      }
    });
    if (failed === 0) push("ok", files.length === 1 ? "Upload complete" : bundle?.batchId ? `${files.length} files uploaded as one bundle` : `${files.length} files uploaded`);
    else if (failed < files.length) push("info", "Upload finished with errors");
    void reload();
    reloadUnfinished();
  };

  const pickResume = (u: PendingUpload) => {
    setResumeTarget(u);
    resumeRef.current?.click();
  };

  const onResumePicked = (file: File | undefined) => {
    const target = resumeTarget;
    setResumeTarget(null);
    if (!file || !target) return;
    if (file.size !== target.size) {
      push("err", `That file is ${humanSize(file.size)}, the unfinished upload is ${humanSize(target.size)}. Pick the original file.`);
      return;
    }
    // Renamed copies are fine as long as the size matches; the server keeps the original name.
    const same = new File([file], target.name, { type: file.type || target.mime, lastModified: file.lastModified });
    void runUpload([same], null, target.uploadId);
  };

  const discardUnfinished = async (u: PendingUpload) => {
    if (!window.confirm(`Discard the unfinished upload of "${u.name}"? The ${humanSize(u.receivedBytes)} already sent will be deleted.`)) return;
    try {
      await api.abortChunked(u.uploadId);
      setUnfinished((list) => list.filter((x) => x.uploadId !== u.uploadId));
    } catch (e: any) {
      push("err", e?.message ?? "Could not discard that upload");
    }
  };

  const replicate = async (it: Item) => {
    try {
      const r = await api.replicateItem(it.id);
      push("ok", `Copy placed on ${r.node.name}`);
    } catch (e: any) {
      push("err", e?.message ?? "Could not place a copy");
    }
  };

  const toggleSel = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const bulkDelete = async () => {
    if (selected.size === 0) return;
    if (!window.confirm(`Move ${selected.size} item(s) to trash? They stay recoverable for 30 days.`)) return;
    for (const id of selected) {
      try {
        await api.deleteItem(id);
      } catch {
        /* keep going */
      }
    }
    push("ok", `${selected.size} item(s) moved to trash`);
    setSelected(new Set());
    void reload();
  };

  const bulkMove = async (gid: string) => {
    if (!gid || selected.size === 0) return;
    for (const id of selected) {
      try {
        await api.updateItemMeta(id, { groupId: gid });
      } catch {
        /* keep going */
      }
    }
    push("ok", `Moved ${selected.size} item(s)`);
    setSelected(new Set());
    void reload();
  };

  const openMeta = (it: Item) => {
    setMetaItem(it);
    setMetaGroup(it.groupId || "");
    setMetaCategory(it.category || "");
    setMetaLabels(it.labels || "");
  };

  const saveMeta = async () => {
    if (!metaItem) return;
    setMetaBusy(true);
    try {
      const r = await api.updateItemMeta(metaItem.id, {
        groupId: metaGroup,
        category: metaCategory.trim(),
        labels: metaLabels.trim(),
      });
      setItems((list) => list.map((x) => (x.id === r.item.id ? r.item : x)));
      setMetaItem(null);
      push("ok", "Item details updated");
    } catch (e: any) {
      push("err", e?.message ?? "Could not update this item");
    } finally {
      setMetaBusy(false);
    }
  };

  const cancelUpload = (jobId: string) => {
    jobsRef.current.get(jobId)?.abort();
  };

  const pauseUpload = (jobId: string) => {
    jobsRef.current.get(jobId)?.abort(PAUSE);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length) setPending(files);
  };

  const onDragOver = (e: DragEvent) => {
    // A file drag always exposes "Files"; text/link drags must keep working.
    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };

  const openItem = (item: Item) => {
    if (item.type === "url") {
      if (isHttpUrl(item.preview)) window.open(item.preview, "_blank", "noopener,noreferrer");
      else push("err", "This link has no valid destination");
      return;
    }
    setPreview(item);
  };

  const togglePin = async (item: Item) => {
    try {
      await api.setPin(item.id, !item.pinned);
    } catch (e: any) {
      push("err", e.message ?? "Failed to update pin");
    }
  };

  const remove = async (item: Item) => {
    if (!window.confirm(`Move "${item.name}" to trash? It stays recoverable for 30 days.`)) return;
    try {
      await api.deleteItem(item.id);
      push("ok", "Moved to trash");
      void reload();
    } catch (e: any) {
      push("err", e.message ?? "Delete failed");
    }
  };

  const renderRow = (it: Item) => (
    <div key={it.id} className="group flex flex-wrap items-center gap-x-3 gap-y-2 p-4 transition hover:bg-white/[0.03] lg:flex-nowrap">
      <input
        type="checkbox"
        checked={selected.has(it.id)}
        onChange={() => toggleSel(it.id)}
        onClick={(e) => e.stopPropagation()}
        className="h-3.5 w-3.5 shrink-0 accent-indigo-500"
        aria-label={`Select ${it.name}`}
      />
      <button onClick={() => openItem(it)} className="shrink-0 text-slate-500 transition hover:text-indigo-300" title="Open preview">
        <Icon name={mimeIcon(it.mime, it.name)} size={20} />
      </button>
      <div className="min-w-[9rem] flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => openItem(it)} className="truncate text-left text-sm font-medium text-slate-100 hover:text-white hover:underline" title={`Open ${it.name}`}>
            {it.name}
          </button>
          {it.pinned ? (
            <Badge tone="warn">
              <Icon name="star" size={11} filled />
            </Badge>
          ) : null}
          <AccessChips item={it} />
          {it.category && <span className="rounded-full border border-[#2a3247] px-2 py-0.5 text-[10px] text-slate-400">{it.category}</span>}
          {it.labels
            ? it.labels.split(",").filter(Boolean).slice(0, 3).map((l) => (
                <span key={l} className="rounded-full bg-white/[0.04] px-2 py-0.5 text-[10px] text-slate-500">#{l}</span>
              ))
            : null}
        </div>
        <ItemMeta item={it} />
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1 opacity-80 transition group-hover:opacity-100 sm:gap-1.5 lg:shrink-0 lg:flex-nowrap">
        <Btn size="sm" variant="soft" onClick={() => openItem(it)}>
          <Icon name="eye" size={14} /> Open
        </Btn>
        {(it.canWrite || it.canManage) && (
          <Btn size="sm" variant="soft" onClick={() => openMeta(it)} title="Group, category and labels">
            <Icon name="pencil" size={14} />
          </Btn>
        )}
        {it.canManage && (
          <Btn size="sm" variant="soft" onClick={() => setAccessItem(it)}>
            <Icon name="shield" size={14} /> Access
          </Btn>
        )}
        {it.canManage && (
          <Btn size="sm" variant="soft" onClick={() => void replicate(it)} ariaLabel="Place a copy on the emptiest cluster node" title="Place a copy on the emptiest cluster node">
            <Icon name="globe" size={14} />
          </Btn>
        )}
        {it.canManage && it.type !== "url" && (
          <Btn size="sm" variant="soft" onClick={() => setShareItem(it)} ariaLabel="Share">
            <Icon name="share" size={14} />
          </Btn>
        )}
        <Btn size="sm" variant="soft" href={`/api/items/${it.id}/download`} ariaLabel={`Download ${it.name}`}>
          <Icon name="download" size={14} />
        </Btn>
        <button
          onClick={() => void togglePin(it)}
          title={it.pinned ? "Unpin" : "Pin"}
          aria-label={it.pinned ? "Unpin" : "Pin"}
          className={`rounded-lg p-1.5 transition hover:bg-white/5 ${it.pinned ? "text-amber-400" : "text-slate-500 hover:text-amber-300"}`}
        >
          <Icon name="star" size={16} filled={!!it.pinned} />
        </button>
        {it.canDelete && (
          <button
            onClick={() => void remove(it)}
            title="Delete"
            aria-label="Delete"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-red-500/10 hover:text-red-300"
          >
            <Icon name="trash" size={15} />
          </button>
        )}
      </div>
    </div>
  );

  // Consecutive single items share one card; a bundle is its own card.
  const entries = groupBundles(visible);
  const blocks: ({ kind: "singles"; items: Item[] } | { kind: "bundle"; bundle: Bundle })[] = [];
  for (const e of entries) {
    const last = blocks[blocks.length - 1];
    if (e.kind === "bundle") blocks.push(e);
    else if (last?.kind === "singles") last.items.push(e.item);
    else blocks.push({ kind: "singles", items: [e.item] });
  }

  const toggleBundle = (b: Bundle) =>
    setSelected((sel) => {
      const n = new Set(sel);
      const all = b.items.every((i) => n.has(i.id));
      for (const i of b.items) {
        if (all) n.delete(i.id);
        else n.add(i.id);
      }
      return n;
    });

  const tabs: { key: Tab; label: string }[] = [
    { key: "all", label: "All" },
    { key: "file", label: "Files" },
    { key: "image", label: "Images" },
  ];

  return (
    <div className="anim-page">
      <PageHeader title="Files" subtitle="Upload, paste or drop files. Things you add together are kept as one bundle; single files stay on their own." />

      <Card
        className={`mb-5 border-2 border-dashed p-5 transition-all duration-200 sm:p-6 ${
          dragging ? "border-indigo-500 bg-indigo-500/10" : "border-[#2a3247] hover:border-indigo-500/50"
        }`}
        onClick={() => inputRef.current?.click()}
        onDragOver={onDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) setPending(files);
            e.target.value = "";
          }}
        />
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${dragging ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-300" : "border-[#2a3247] bg-white/[0.03] text-slate-400"}`}>
              <Icon name="upload" size={20} />
            </span>
            <div className="min-w-0">
              <div className="font-medium text-white">{dragging ? "Release to upload" : "Drag and drop, paste, or click to browse"}</div>
              <div className="mt-0.5 text-xs text-slate-500">Several files at once stay together as one bundle · Ctrl+V works on this page</div>
            </div>
            <button
              onClick={(e) => {
                e.stopPropagation();
                folderRef.current?.click();
              }}
              className="whitespace-nowrap rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[11px] text-slate-400 transition hover:border-indigo-400/40 hover:text-slate-200"
            >
              Upload folder
            </button>
            <input
              ref={folderRef}
              type="file"
              multiple
              className="hidden"
              // @ts-expect-error non-standard but supported by Chromium and WebKit
              webkitdirectory=""
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length) {
                  setPending(
                    picked.map((f) => {
                      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
                      return new File([f], rel.replace(/\//g, "__"), { type: f.type || "application/octet-stream", lastModified: f.lastModified });
                    }),
                  );
                }
                e.target.value = "";
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-1 rounded-xl border border-[#2a3247] bg-[#12161f] p-1">
              <span className="px-2 text-[10px] uppercase tracking-wide text-slate-500">Expires</span>
              {[0, 1, 7, 30].map((d) => (
                <button
                  key={d}
                  onClick={() => setExpiresDays(d)}
                  className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                    expiresDays === d ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {d === 0 ? "Never" : `${d}d`}
                </button>
              ))}
            </div>
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="h-8 rounded-lg border border-[#2a3247] bg-[#12161f] px-2 text-xs text-slate-200 outline-none focus:border-indigo-500"
              aria-label="Group"
            >
              <option value="">Default group</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Category"
              maxLength={60}
              className="h-8 w-24 rounded-lg border border-[#2a3247] bg-[#12161f] px-2 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-indigo-500"
              aria-label="Category"
            />
            <input
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="labels, comma separated"
              className="h-8 w-44 rounded-lg border border-[#2a3247] bg-[#12161f] px-2 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-indigo-500"
              aria-label="Labels"
            />
          </div>
        </div>
      </Card>

      {jobs.length > 0 && (
        <Card className="mb-6 space-y-3 p-4">
          {jobs.map((job) => (
            <div key={job.id}>
              <div className="mb-1 flex justify-between gap-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5 text-slate-200" title={job.name}>
                  <Icon name="upload" size={12} className="shrink-0 text-slate-500" />
                  <span className="truncate">{job.name}</span>
                </span>
                <span className="text-slate-500">{job.pct}%</span>
                <button
                  onClick={() => pauseUpload(job.id)}
                  className="rounded px-1 text-[11px] text-slate-500 transition hover:bg-white/5 hover:text-slate-200"
                  aria-label={`Pause ${job.name}`}
                  title="Pause - the parts already sent are kept"
                >
                  Pause
                </button>
                <button
                  onClick={() => cancelUpload(job.id)}
                  className="rounded p-0.5 text-slate-500 transition hover:bg-white/5 hover:text-red-300"
                  aria-label={`Cancel ${job.name}`}
                  title="Cancel upload"
                >
                  <Icon name="x" size={13} />
                </button>
              </div>
              <Progress pct={job.pct} />
            </div>
          ))}
        </Card>
      )}

      <input
        ref={resumeRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          onResumePicked(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {unfinished.length > 0 && (
        <Card className="mb-6 p-4">
          <div className="mb-3 flex items-center gap-2 text-sm font-medium text-white">
            <Icon name="history" size={15} className="text-amber-300" />
            Unfinished uploads
            <span className="text-xs font-normal text-slate-500">pick the same file again to continue where it stopped</span>
          </div>
          <div className="space-y-3">
            {unfinished.map((u) => {
              const pct = Math.round((u.receivedBytes / u.size) * 100);
              return (
                <div key={u.uploadId}>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 flex-1 truncate text-slate-200" title={u.name}>{u.name}</span>
                    <span className="text-slate-500">
                      {humanSize(u.receivedBytes)} of {humanSize(u.size)} · {timeAgo(u.lastActivity)}
                    </span>
                    <Btn size="sm" variant="soft" onClick={() => pickResume(u)} disabled={u.finishing}>
                      Resume
                    </Btn>
                    <Btn size="sm" variant="ghost" onClick={() => void discardUnfinished(u)} disabled={u.finishing}>
                      Discard
                    </Btn>
                  </div>
                  <Progress pct={pct} />
                </div>
              );
            })}
          </div>
        </Card>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`rounded-xl border px-4 py-1.5 text-sm font-medium transition ${
              tab === t.key
                ? "border-indigo-500 bg-indigo-500/15 text-white"
                : "border-[#2a3247] text-slate-400 hover:border-indigo-500/50 hover:text-slate-200"
            }`}
          >
            {t.label}
          </button>
        ))}
        {categories.length > 0 && (
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="h-8 rounded-lg border border-[#2a3247] bg-[#12161f] px-2 text-xs text-slate-300 outline-none focus:border-indigo-500"
            aria-label="Filter by category"
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        )}
        <label className="ml-1 inline-flex items-center gap-1.5 text-[11px] text-slate-500">
          <input
            type="checkbox"
            checked={visible.length > 0 && visible.every((i) => selected.has(i.id))}
            onChange={(e) => setSelected(e.target.checked ? new Set(visible.map((i) => i.id)) : new Set())}
            className="h-3.5 w-3.5 accent-indigo-500"
            aria-label="Select all"
          />
          select
        </label>
        <span className="ml-auto text-[11px] text-slate-500">
          {visible.length} {visible.length === 1 ? "item" : "items"}
          {visible.length > 0 ? ` · ${humanSize(visible.reduce((n, i) => n + i.size, 0))}` : ""}
        </span>
      </div>

      {selected.size > 0 && (
        <Card className="mb-3 flex flex-wrap items-center gap-2 px-3 py-2">
          <span className="text-xs text-slate-300">{selected.size} selected</span>
          <select
            onChange={(e) => {
              const v = e.target.value;
              e.currentTarget.value = "";
              if (v) void bulkMove(v);
            }}
            className="h-8 rounded-lg border border-[#2a3247] bg-[#12161f] px-2 text-xs text-slate-300"
            aria-label="Move selected to group"
          >
            <option value="">Move to group…</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          {selected.size > 1 && (
            <Btn size="sm" variant="soft" href={zipUrl([...selected])} title="Download the selected items as one .zip">
              <Icon name="archive" size={13} /> Download zip
            </Btn>
          )}
          <Btn size="sm" variant="danger" onClick={() => void bulkDelete()}>
            <Icon name="trash" size={13} /> Move to trash
          </Btn>
          <Btn size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Btn>
        </Card>
      )}

      {loading ? (
        <div className="flex justify-center py-16">
          <Spinner size={26} />
        </div>
      ) : visible.length === 0 ? (
        <Empty icon="folder" title="No files here yet" hint="Upload something above and it will appear on every device instantly." />
      ) : (
        <div className="space-y-3">
          {blocks.map((b) =>
            b.kind === "bundle" ? (
              <BundleCard
                key={b.bundle.key}
                bundle={b.bundle}
                onChanged={() => void reload()}
                select={{
                  state: b.bundle.items.every((i) => selected.has(i.id)) ? "all" : b.bundle.items.some((i) => selected.has(i.id)) ? "some" : "none",
                  onToggle: () => toggleBundle(b.bundle),
                }}
              >
                {b.bundle.items.map(renderRow)}
              </BundleCard>
            ) : (
              <Card key={b.items[0]!.id} className="divide-y divide-[#1c2334] overflow-hidden">
                {b.items.map(renderRow)}
              </Card>
            ),
          )}
        </div>
      )}

      {remoteItems.length > 0 && (
        <Card className="mt-6 overflow-hidden">
          <div className="flex items-center gap-2 border-b border-[#1c2334] bg-white/[0.02] px-4 py-2.5">
            <Icon name="globe" size={15} className="text-cyan-300" />
            <span className="text-sm font-medium text-slate-200">From linked instances</span>
            <Badge tone="info">{remoteItems.length}</Badge>
          </div>
          <div className="divide-y divide-[#161c28]">
            {remoteItems.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Icon name={mimeIcon(r.mime, r.name)} size={18} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-slate-100">{r.name}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-slate-500">
                    <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-300">{r.remoteNodeName}</span>
                    <span>{humanSize(r.size)}</span>
                    {r.category && <span>· {r.category}</span>}
                  </div>
                </div>
                <Btn size="sm" variant="soft" href={`/api/remote/${r.remoteNode}/item/${r.remoteId}/download`}>
                  <Icon name="download" size={14} /> Download
                </Btn>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Modal open={metaItem !== null} onClose={() => setMetaItem(null)} title={metaItem ? `Edit ${metaItem.name}` : "Edit item"}>
        <div className="space-y-3">
          <div>
            <Label>Group</Label>
            <select
              value={metaGroup}
              onChange={(e) => setMetaGroup(e.target.value)}
              className="w-full rounded-xl border border-[#2a3247] bg-[#12161f] px-3 py-2 text-sm text-slate-200 outline-none focus:border-indigo-500"
            >
              <option value="">Default group</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </div>
          <div>
            <Label>Category</Label>
            <input
              value={metaCategory}
              onChange={(e) => setMetaCategory(e.target.value)}
              maxLength={60}
              placeholder="Docs, Photos, Invoices…"
              className="w-full rounded-xl border border-[#2a3247] bg-[#12161f] px-3 py-2 text-sm text-slate-200 outline-none placeholder:text-slate-600 focus:border-indigo-500"
            />
          </div>
          <div>
            <Label>Labels</Label>
            <input
              value={metaLabels}
              onChange={(e) => setMetaLabels(e.target.value)}
              placeholder="comma, separated"
              className="w-full rounded-xl border border-[#2a3247] bg-[#12161f] px-3 py-2 text-sm text-slate-200 outline-none placeholder:text-slate-600 focus:border-indigo-500"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Btn variant="ghost" onClick={() => setMetaItem(null)}>Cancel</Btn>
            <Btn onClick={() => void saveMeta()} disabled={metaBusy}>
              {metaBusy ? <Spinner size={14} /> : <Icon name="check" size={14} />} Save
            </Btn>
          </div>
        </div>
      </Modal>

      <UploadAccessDialog
        files={pending}
        open={pending.length > 0}
        onClose={() => setPending([])}
        onConfirm={(access, bundle) => {
          const files = pending;
          setPending([]);
          void runUpload(files, access, undefined, bundle);
        }}
      />
      <PreviewModal item={preview} open={preview !== null} onClose={() => setPreview(null)} />
      <AccessDialog
        item={accessItem}
        open={accessItem !== null}
        onClose={() => setAccessItem(null)}
        onSaved={(updated) => {
          setItems((list) => list.map((x) => (x.id === updated.id ? updated : x)));
          setShareItem((s) => (s && s.id === updated.id ? updated : s));
        }}
      />
      <ShareWizard item={shareItem} open={shareItem !== null} onClose={() => setShareItem(null)} />
    </div>
  );
}
