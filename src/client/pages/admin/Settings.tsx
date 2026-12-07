import { useCallback, useEffect, useState } from "react";
import { api, copyText, timeAgo } from "../../api";
import { Icon } from "../../icons";
import { Badge, Btn, Card, Empty, Input, Label, Modal, PageHeader, Spinner, useToast, useSync } from "../../ui";
import type { AutostartState, UpdateCheck, UpdateStatus } from "../../api";
import MailSettings from "../../components/MailSettings";
import SystemConfigCard from "../../components/SystemConfigCard";
import HttpsCard from "../../components/HttpsCard";
import { useCan } from "../../App";

/** A 6-digit suggestion from the browser's CSPRNG (rejection sampling avoids modulo bias). */
function randomPin() {
  const buf = new Uint32Array(1);
  let n = 0;
  do {
    crypto.getRandomValues(buf);
    n = buf[0]!;
  } while (n >= 4_294_000_000);
  return String(100000 + (n % 900000));
}

function statusTone(status: string): "ok" | "bad" | "default" {
  if (status === "ok") return "ok";
  if (status === "never") return "default";
  return "bad";
}

/** Instance settings: identity, upload limits, the optional instance PIN, HTTP/HTTPS and system configuration. */
export default function AdminSettings() {
  const { push } = useToast();
  const can = useCan();
  const mayConfigure = can("settings.manage");
  const mayUpdate = can("updates.manage");

  // superadmin access
  const [ownerLocalOnly, setOwnerLocalOnly] = useState(false);
  const [isSuperadmin, setIsSuperadmin] = useState(false);
  const [onHost, setOnHost] = useState(false);
  const [accessBusy, setAccessBusy] = useState(false);

  // instance
  const [appName, setAppName] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [maxUploadMb, setMaxUploadMb] = useState(0);
  const [saveBusy, setSaveBusy] = useState(false);

  // pin
  const [oldPin, setOldPin] = useState("");
  const [showOldPin, setShowOldPin] = useState(false);
  const [newPin, setNewPin] = useState("");
  const [pinBusy, setPinBusy] = useState(false);
  const [pinEnabled, setPinEnabled] = useState(false);

  const reload = useCallback(() => {
    if (!mayConfigure) return;
    api
      .ownerSettings()
      .then((s) => {
        setOwnerLocalOnly(s.ownerLocalOnly);
        setIsSuperadmin(s.superadmin);
        setOnHost(s.yourIpIsLocal);
        setAppName(s.appName);
        setOwnerName(s.ownerName);
        setMaxUploadMb(s.maxUploadMb);
        setOldPin(s.pin || "");
        setPinEnabled(s.pinEnabled);
      })
      .catch((e) => push("err", e.message ?? "Failed to load settings"));
  }, [push, mayConfigure]);

  useEffect(reload, [reload]);

  const setLocalOnly = async (on: boolean) => {
    if (on && !window.confirm("Limit the superadmin to this machine? Signing in as the superadmin from any other device (phone, laptop, over the network) will be refused until you turn this off here.")) return;
    setAccessBusy(true);
    try {
      await api.saveSettings({ ownerLocalOnly: on });
      setOwnerLocalOnly(on);
      push("ok", on ? "The superadmin now works on the host machine only" : "The superadmin can sign in from any device again");
    } catch (e: any) {
      push("err", e?.message ?? "Could not change this");
    } finally {
      setAccessBusy(false);
    }
  };
  useSync(reload);

  const saveInstance = async () => {
    if (!appName.trim() || !ownerName.trim()) {
      push("err", "App name and owner name are required");
      return;
    }
    if (!Number.isFinite(maxUploadMb) || maxUploadMb < 1 || maxUploadMb > 64 * 1024) {
      push("err", "Max upload must be between 1 and 65536 MB");
      return;
    }
    setSaveBusy(true);
    try {
      await api.saveSettings({ appName: appName.trim(), ownerName: ownerName.trim(), maxUploadMb });
      push("ok", "Settings saved");
      reload();
    } catch (e: any) {
      push("err", e.message ?? "Save failed");
    } finally {
      setSaveBusy(false);
    }
  };

  const changePin = async () => {
    if (!/^\d{4,10}$/.test(newPin)) {
      push("err", "PINs must be 4-10 digits");
      return;
    }
    if (oldPin && oldPin === newPin) {
      push("err", "The new PIN must differ from the current one");
      return;
    }
    setPinBusy(true);
    try {
      await api.saveSettings({ newPin });
      setOldPin(newPin);
      push("ok", "PIN changed. Paired devices keep access; new devices need the new PIN.");
      setNewPin("");
    } catch (e: any) {
      push("err", e.message ?? "PIN change failed");
    } finally {
      setPinBusy(false);
    }
  };

  const setPinRequired = async (on: boolean) => {
    if (on && !/^\d{4,10}$/.test(newPin)) {
      push("err", "Choose a PIN of 4-10 digits");
      return;
    }
    if (!on && !window.confirm("Turn the instance PIN off? Anyone who can reach this address will see the sign-in page. Accounts and passwords keep protecting the data.")) return;
    setPinBusy(true);
    try {
      await api.saveSettings(on ? { pinEnabled: true, newPin } : { pinEnabled: false });
      push("ok", on ? "Instance PIN is on. New devices need it before they can sign in." : "Instance PIN is off. New devices go straight to the sign-in page.");
      setNewPin("");
      setShowOldPin(on);
      reload();
    } catch (e: any) {
      push("err", e.message ?? "Could not change the PIN setting");
    } finally {
      setPinBusy(false);
    }
  };

  return (
    <div>
      <PageHeader title="Settings" subtitle="Instance name, limits, sign-in PIN, HTTP/HTTPS and system configuration." />

      {mayConfigure && isSuperadmin && (
        <Card className="mb-6 p-5">
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-white">
            <Icon name="shieldCheck" size={15} className="text-indigo-300" />
            Superadmin access
            <Badge tone={ownerLocalOnly ? "warn" : "default"}>{ownerLocalOnly ? "host machine only" : "any device"}</Badge>
          </h2>
          <p className="mb-3 max-w-3xl text-xs leading-relaxed text-slate-500">
            By default the superadmin signs in from any device, like every other account. Turn this on to accept the superadmin only on the machine FYRDrop runs on
            (http://localhost / 127.0.0.1). Admins in admin groups keep working over the network, so day-to-day administration can be delegated while the keys to
            everything stay on the host. Behind a reverse proxy this needs "trust proxy" so the real client address is known.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {ownerLocalOnly ? (
              <Btn variant="soft" onClick={() => void setLocalOnly(false)} disabled={accessBusy}>
                <Icon name="globe" size={15} /> Allow the superadmin on every device
              </Btn>
            ) : (
              <Btn variant="soft" onClick={() => void setLocalOnly(true)} disabled={accessBusy || !onHost} title={onHost ? undefined : "Open FYRDrop on the host machine to turn this on"}>
                <Icon name="lock" size={15} /> Host machine only
              </Btn>
            )}
            {!onHost && !ownerLocalOnly && <span className="text-[11px] text-slate-500">Switch this on from the host machine (http://localhost), so you cannot lock yourself out.</span>}
          </div>
        </Card>
      )}

      {mayConfigure && isSuperadmin && <AutostartCard />}

      {mayConfigure && (
      <div className="mb-6 grid gap-5 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="mb-4 flex items-center gap-2 text-sm font-semibold text-white">
            <Icon name="settings" size={15} className="text-indigo-300" />
            Instance
          </h2>
          <div className="space-y-3">
            <div>
              <Label>App name</Label>
              <Input value={appName} onChange={(e) => setAppName(e.target.value)} placeholder="FYRDrop" />
            </div>
            <div>
              <Label>Owner name</Label>
              <Input value={ownerName} onChange={(e) => setOwnerName(e.target.value)} placeholder="Jon" />
            </div>
            <div>
              <Label>Max upload size (MB)</Label>
              <Input type="number" min={1} max={65536} value={maxUploadMb} onChange={(e) => setMaxUploadMb(Number(e.target.value))} />
            </div>
          </div>
          <div className="mt-4">
            <Btn onClick={() => void saveInstance()} disabled={saveBusy}>
              {saveBusy ? (
                "Saving…"
              ) : (
                <>
                  <Icon name="check" size={15} /> Save settings
                </>
              )}
            </Btn>
          </div>
        </Card>

        <Card className="p-5">
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-white">
            <Icon name="key" size={15} className="text-indigo-300" />
            Instance PIN
            <Badge tone={pinEnabled ? "ok" : "default"}>{pinEnabled ? "on" : "off"}</Badge>
          </h2>
          <p className="mb-4 text-xs leading-relaxed text-slate-500">
            {pinEnabled
              ? "A new device has to enter this shared PIN before it even sees the sign-in page. Accounts and passwords still apply after it."
              : "Off: anyone who can reach this address sees the sign-in page, and accounts with passwords protect the data. Turn the PIN on to add a shared code in front of the sign-in page, for example when the instance is reachable from the internet."}
          </p>
          <div className="space-y-3">
            {pinEnabled && (
              <div>
                <Label>Current PIN</Label>
                <div className="flex items-center gap-2 rounded-xl border border-[#2a3247] bg-[#12161f] px-3 py-2">
                  <span className="mono flex-1 text-sm tracking-[0.3em] text-slate-200">{showOldPin ? oldPin : "•".repeat(Math.max(4, oldPin.length))}</span>
                  <button type="button" onClick={() => setShowOldPin((v) => !v)} className="rounded-lg p-1 text-slate-500 hover:text-slate-200" title={showOldPin ? "Hide PIN" : "Show PIN"}>
                    <Icon name={showOldPin ? "eyeOff" : "eye"} size={14} />
                  </button>
                  <button type="button" onClick={() => void copyText(oldPin).then((ok) => push(ok ? "ok" : "err", ok ? "PIN copied" : "Clipboard blocked by the browser"))} className="rounded-lg p-1 text-slate-500 hover:text-slate-200" title="Copy PIN">
                    <Icon name="copy" size={14} />
                  </button>
                </div>
              </div>
            )}
            <div>
              <Label>{pinEnabled ? "New PIN" : "PIN to set"}</Label>
              <div className="flex gap-2">
                <Input
                  type={pinEnabled ? "password" : "text"}
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 10))}
                  placeholder="4-10 digits"
                  inputMode="numeric"
                  autoComplete="off"
                  className={pinEnabled ? "" : "mono tracking-[0.3em]"}
                />
                {!pinEnabled && (
                  <Btn variant="soft" onClick={() => setNewPin(randomPin())} title="Suggest a random 6-digit PIN">
                    <Icon name="sparkles" size={14} /> Random
                  </Btn>
                )}
              </div>
            </div>
          </div>
          <p className="mt-2 text-xs text-slate-500">
            {pinEnabled ? "Devices that are already signed in stay signed in; new devices need the PIN." : "Devices that are already signed in stay signed in. Give the PIN to the people who should be able to reach the sign-in page."}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {pinEnabled ? (
              <>
                <Btn variant="soft" onClick={() => void changePin()} disabled={pinBusy || !newPin}>
                  <Icon name="key" size={15} /> {pinBusy ? "Saving…" : "Change PIN"}
                </Btn>
                <Btn variant="ghost" onClick={() => void setPinRequired(false)} disabled={pinBusy}>
                  <Icon name="unlock" size={15} /> Turn the PIN off
                </Btn>
              </>
            ) : (
              <Btn onClick={() => void setPinRequired(true)} disabled={pinBusy || !/^\d{4,10}$/.test(newPin)}>
                <Icon name="lock" size={15} /> {pinBusy ? "Saving…" : "Turn the PIN on"}
              </Btn>
            )}
          </div>
        </Card>
      </div>

      )}

      {mayConfigure && (
        <>
          <HttpsCard />
          <SystemConfigCard />
          <MailSettings />
        </>
      )}
      {mayUpdate && (
        <div id="updates">
          <UpdateCard />
        </div>
      )}
    </div>
  );
}

