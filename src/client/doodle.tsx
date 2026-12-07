import { memo, useId } from "react";

/**
 * Default profile pictures: a hand-drawn style doodle face generated from a
 * seed (the username, else the id, else the display name). The same account
 * always gets the same doodle on every device, with no image stored anywhere.
 * The superadmin gets a fixed doodle with a crown. An uploaded photo always wins.
 */

const INK = "#1f1a2e";
const HEADS = ["#fff7ed", "#fde68a", "#bbf7d0", "#c7d2fe", "#fbcfe8", "#bae6fd", "#fecaca", "#e9d5ff", "#d9f99d", "#fed7aa"];
const ACCENTS = ["#f472b6", "#22d3ee", "#a78bfa", "#34d399", "#fb923c", "#60a5fa", "#facc15", "#f87171"];

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: small, fast, deterministic. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A slightly wobbly circle, so the head looks drawn by hand. */
function blob(r: () => number, cx: number, cy: number, R: number, n = 9): string {
  const pts = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const rr = R * (1 + (r() - 0.5) * 0.11);
    return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr * 0.97] as const;
  });
  const mid = (p: readonly [number, number], q: readonly [number, number]) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const f = (v: number) => v.toFixed(2);
  const start = mid(pts[n - 1]!, pts[0]!);
  let d = `M${f(start[0]!)} ${f(start[1]!)}`;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const m = mid(p, pts[(i + 1) % n]!);
    d += `Q${f(p[0])} ${f(p[1])} ${f(m[0]!)} ${f(m[1]!)}`;
  }
  return `${d}Z`;
}

const pick = <T,>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)]!;

type Props = { seed: string; color: string; owner?: boolean; size: number; title?: string };

