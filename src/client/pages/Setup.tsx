import { useMemo, useState } from "react";
import { api, type Status } from "../api";
import { Icon } from "../icons";
import { Btn, Input, Label, useToast } from "../ui";
import { DotPattern } from "../components/magic";
import { quickHints } from "../device";

/**
 * First run: choose the superadmin password. Nothing is generated and no PIN
 * is asked. On the host machine the password is all it takes; from another
 * device the one-time setup code (server console or tray icon) is needed too.
 */
export default function Setup({ status, onDone }: { status: Status; onDone: () => Promise<void> }) {
  const { push } = useToast();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [code, setCode] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const local = status.setupLocal === true;
  const username = status.ownerUsername ?? "admin";

  const checks = useMemo(
    () => [
      { ok: password.length >= 10, label: "At least 10 characters" },
      { ok: /[a-z]/i.test(password) && /[^a-z]/i.test(password), label: "Letters and at least one digit or symbol" },
      { ok: !!password && !password.toLowerCase().includes(username), label: `Does not contain "${username}"` },
      { ok: !!password && password === confirm, label: "Both entries match" },
    ],
    [password, confirm, username],
  );
  const ready = checks.every((c) => c.ok) && (local || code.replace(/\D/g, "").length >= 12);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      await api.setupOwner({ password, setupCode: local ? undefined : code.trim(), name: name.trim() || undefined, deviceName: quickHints().name as string | undefined });
      push("ok", "Superadmin ready - welcome!");
      await onDone();
    } catch (err: any) {
      setError(err?.message ?? "Setup failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="anim-page relative flex min-h-screen items-center justify-center overflow-hidden px-4 py-10">
      <DotPattern className="opacity-60" />
      <div className="pointer-events-none absolute -top-32 left-1/2 h-96 w-[42rem] -translate-x-1/2 rounded-full bg-indigo-600/20 blur-[110px]" />
      <form onSubmit={submit} className="glass relative w-full max-w-md rounded-2xl p-7">
        <div className="mb-5 flex items-center gap-3">
          <div className="anim-glow flex h-12 w-12 items-center justify-center rounded-2xl border border-indigo-500/40 bg-indigo-500/10 text-indigo-300">
            <Icon name="shieldCheck" size={24} />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-white">Set up {status.appName}</h1>
            <p className="text-xs text-slate-400">Choose the password of the superadmin account.</p>
          </div>
        </div>

        <div className="mb-4 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-xs leading-relaxed text-slate-400">
          The superadmin is the one account that can do everything, including creating admin groups for other people. Its username is{" "}
          <span className="mono rounded bg-black/30 px-1.5 py-0.5 text-slate-200">{username}</span>. No password was generated - only you know the one you choose here.
        </div>

        <div className="space-y-3">
          <div>
            <Label>Display name (optional)</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Superadmin" maxLength={40} autoComplete="name" />
          </div>
          <div>
            <Label>Password</Label>
            <div className="relative">
              <Input type={show ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" autoFocus />
              <button type="button" onClick={() => setShow((v) => !v)} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200" aria-label={show ? "Hide password" : "Show password"}>
                <Icon name={show ? "eyeOff" : "eye"} size={14} />
              </button>
            </div>
          </div>
          <div>
            <Label>Repeat password</Label>
            <Input type={show ? "text" : "password"} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          </div>
          <ul className="grid gap-1 text-[11px]">
            {checks.map((c) => (
              <li key={c.label} className={`flex items-center gap-1.5 ${c.ok ? "text-emerald-300" : "text-slate-500"}`}>
                <Icon name={c.ok ? "check" : "x"} size={12} /> {c.label}
              </li>
            ))}
          </ul>

          {!local && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3">
              <Label>Setup code</Label>
              <Input value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d-]/g, "").slice(0, 14))} placeholder="1234-5678-9012" inputMode="numeric" className="mono tracking-widest" />
              <p className="mt-1.5 text-[11px] leading-relaxed text-amber-100/70">
                You are not on the host machine, so prove you have access to it: the code is in the server console window and in the FYRDrop tray icon menu. Or open{" "}
                <span className="mono">http://localhost</span> on the host to skip this.
              </p>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              <Icon name="alert" size={14} className="mt-0.5 shrink-0" /> {error}
            </div>
          )}

          <Btn type="submit" className="w-full" disabled={!ready || busy}>
            <Icon name="check" size={15} /> {busy ? "Setting up…" : "Finish setup and sign in"}
          </Btn>
          <p className="text-center text-[11px] text-slate-500">The instance PIN is off. You can turn it on later under Admin › Settings; it is then shown in your profile and in the tray icon.</p>
        </div>
      </form>
    </div>
  );
}
