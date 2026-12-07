/**
 * Build FYRDrop.exe, the Windows tray launcher (launcher/windows/FYRDropTray.cs).
 *
 *   bun run launcher:windows
 *
 * Uses the C# compiler that ships with Windows (.NET Framework 4.x), so no SDK
 * is needed. The icon is rendered from the web app's favicon with sharp.
 * The exe is written to the repository root, where it has to live: it runs the
 * server from its own folder.
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(import.meta.dir, "..");
const src = path.join(root, "launcher", "windows", "FYRDropTray.cs");
const out = path.join(root, "FYRDrop.exe");
const icoPath = path.join(root, "dist", "launcher", "fyrdrop.ico");

if (process.platform !== "win32") {
  console.error("FYRDrop.exe can only be built on Windows (it uses the .NET Framework C# compiler). On Linux/macOS use ./fyrdrop.sh.");
  process.exit(1);
}

/** Multi-size .ico with PNG frames (Windows Vista and later). */
async function buildIco() {
  const svg = fs.readFileSync(path.join(root, "src", "client", "public", "favicon.svg"));
  const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
  const pngs = await Promise.all(sizes.map((s) => sharp(svg, { density: Math.max(72, (s / 32) * 72 * 2) }).resize(s, s).png().toBuffer()));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  let offset = 6 + dir.length;
  sizes.forEach((s, i) => {
    const e = i * 16;
    dir.writeUInt8(s >= 256 ? 0 : s, e);
    dir.writeUInt8(s >= 256 ? 0 : s, e + 1);
    dir.writeUInt8(0, e + 2);
    dir.writeUInt8(0, e + 3);
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(pngs[i]!.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += pngs[i]!.length;
  });
  fs.mkdirSync(path.dirname(icoPath), { recursive: true });
  fs.writeFileSync(icoPath, Buffer.concat([header, dir, ...pngs]));
}

function findCsc(): string {
  const win = process.env.WINDIR ?? "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const p = path.join(win, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("csc.exe from .NET Framework 4 was not found.");
}

await buildIco();
const csc = findCsc();
const fwDir = path.dirname(csc);
const refs = ["System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll", "System.IO.Compression.dll", "System.IO.Compression.FileSystem.dll", "System.Web.Extensions.dll"].map(
  (r) => `/reference:${path.join(fwDir, r)}`,
);
const args = [csc, "/nologo", "/target:winexe", "/optimize+", "/platform:anycpu", `/win32icon:${icoPath}`, `/out:${out}`, ...refs, src];
const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
const text = `${r.stdout.toString()}${r.stderr.toString()}`.trim();
if (text) console.log(text);
if (r.exitCode !== 0) {
  console.error("csc failed");
  process.exit(1);
}
console.log(`built ${path.relative(root, out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