/* ------------------------------- Autostart -------------------------------- */

const AUTOSTART_HOW: Record<string, string> = {
  "windows-run": "Windows starts FYRDrop.exe in the tray when you sign in. The same switch is in the tray menu.",
  "systemd-user": "A systemd user service runs FYRDrop. Same as ./fyrdrop.sh autostart on.",
  xdg: "Your desktop starts FYRDrop when you sign in. Same as ./fyrdrop.sh autostart on.",
  launchagent: "A LaunchAgent starts FYRDrop when you log in. Same as ./fyrdrop.sh autostart on.",
};

function AutostartCard() {
  const { push } = useToast();
  const [st, setSt] = useState<AutostartState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.autostart().then(setSt).catch(() => setSt({ supported: false, enabled: false, method: null, reason: "Could not read the startup setting." }));
  }, []);

  const toggle = async () => {
    if (!st) return;
    setBusy(true);
    try {
      const r = await api.setAutostart(!st.enabled);
      setSt(r);
      push("ok", r.enabled ? "FYRDrop now starts with this computer" : "FYRDrop no longer starts with this computer");
    } catch (e) {
      push("err", e instanceof Error ? e.message : "Could not change the startup setting");
      api.autostart().then(setSt).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-white">
            <Icon name="power" size={15} className="text-indigo-300" />
            Start on startup
            {st && <Badge tone={!st.supported ? "default" : st.enabled ? "ok" : "default"}>{!st.supported ? "not available" : st.enabled ? "on" : "off"}</Badge>}
          </h2>
          <p className="max-w-3xl text-xs leading-relaxed text-slate-500">
            {!st ? "Checking…" : st.supported ? (AUTOSTART_HOW[st.method ?? ""] ?? "Starts FYRDrop with this computer.") : st.reason}
          </p>
          {st?.note && <p className="mt-1.5 max-w-3xl text-[11px] text-slate-500">{st.note}</p>}
        </div>
        {st?.supported && (
          <button
            type="button"
            role="switch"
            aria-checked={st.enabled}
            aria-label="Start FYRDrop on startup"
            disabled={busy}
            onClick={() => void toggle()}
            className={`relative h-6 w-11 shrink-0 rounded-full border transition disabled:opacity-50 ${st.enabled ? "border-indigo-400/50 bg-indigo-500" : "border-white/10 bg-white/10"}`}
          >
            <span className={`absolute top-0.5 h-[18px] w-[18px] rounded-full bg-white shadow transition-all ${st.enabled ? "left-[22px]" : "left-0.5"}`} />
          </button>
        )}
      </div>
    </Card>
  );
}