export const Doodle = memo(function Doodle({ seed, color, owner = false, size, title }: Props) {
  const h = hash(owner ? "fyrdrop-superadmin" : seed || "?");
  // The seed hash keeps gradient/clip ids distinct even across separate React roots.
  const uid = `d${h.toString(36)}${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const r = rng(h);
  const head = owner ? "#fff7ed" : pick(r, HEADS);
  const accent = owner ? "#facc15" : pick(r, ACCENTS);
  const headPath = blob(r, 32, 37, 19.5);
  const eyes = owner ? "shades" : pick(r, ["dots", "round", "happy", "sleepy", "wink", "glasses", "dots", "round"] as const);
  const mouth = owner ? "smirk" : pick(r, ["smile", "grin", "o", "smirk", "tongue", "teeth", "smile"] as const);
  const top = owner ? "crown" : pick(r, ["none", "antenna", "sprout", "spikes", "cat", "bear", "curl", "horn", "beanie"] as const);
  const cheeks = owner || r() > 0.4;
  const freckles = !owner && r() > 0.75;
  const look = owner ? 0 : (r() - 0.5) * 2.2;
  const bgA = owner ? "#fbbf24" : color;
  const bgB = owner ? "#f97316" : `${color}99`;
  const s = { stroke: INK, strokeWidth: 2.2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

  const behind = (() => {
    switch (top) {
      case "spikes":
        return <path d="M16 27 L18 13 L24 19 L28 8 L33 17 L38 8 L41 18 L47 13 L48 27 Z" fill={INK} {...s} />;
      case "cat":
        return (
          <>
            <path d="M15 28 L14 9 L28 18 Z" fill={head} {...s} />
            <path d="M49 28 L50 9 L36 18 Z" fill={head} {...s} />
          </>
        );
      case "bear":
        return (
          <>
            <circle cx="17" cy="20" r="6.5" fill={head} {...s} />
            <circle cx="47" cy="20" r="6.5" fill={head} {...s} />
            <circle cx="17" cy="20" r="2.6" fill={accent} opacity=".7" />
            <circle cx="47" cy="20" r="2.6" fill={accent} opacity=".7" />
          </>
        );
      case "antenna":
        return (
          <>
            <path d="M32 18 Q30 12 33 7" fill="none" {...s} />
            <circle cx="33.5" cy="6.5" r="3" fill={accent} {...s} />
          </>
        );
      case "sprout":
        return (
          <>
            <path d="M32 18 V10" fill="none" {...s} />
            <path d="M32 11 Q25 4 21 9 Q27 13 32 11 Z" fill="#4ade80" {...s} />
            <path d="M32 11 Q39 4 43 9 Q37 13 32 11 Z" fill="#4ade80" {...s} />
          </>
        );
      case "horn":
        return <path d="M28 19 L32 5 L36 19 Z" fill={accent} {...s} />;
      default:
        return null;
    }
  })();

  const over = (() => {
    switch (top) {
      case "curl":
        return <path d="M29 18.5 Q26 10 33 10 Q38 11 35 15 Q32 17 31 13" fill="none" {...s} />;
      case "beanie":
        return (
          <>
            <path d="M13.5 29 Q13 12 32 11.5 Q51 12 50.5 29 Z" fill={accent} {...s} />
            <path d="M13 29 H51" fill="none" {...s} strokeWidth={4.2} stroke={INK} />
            <path d="M13.5 29 H50.5" fill="none" stroke={accent} strokeWidth={1.6} strokeLinecap="round" />
            <circle cx="32" cy="10" r="3.6" fill="#fff" {...s} />
          </>
        );
      case "crown":
        return (
          <>
            <path d="M19 21 L20.5 7 L26.5 14 L32 4.5 L37.5 14 L43.5 7 L45 21 Z" fill="#fde047" {...s} />
            <circle cx="32" cy="16" r="1.9" fill="#f43f5e" />
            <circle cx="24.5" cy="17" r="1.4" fill="#22d3ee" />
            <circle cx="39.5" cy="17" r="1.4" fill="#22d3ee" />
          </>
        );
      default:
        return null;
    }
  })();

  const eye = (x: number, kind: string) => {
    const y = 34;
    switch (kind) {
      case "round":
        return (
          <g key={x}>
            <circle cx={x} cy={y} r="4.4" fill="#fff" {...s} strokeWidth={1.8} />
            <circle cx={x + look} cy={y + 0.6} r="2" fill={INK} />
          </g>
        );
      case "happy":
        return <path key={x} d={`M${x - 3.4} ${y + 1.2} Q${x} ${y - 3.8} ${x + 3.4} ${y + 1.2}`} fill="none" {...s} />;
      case "sleepy":
        return <path key={x} d={`M${x - 3.6} ${y} Q${x} ${y + 3} ${x + 3.6} ${y}`} fill="none" {...s} />;
      default:
        return <circle key={x} cx={x + look * 0.4} cy={y} r="2.5" fill={INK} />;
    }
  };

  const face = (() => {
    switch (eyes) {
      case "wink":
        return [eye(25, "dots"), eye(39, "happy")];
      case "glasses":
        return (
          <>
            <circle cx="25" cy="34" r="5.6" fill="#ffffff66" {...s} strokeWidth={1.9} />
            <circle cx="39" cy="34" r="5.6" fill="#ffffff66" {...s} strokeWidth={1.9} />
            <path d="M30.6 33.5 Q32 32 33.4 33.5" fill="none" {...s} strokeWidth={1.9} />
            <circle cx={25 + look * 0.6} cy="34" r="1.9" fill={INK} />
            <circle cx={39 + look * 0.6} cy="34" r="1.9" fill={INK} />
          </>
        );
      case "shades":
        return (
          <>
            <path d="M17.5 31 H30 Q30 38 24 38 Q17.5 38 17.5 31 Z" fill={INK} {...s} strokeWidth={1.6} />
            <path d="M34 31 H46.5 Q46.5 38 40 38 Q34 38 34 31 Z" fill={INK} {...s} strokeWidth={1.6} />
            <path d="M30 32 H34" fill="none" {...s} strokeWidth={1.8} />
            <path d="M20.5 33 L23 33" stroke="#fff" strokeWidth={1.3} strokeLinecap="round" opacity=".8" />
            <path d="M37 33 L39.5 33" stroke="#fff" strokeWidth={1.3} strokeLinecap="round" opacity=".8" />
          </>
        );
      default:
        return [eye(25, eyes), eye(39, eyes)];
    }
  })();

  const mouthEl = (() => {
    switch (mouth) {
      case "grin":
        return (
          <>
            <path d="M25 42.5 Q32 52.5 39 42.5 Z" fill={INK} {...s} />
            <ellipse cx="32" cy="47" rx="3" ry="1.5" fill="#fb7185" />
          </>
        );
      case "o":
        return <ellipse cx="32" cy="45" rx="2.4" ry="3" fill={INK} />;
      case "smirk":
        return <path d="M27 45.5 Q33.5 47.5 38.5 42.5" fill="none" {...s} />;
      case "tongue":
        return (
          <>
            <path d="M33 45.8 Q34 51 37 50 Q38.5 48.5 37.5 45" fill="#fb7185" {...s} strokeWidth={1.8} />
            <path d="M26 43.5 Q32 48.5 38.5 43.5" fill="none" {...s} />
          </>
        );
      case "teeth":
        return (
          <>
            <path d="M26 42.5 H38 Q35.5 49 32 49 Q28.5 49 26 42.5 Z" fill="#fff" {...s} strokeWidth={2} />
            <path d="M26.8 44.5 H37.2" stroke={INK} strokeWidth={1.4} />
          </>
        );
      default:
        return <path d="M26 43 Q32 49 38 43" fill="none" {...s} />;
    }
  })();

  return (
    <svg viewBox="0 0 64 64" width={size} height={size} role="img" aria-label={title} className="shrink-0 rounded-full">
      {title && <title>{title}</title>}
      <defs>
        <linearGradient id={`${uid}bg`} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={bgA} />
          <stop offset="1" stopColor={bgB} />
        </linearGradient>
        <clipPath id={`${uid}c`}>
          <circle cx="32" cy="32" r="32" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${uid}c)`}>
        <rect width="64" height="64" fill={`url(#${uid}bg)`} />
        <circle cx="12" cy="12" r="18" fill="#fff" opacity=".12" />
        {behind}
        <path d={headPath} fill={head} {...s} />
        {/* a few shading strokes on the lower edge, like a quick pen sketch */}
        <path d="M21 49 Q26 53 31 54" fill="none" stroke={INK} strokeWidth={1.2} strokeLinecap="round" opacity=".18" />
        {over}
        {cheeks && (
          <>
            <ellipse cx="20.5" cy="40.5" rx="3.2" ry="2" fill="#fb7185" opacity=".5" />
            <ellipse cx="43.5" cy="40.5" rx="3.2" ry="2" fill="#fb7185" opacity=".5" />
          </>
        )}
        {freckles && (
          <g fill={INK} opacity=".45">
            <circle cx="19" cy="38" r=".8" />
            <circle cx="21.5" cy="39.5" r=".8" />
            <circle cx="45" cy="38" r=".8" />
            <circle cx="42.5" cy="39.5" r=".8" />
          </g>
        )}
        {face}
        {mouthEl}
      </g>
    </svg>
  );
});