/* -------------------------------- Updates --------------------------------- */

function UpdateCard() {
  const { push } = useToast();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [busy, setBusy] = useState<"check" | "stage" | "restart" | "cancel" | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [showNotes, setShowNotes] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await api.updateStatus());
    } catch (e: any) {
      push("err", e?.message ?? "Could not read the update state");
    }
  }, [push]);

  useEffect(() => {
    void load();
  }, [load]);

  const runCheck = async () => {
    setBusy("check");
    try {
      const res = await api.updateCheck();
      setCheck(res);
      if (res.error) push("err", res.error);
      else if (res.latest) push(res.updateAvailable ? "ok" : "info", res.updateAvailable ? `Version ${res.latest.version} is available` : "You are on the newest release");
      else push("info", `${res.current} is the latest published version`);
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Update check failed");
    } finally {
      setBusy(null);
    }
  };

  const stage = async (tag: string) => {
    setBusy("stage");
    try {
      await api.updateStage(tag);
      push("ok", "Release staged. A restart is required.");
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Could not stage the update");
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    setBusy("cancel");
    try {
      await api.updateCancel();
      push("ok", "Staged update discarded");
      await load();
    } catch (e: any) {
      push("err", e?.message ?? "Could not cancel");
    } finally {
      setBusy(null);
    }
  };

  const restart = async () => {
    setBusy("restart");
    setRestarting(true);
    try {
      await api.updateRestart();
    } catch {
      /* the server is going down; expected */
    }
    const started = Date.now();
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/health", { cache: "no-store" });
        if (res.ok) {
          clearInterval(timer);
          window.location.reload();
        }
      } catch {
        /* still restarting */
      }
      if (Date.now() - started > 90_000) {
        clearInterval(timer);
        setRestarting(false);
        setBusy(null);
      }
    }, 1500);
  };

  const pending = status?.pending ?? null;

  return (
    <>
      <Card className="mt-4 p-5">
        <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-white">
          <Icon name="download" size={15} className="text-indigo-300" /> Software update
          {status && <Badge tone="info">v{status.current}</Badge>}
          {status?.mode === "docker" && <Badge tone="default">docker</Badge>}
        </h2>
        <p className="mb-3 text-xs text-slate-500">
          Checks the public GitHub repository, stages the release, then asks for a restart. Nothing changes until you restart.
        </p>

        {status?.mode === "docker" && (
          <div className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] p-3 text-[11px] leading-relaxed text-amber-200/90">
            This instance runs in Docker. Update by pulling the new image and recreating the container:
            <pre className="mono mt-1.5 whitespace-pre-wrap break-all text-[11px] text-amber-100">{status.dockerHint}</pre>
          </div>
        )}

        {status?.lastFailure && (
          <div className="mb-3 rounded-xl border border-red-500/30 bg-red-500/[0.07] p-3 text-[11px] text-red-200/90">
            Last update failed: {status.lastFailure.error}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Btn size="sm" variant="soft" onClick={() => void runCheck()} disabled={busy !== null}>
            {busy === "check" ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Check for updates
          </Btn>
          {status && status.mode !== "docker" && (
            <span className="text-[11px] text-slate-500">
              {status.mode === "git" ? "Git checkout: updates fetch the tag and rebuild in place." : "Folder install: the release is built in a staging folder and swapped on restart."}
            </span>
          )}
        </div>

        {check && (
          <div className="mt-3 rounded-xl border border-[#232a3a] bg-[#12161f] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-300">
                Current {check.current}
                {check.latest ? ` · latest ${check.latest.version}` : " · no release published yet"}
              </span>
              {check.latest && check.updateAvailable && status?.mode !== "docker" && !pending && (
                <Btn size="sm" className="ml-auto" onClick={() => void stage(check.latest!.tag)} disabled={busy !== null}>
                  {busy === "stage" ? <Spinner size={13} /> : <Icon name="download" size={13} />} Update to {check.latest.version}
                </Btn>
              )}
              {check.latest && !check.updateAvailable && <Badge tone="ok">up to date</Badge>}
            </div>
            {check.latest?.notes && (
              <>
                <button onClick={() => setShowNotes((v) => !v)} className="mt-2 text-[11px] text-indigo-300 hover:text-indigo-200">
                  {showNotes ? "Hide release notes" : "Release notes"}
                </button>
                {showNotes && (
                  <pre className="mono mt-1.5 max-h-44 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-400">{check.latest.notes}</pre>
                )}
              </>
            )}
            {check.latest?.url && (
              <a href={check.latest.url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[11px] text-slate-500 hover:text-slate-300">
                Open on GitHub
              </a>
            )}
          </div>
        )}

        {pending && (
          <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-500/[0.08] p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-amber-100">
              <Icon name="alert" size={14} />
              <span>
                Version {pending.to} is staged. Restart is mandatory to finish the update.
              </span>
              <div className="ml-auto flex gap-2">
                <Btn size="sm" variant="ghost" onClick={() => void cancel()} disabled={busy !== null}>
                  Discard
                </Btn>
                <Btn size="sm" onClick={() => void restart()} disabled={busy !== null}>
                  {busy === "restart" || restarting ? <Spinner size={13} /> : <Icon name="power" size={13} />} Restart now
                </Btn>
              </div>
            </div>
          </div>
        )}

        {status && status.history.length > 0 && (
          <div className="mt-3">
            <div className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Update history</div>
            <ul className="space-y-1 text-[11px] text-slate-400">
              {status.history.slice(0, 5).map((h, i) => (
                <li key={i} className="mono">
                  {h.from} → {h.to} <span className="text-slate-600">· {timeAgo(h.at)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Modal
        open={!!pending && !restarting && busy !== "restart"}
        onClose={() => {}}
        title={pending ? `Restart required for ${pending.to}` : "Restart required"}
      >
        {pending && (
          <div className="space-y-3">
            <p className="text-sm text-slate-300">
              The new version is staged. FYRDrop has to restart before it runs. Until then this instance keeps serving{" "}
              {pending.from}.
            </p>
            <p className="text-xs text-slate-500">
              The restart helper starts the new process, deletes the previous tree, staging folders and downloaded archives, then
              the page reconnects on its own.
            </p>
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => void cancel()} disabled={busy !== null}>
                Discard update
              </Btn>
              <Btn onClick={() => void restart()} disabled={busy !== null}>
                {busy === "restart" ? <Spinner size={14} /> : <Icon name="power" size={14} />} Restart and finish
              </Btn>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
