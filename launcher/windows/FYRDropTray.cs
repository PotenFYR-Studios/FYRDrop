// FYRDrop tray launcher for Windows.
//
// Portable: put FYRDrop.exe in any folder and run it. The app lives next to it
// in a hidden .fyrdrop.bin folder and your data in data\:
//
//   FYRDrop\
//     FYRDrop.exe      <- this launcher
//     .fyrdrop.bin\    <- code, Bun runtime, dependencies, logs (replaced by updates)
//     data\            <- database, uploads, keys (never touched by updates)
//
// The first start downloads the newest release into .fyrdrop.bin; deleting that
// folder reinstalls the app and keeps the data. Next to package.json (a source
// checkout) it runs in place with data in .\data, as before. Then it:
//
//   1. finds the Bun runtime (runtime\bun.exe, then PATH) and offers to download
//      a portable copy into runtime\ when there is none,
//   2. installs dependencies / builds the web app the first time,
//   3. runs the server hidden in the background and restarts it when it stops
//      (waiting while an update is applied: data\update\applying.lock),
//   4. sits in the notification area with the address, setup code, instance
//      PIN, start/stop/restart, updates, folders, logs and "start with Windows".
//
// Built with the C# 5 compiler that ships with Windows (.NET Framework 4.x):
//   bun run launcher:windows      (see scripts/build-launcher.ts)
//
// Talks to the server through /api/local/* on 127.0.0.1 with the token from
// data\keys\local.token, so the tray never needs a browser sign-in.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("FYRDrop")]
[assembly: AssemblyDescription("FYRDrop server launcher and tray icon")]
[assembly: AssemblyProduct("FYRDrop")]
[assembly: AssemblyCompany("PotenFyr Studios")]
[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyFileVersion("1.1.0.0")]

namespace FYRDrop.Launcher
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            string topDir = Path.GetDirectoryName(Application.ExecutablePath);
            string appDir = Paths.AppDir(topDir);
            bool created;
            string mutexName = "Local\\FYRDropTray-" + StableHash(topDir.ToLowerInvariant());
            using (var mutex = new Mutex(true, mutexName, out created))
            {
                if (!created)
                {
                    // Already running for this folder: just open the app.
                    var rt = Runtime.Read(Paths.DataDir(topDir, appDir));
                    if (rt != null && rt.LocalUrl != null) Shell.Open(rt.LocalUrl);
                    else MessageBox.Show("FYRDrop is already running - look for its icon in the notification area.", "FYRDrop", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2 for GitHub downloads
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var ctx = new TrayContext(topDir, appDir, args.Contains("--no-browser") || args.Contains("--autostart"));
                Application.Run(ctx);
                GC.KeepAlive(mutex);
            }
        }

        internal static string StableHash(string s)
        {
            uint h = 2166136261;
            foreach (char c in s) { h ^= c; h *= 16777619; }
            return h.ToString("x8");
        }
    }

    internal static class Paths
    {
        public const string BinName = ".fyrdrop.bin";

        public static bool IsCheckout(string dir)
        {
            return File.Exists(Path.Combine(dir, "package.json")) && File.Exists(Path.Combine(dir, "src", "server", "index.ts"));
        }

        /// <summary>Where the app files live: the exe's own folder in a source checkout, else .fyrdrop.bin next to it.</summary>
        public static string AppDir(string topDir)
        {
            return IsCheckout(topDir) ? topDir : Path.Combine(topDir, BinName);
        }

        public static bool Portable(string topDir, string appDir)
        {
            return !string.Equals(topDir, appDir, StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>DATA_DIR, else .env in the app folder, else data\ next to the exe (portable) or in the checkout.</summary>
        public static string DataDir(string topDir, string appDir)
        {
            string env = Environment.GetEnvironmentVariable("DATA_DIR");
            if (string.IsNullOrEmpty(env)) env = DotEnv(appDir, "DATA_DIR");
            if (string.IsNullOrEmpty(env)) return Path.Combine(Portable(topDir, appDir) ? topDir : appDir, "data");
            return Path.GetFullPath(Path.IsPathRooted(env) ? env : Path.Combine(appDir, env));
        }

        /// <summary>A value from the .env file next to the app (very small parser: KEY=value lines).</summary>
        public static string DotEnv(string appDir, string key)
        {
            try
            {
                string f = Path.Combine(appDir, ".env");
                if (!File.Exists(f)) return null;
                foreach (string raw in File.ReadAllLines(f))
                {
                    string line = raw.Trim();
                    if (line.StartsWith("#") || !line.Contains("=")) continue;
                    int i = line.IndexOf('=');
                    if (line.Substring(0, i).Trim() == key) return line.Substring(i + 1).Trim().Trim('"', '\'');
                }
            }
            catch { }
            return null;
        }
    }

    internal sealed class Runtime
    {
        public int Pid;
        public string Version;
        public string LocalUrl;
        public string HealthUrl;
        public List<string> Urls = new List<string>();

        public string ApiBase
        {
            get { return HealthUrl != null && HealthUrl.EndsWith("/health") ? HealthUrl.Substring(0, HealthUrl.Length - 7) : null; }
        }

        public static Runtime Read(string dataDir)
        {
            try
            {
                string f = Path.Combine(dataDir, "runtime.json");
                if (!File.Exists(f)) return null;
                var d = Json.Obj(File.ReadAllText(f));
                if (d == null) return null;
                var r = new Runtime();
                r.Pid = Json.Int(d, "pid");
                r.Version = Json.Str(d, "version");
                r.LocalUrl = Json.Str(d, "localUrl");
                r.HealthUrl = Json.Str(d, "healthUrl");
                object urls;
                if (d.TryGetValue("urls", out urls) && urls is object[]) foreach (object u in (object[])urls) if (u is string) r.Urls.Add((string)u);
                return r;
            }
            catch { return null; }
        }
    }

    internal static class Json
    {
        private static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();
        public static Dictionary<string, object> Obj(string text)
        {
            try { return Ser.DeserializeObject(text) as Dictionary<string, object>; } catch { return null; }
        }
        public static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
        }
        public static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : null;
        }
        public static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is bool && (bool)v;
        }
        public static int Int(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return 0;
            try { return Convert.ToInt32(v); } catch { return 0; }
        }
    }

    internal static class Shell
    {
        public static void Open(string target)
        {
            try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
        }
        public static void Copy(string text)
        {
            try { Clipboard.SetText(text); } catch { }
        }
    }

    /// <summary>Small key=value settings file next to the exe (launcher.ini).</summary>
    internal sealed class Settings
    {
        private readonly string file;
        private readonly Dictionary<string, string> values = new Dictionary<string, string>();
        public Settings(string appDir)
        {
            file = Path.Combine(appDir, "launcher.ini");
            try
            {
                if (File.Exists(file))
                    foreach (string line in File.ReadAllLines(file))
                    {
                        int i = line.IndexOf('=');
                        if (i > 0) values[line.Substring(0, i).Trim()] = line.Substring(i + 1).Trim();
                    }
            }
            catch { }
        }
        public bool Get(string key, bool fallback)
        {
            string v;
            return values.TryGetValue(key, out v) ? v == "1" : fallback;
        }
        public void Set(string key, bool on)
        {
            values[key] = on ? "1" : "0";
            try { File.WriteAllLines(file, values.Select(kv => kv.Key + "=" + kv.Value).ToArray()); } catch { }
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private enum State { Preparing, Starting, Running, Stopped, Updating, Failed }

        private const string Repo = "PotenFYR-Studios/FYRDrop";
        private readonly string topDir;
        private readonly string appDir;
        private readonly string dataDir;
        private readonly string logDir;
        private readonly Settings settings;
        private readonly NotifyIcon tray;
        private readonly ContextMenuStrip menu;
        private readonly System.Windows.Forms.Timer poll;
        private readonly SynchronizationContext ui;
        private readonly Icon baseIcon;
        private readonly object logLock = new object();
        private readonly List<DateTime> recentStarts = new List<DateTime>();

        private string bun;
        private Process server;
        private volatile bool userStopped;
        private volatile bool exiting;
        private State state = State.Preparing;
        private string stateNote = "";
        private Dictionary<string, object> status; // last /api/local/status
        private bool setupAnnounced;
        private string updateAnnounced;
        private bool suppressBrowser;
        private bool browserOpened;

        public TrayContext(string topDir, string appDir, bool noBrowser)
        {
            this.topDir = topDir;
            this.appDir = appDir;
            dataDir = Paths.DataDir(topDir, appDir);
            logDir = Path.Combine(appDir, "logs");
            settings = new Settings(appDir);
            suppressBrowser = noBrowser;
            ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            try { baseIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { baseIcon = SystemIcons.Application; }

            menu = new ContextMenuStrip();
            menu.Opening += (s, e) => { BuildMenu(); e.Cancel = false; };
            tray = new NotifyIcon { ContextMenuStrip = menu, Visible = true, Text = "FYRDrop - starting" };
            tray.Icon = MakeIcon(Color.Gold);
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) OpenApp(); };
            tray.BalloonTipClicked += (s, e) => OpenApp();
            BuildMenu();

            poll = new System.Windows.Forms.Timer { Interval = 4000 };
            poll.Tick += (s, e) => PollStatus();
            poll.Start();

            ThreadPool.QueueUserWorkItem(_ => Boot());
        }

        /* ------------------------------ Startup ----------------------------- */

        private void Boot()
        {
            try
            {
                if (!Paths.IsCheckout(appDir))
                {
                    bool ok = AskOnUi("FYRDrop is not installed in this folder yet.\n\nDownload the newest release from GitHub into\n" + appDir + " ?\n\nYour data will be kept in\n" + dataDir, "FYRDrop - first start");
                    if (!ok) { SetState(State.Failed, "Not installed. Restart FYRDrop.exe to download it."); return; }
                    SetState(State.Preparing, "Downloading FYRDrop");
                    Balloon("Installing FYRDrop", "Downloading the newest release - this takes a minute.", ToolTipIcon.Info);
                    DownloadApp();
                }
                Directory.CreateDirectory(logDir);
                if (Paths.Portable(topDir, appDir)) Hide(appDir);
                SetState(State.Preparing, "Looking for the Bun runtime");
                bun = FindBun();
                if (bun == null)
                {
                    bool ok = AskOnUi("FYRDrop runs on Bun, a small JavaScript runtime, and none was found.\n\nDownload a portable copy (about 40 MB) into\n" + Path.Combine(appDir, "runtime") + " ?\n\nNothing is installed system-wide.", "FYRDrop - first start");
                    if (!ok) { SetState(State.Failed, "No Bun runtime. Install it from bun.sh or allow the download."); return; }
                    SetState(State.Preparing, "Downloading the Bun runtime");
                    bun = DownloadBun();
                }
                if (!Directory.Exists(Path.Combine(appDir, "node_modules")))
                {
                    SetState(State.Preparing, "Installing dependencies (first start)");
                    Balloon("Preparing FYRDrop", "Installing dependencies - this takes a minute the first time.", ToolTipIcon.Info);
                    if (!RunStep(new[] { "install", "--frozen-lockfile" })) { SetState(State.Failed, "Installing dependencies failed - see logs\\launcher.log"); return; }
                }
                if (!File.Exists(Path.Combine(appDir, "dist", "public", "index.html")))
                {
                    SetState(State.Preparing, "Building the web app (first start)");
                    if (!RunStep(new[] { "run", "build" })) { SetState(State.Failed, "Building the web app failed - see logs\\launcher.log"); return; }
                }
                StartServer();
            }
            catch (Exception ex)
            {
                Log("boot failed: " + ex);
                SetState(State.Failed, ex.Message);
            }
        }

        private string FindBun()
        {
            string local = Path.Combine(appDir, "runtime", "bun.exe");
            if (File.Exists(local)) return local;
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in path.Split(';'))
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim().Trim('"'), "bun.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            // The official installer, then an npm / pnpm global install (PATH only holds a .cmd shim there).
            string[] more =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".bun", "bin", "bun.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm", "node_modules", "bun", "bin", "bun.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pnpm", "global", "5", "node_modules", "bun", "bin", "bun.exe"),
            };
            foreach (string candidate in more) if (File.Exists(candidate)) return candidate;
            return null;
        }

        private string DownloadBun()
        {
            string runtimeDir = Path.Combine(appDir, "runtime");
            Directory.CreateDirectory(runtimeDir);
            string zip = Path.Combine(runtimeDir, "bun.zip");
            string tmp = Path.Combine(runtimeDir, "unpack");
            // The baseline build runs on every x64 CPU (the default one needs AVX2).
            string url = "https://github.com/oven-sh/bun/releases/latest/download/bun-windows-x64-baseline.zip";
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "FYRDrop-launcher");
                wc.DownloadFile(url, zip);
            }
            if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
            ZipFile.ExtractToDirectory(zip, tmp);
            string exe = Directory.GetFiles(tmp, "bun.exe", SearchOption.AllDirectories).FirstOrDefault();
            if (exe == null) throw new Exception("The Bun download did not contain bun.exe.");
            string dest = Path.Combine(runtimeDir, "bun.exe");
            if (File.Exists(dest)) File.Delete(dest);
            File.Move(exe, dest);
            Directory.Delete(tmp, true);
            File.Delete(zip);
            Log("downloaded Bun into " + dest);
            return dest;
        }

        /// <summary>Unpack the newest release's source archive (with the built web app) into .fyrdrop.bin.</summary>
        private void DownloadApp()
        {
            string tmp = Path.Combine(topDir, ".fyrdrop.download");
            if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
            Directory.CreateDirectory(tmp);
            Hide(tmp);
            string url = null, tag = null;
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "FYRDrop-launcher");
                wc.Headers.Add("Accept", "application/vnd.github+json");
                var d = Json.Obj(wc.DownloadString("https://api.github.com/repos/" + Repo + "/releases/latest"));
                tag = Json.Str(d, "tag_name");
                object assets;
                if (d != null && d.TryGetValue("assets", out assets) && assets is object[])
                    foreach (object a in (object[])assets)
                    {
                        var ad = a as Dictionary<string, object>;
                        string n = Json.Str(ad, "name");
                        if (n != null && n.EndsWith("-source.tar.gz")) { url = Json.Str(ad, "browser_download_url"); break; }
                    }
                if (url == null) url = Json.Str(d, "tarball_url");
                if (url == null) throw new Exception("No FYRDrop release was found on GitHub.");
                Log("downloading " + (tag ?? "?") + " from " + url);
                wc.Headers.Remove("Accept");
                wc.DownloadFile(url, Path.Combine(tmp, "app.tar.gz"));
            }
            // tar.exe ships with Windows 10 (1803) and later.
            string tar = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "tar.exe");
            if (!File.Exists(tar)) throw new Exception("tar.exe was not found. FYRDrop needs Windows 10 (1803) or newer.");
            Directory.CreateDirectory(Path.Combine(tmp, "x"));
            var psi = new ProcessStartInfo(tar, "-xzf app.tar.gz -C x") { WorkingDirectory = tmp, UseShellExecute = false, CreateNoWindow = true };
            using (var p = Process.Start(psi))
            {
                p.WaitForExit();
                if (p.ExitCode != 0) throw new Exception("Unpacking the download failed (tar exit code " + p.ExitCode + ").");
            }
            // The archive has one top-level folder (fyrdrop/ or owner-repo-sha/).
            string root = Path.Combine(tmp, "x");
            var subdirs = Directory.GetDirectories(root);
            if (!File.Exists(Path.Combine(root, "package.json")) && subdirs.Length == 1) root = subdirs[0];
            if (!Paths.IsCheckout(root)) throw new Exception("The download does not look like FYRDrop.");
            Directory.CreateDirectory(appDir);
            foreach (string dir in Directory.GetDirectories(root))
            {
                string dest = Path.Combine(appDir, Path.GetFileName(dir));
                if (!Directory.Exists(dest)) Directory.Move(dir, dest);
            }
            foreach (string file in Directory.GetFiles(root))
            {
                string dest = Path.Combine(appDir, Path.GetFileName(file));
                if (!File.Exists(dest)) File.Move(file, dest);
            }
            try { Directory.Delete(tmp, true); } catch { }
            Hide(appDir);
            Log("installed " + (tag ?? "FYRDrop") + " into " + appDir);
        }

        private static void Hide(string dir)
        {
            try
            {
                var info = new DirectoryInfo(dir);
                if (info.Exists && (info.Attributes & FileAttributes.Hidden) == 0) info.Attributes |= FileAttributes.Hidden;
            }
            catch { }
        }

        private bool RunStep(string[] args)
        {
            var psi = new ProcessStartInfo(bun, string.Join(" ", args))
            {
                WorkingDirectory = appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            Log("> bun " + psi.Arguments);
            using (var p = Process.Start(psi))
            {
                p.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                p.WaitForExit();
                Log("< exit " + p.ExitCode);
                return p.ExitCode == 0;
            }
        }

        /* ------------------------------ Server ------------------------------ */

        private void StartServer()
        {
            if (server != null && !server.HasExited) return;
            userStopped = false;
            WaitForUpdateLock();
            if (exiting || userStopped) return;

            // Crash loop guard: three quick exits in two minutes stop the retries.
            recentStarts.RemoveAll(t => (DateTime.Now - t).TotalMinutes > 2);
            if (recentStarts.Count >= 3)
            {
                SetState(State.Failed, "The server stopped three times in a row - see logs\\server.log");
                Balloon("FYRDrop stopped", "The server keeps stopping. Open the log from the tray menu.", ToolTipIcon.Error);
                return;
            }
            recentStarts.Add(DateTime.Now);

            SetState(State.Starting, "Starting the server");
            var psi = new ProcessStartInfo(bun, "src/server/index.ts")
            {
                WorkingDirectory = appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            psi.EnvironmentVariables["FYRDROP_SUPERVISED"] = "1";
            psi.EnvironmentVariables["FYRDROP_APP_DIR"] = appDir;
            psi.EnvironmentVariables["FYRDROP_LAUNCHER"] = Application.ExecutablePath;
            // Always absolute, so the server, the update helper and this launcher agree on it.
            psi.EnvironmentVariables["DATA_DIR"] = dataDir;
            if (string.IsNullOrEmpty(psi.EnvironmentVariables["NODE_ENV"])) psi.EnvironmentVariables["NODE_ENV"] = "production";
            RotateLog("server.log");
            var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
            p.OutputDataReceived += (s, e) => { if (e.Data != null) ServerLog(e.Data); };
            p.ErrorDataReceived += (s, e) => { if (e.Data != null) ServerLog(e.Data); };
            p.Exited += (s, e) => OnServerExit(p);
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            server = p;
            ServerLog("---- started pid " + p.Id + " at " + DateTime.Now.ToString("s") + " ----");
        }

        private void OnServerExit(Process p)
        {
            int code = 0;
            try { code = p.ExitCode; } catch { }
            ServerLog("---- server exited with code " + code + " ----");
            if (exiting) return;
            if (userStopped) { SetState(State.Stopped, "Stopped"); return; }
            // An update or a restart from the web page: the helper holds the lock while it swaps files.
            ThreadPool.QueueUserWorkItem(_ =>
            {
                Thread.Sleep(1200);
                if (File.Exists(LockFile)) SetState(State.Updating, "Applying an update");
                StartServer();
            });
        }

        private string LockFile { get { return Path.Combine(dataDir, "update", "applying.lock"); } }

        private void WaitForUpdateLock()
        {
            DateTime until = DateTime.Now.AddMinutes(15);
            while (File.Exists(LockFile) && DateTime.Now < until && !exiting)
            {
                SetState(State.Updating, "Applying an update");
                Thread.Sleep(1000);
            }
            if (File.Exists(LockFile))
            {
                Log("update lock still there after 15 minutes - removing it");
                try { File.Delete(LockFile); } catch { }
            }
        }

        private void StopServer(bool wait)
        {
            userStopped = true;
            var p = server;
            if (p == null || p.HasExited) { SetState(State.Stopped, "Stopped"); return; }
            SetState(State.Stopped, "Stopping");
            LocalApi("POST", "/stop");
            if (!p.WaitForExit(wait ? 8000 : 3000))
            {
                try { p.Kill(); } catch { }
            }
        }

        private void RestartServer()
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                StopServer(true);
                recentStarts.Clear();
                StartServer();
            });
        }

        /* ------------------------------ Status ------------------------------ */

        private void PollStatus()
        {
            if (server == null || server.HasExited) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                var d = Json.Obj(LocalApi("GET", "/status"));
                if (d == null) return;
                status = d;
                if (state == State.Starting || state == State.Updating) { recentStarts.Clear(); SetState(State.Running, ""); }
                ui.Post(__ => AfterStatus(), null);
            });
        }

        private void AfterStatus()
        {
            var d = status;
            if (d == null) return;
            string code = Json.Str(d, "setupCode");
            var rt = Runtime.Read(dataDir);
            if (code != null && !setupAnnounced)
            {
                setupAnnounced = true;
                Balloon("Welcome to FYRDrop", "Choose the superadmin password to finish setup. Click to open.", ToolTipIcon.Info);
                if (!browserOpened) { browserOpened = true; OpenApp(); }
            }
            else if (!browserOpened && !suppressBrowser && settings.Get("openBrowser", true) && rt != null)
            {
                browserOpened = true;
                OpenApp();
            }
            browserOpened = true;
            var up = Json.Obj(d, "update");
            if (up != null && Json.Bool(up, "available"))
            {
                string latest = Json.Str(up, "latest");
                if (latest != null && latest != updateAnnounced)
                {
                    updateAnnounced = latest;
                    Balloon("Update available", "FYRDrop " + latest + " is available. Right-click the tray icon > Updates to install it.", ToolTipIcon.Info);
                }
            }
        }

        private string LocalApi(string method, string path)
        {
            try
            {
                var rt = Runtime.Read(dataDir);
                string token = File.ReadAllText(Path.Combine(dataDir, "keys", "local.token")).Trim();
                if (rt == null || rt.ApiBase == null) return null;
                var req = (HttpWebRequest)WebRequest.Create(rt.ApiBase + "/api/local" + path);
                req.Method = method;
                req.Timeout = method == "GET" ? 5000 : 30000;
                req.Headers["x-fyrdrop-local"] = token;
                if (method == "POST") { req.ContentLength = 0; }
                // The server may use its own self-signed certificate; we only ever talk to this machine.
                req.ServerCertificateValidationCallback = (a, b, c, e) => true;
                using (var res = (HttpWebResponse)req.GetResponse())
                using (var r = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                    return r.ReadToEnd();
            }
            catch (WebException ex)
            {
                try
                {
                    if (ex.Response != null) using (var r = new StreamReader(ex.Response.GetResponseStream())) return r.ReadToEnd();
                }
                catch { }
                return null;
            }
            catch { return null; }
        }

        /* ------------------------------- Menu ------------------------------- */

        private void BuildMenu()
        {
            menu.Items.Clear();
            var d = status;
            var rt = Runtime.Read(dataDir);
            string version = d != null ? Json.Str(d, "version") : rt != null ? rt.Version : null;
            string title = "FYRDrop" + (version != null ? " " + version : "") + " - " + StateText();
            var head = new ToolStripMenuItem(title) { Enabled = false };
            head.Font = new Font(head.Font, FontStyle.Bold);
            menu.Items.Add(head);
            if (!string.IsNullOrEmpty(stateNote) && state != State.Running) menu.Items.Add(new ToolStripMenuItem(stateNote) { Enabled = false });

            var open = new ToolStripMenuItem("Open FYRDrop", null, (s, e) => OpenApp()) { Enabled = state == State.Running };
            open.Font = new Font(open.Font, FontStyle.Bold);
            menu.Items.Add(open);
            if (rt != null && rt.Urls.Count > 0)
            {
                var addr = new ToolStripMenuItem("Copy address");
                foreach (string u in rt.Urls)
                {
                    string url = u;
                    addr.DropDownItems.Add(new ToolStripMenuItem(url, null, (s, e) => { Shell.Copy(url); Balloon("Copied", url, ToolTipIcon.None); }));
                }
                menu.Items.Add(addr);
            }

            if (d != null)
            {
                menu.Items.Add(new ToolStripSeparator());
                string code = Json.Str(d, "setupCode");
                if (code != null)
                {
                    menu.Items.Add(new ToolStripMenuItem("Setup code: " + code + "  (click to copy)", null, (s, e) => Shell.Copy(code)));
                    menu.Items.Add(new ToolStripMenuItem("Not set up yet - open FYRDrop to choose the superadmin password") { Enabled = false });
                }
                string pin = Json.Str(d, "pin");
                if (Json.Bool(d, "pinEnabled") && pin != null)
                    menu.Items.Add(new ToolStripMenuItem("Instance PIN: " + pin + "  (click to copy)", null, (s, e) => { Shell.Copy(pin); Balloon("PIN copied", "Share it only with people who should get in.", ToolTipIcon.None); }));
                else
                    menu.Items.Add(new ToolStripMenuItem("Instance PIN: off (Admin > Settings)") { Enabled = false });
                string sa = Json.Str(d, "superadmin") ?? "admin";
                menu.Items.Add(new ToolStripMenuItem("Superadmin: " + sa + (Json.Bool(d, "ownerLocalOnly") ? "  (this machine only)" : "")) { Enabled = false });
            }

            menu.Items.Add(new ToolStripSeparator());
            bool running = server != null && !server.HasExited;
            menu.Items.Add(new ToolStripMenuItem("Start server", null, (s, e) => ThreadPool.QueueUserWorkItem(_ => { recentStarts.Clear(); StartServer(); })) { Enabled = !running && bun != null });
            menu.Items.Add(new ToolStripMenuItem("Restart server", null, (s, e) => RestartServer()) { Enabled = running });
            menu.Items.Add(new ToolStripMenuItem("Stop server", null, (s, e) => ThreadPool.QueueUserWorkItem(_ => StopServer(true))) { Enabled = running });

            menu.Items.Add(UpdatesMenu(d));

            menu.Items.Add(new ToolStripSeparator());
            var folders = new ToolStripMenuItem("Folders and logs");
            folders.DropDownItems.Add(new ToolStripMenuItem("Open the FYRDrop folder", null, (s, e) => Shell.Open(topDir)));
            if (Paths.Portable(topDir, appDir)) folders.DropDownItems.Add(new ToolStripMenuItem("Open the app files (.fyrdrop.bin)", null, (s, e) => Shell.Open(appDir)));
            folders.DropDownItems.Add(new ToolStripMenuItem("Open the data folder", null, (s, e) => Shell.Open(dataDir)));
            folders.DropDownItems.Add(new ToolStripMenuItem("Server log", null, (s, e) => Shell.Open(Path.Combine(logDir, "server.log"))));
            folders.DropDownItems.Add(new ToolStripMenuItem("Launcher log", null, (s, e) => Shell.Open(Path.Combine(logDir, "launcher.log"))));
            folders.DropDownItems.Add(new ToolStripMenuItem("Update log", null, (s, e) => Shell.Open(Path.Combine(dataDir, "update", "apply.log"))) { Enabled = File.Exists(Path.Combine(dataDir, "update", "apply.log")) });
            menu.Items.Add(folders);

            var autostart = new ToolStripMenuItem(AutostartBlocked() ? "Start with Windows (off in Task Manager)" : "Start with Windows", null, (s, e) => ToggleAutostart()) { Checked = AutostartEnabled() && !AutostartBlocked(), CheckOnClick = false };
            menu.Items.Add(autostart);

            var opts = new ToolStripMenuItem("Options");
            var browser = new ToolStripMenuItem("Open the browser when FYRDrop starts", null, (s, e) => settings.Set("openBrowser", !settings.Get("openBrowser", true))) { Checked = settings.Get("openBrowser", true) };
            var repair = new ToolStripMenuItem("Repair: reinstall dependencies and rebuild", null, (s, e) => Repair()) { Enabled = bun != null };
            opts.DropDownItems.Add(browser);
            opts.DropDownItems.Add(new ToolStripSeparator());
            opts.DropDownItems.Add(repair);
            menu.Items.Add(opts);

            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Exit (stops the server)", null, (s, e) => ExitAll()));
        }

        private ToolStripMenuItem UpdatesMenu(Dictionary<string, object> d)
        {
            var m = new ToolStripMenuItem("Updates");
            var up = Json.Obj(d, "update");
            string mode = Json.Str(up, "mode");
            var job = Json.Obj(up, "job");
            string jobState = Json.Str(job, "state") ?? "idle";
            string latest = Json.Str(up, "latest");
            bool available = Json.Bool(up, "available");
            var failure = Json.Obj(up, "lastFailure");

            if (up == null) { m.DropDownItems.Add(new ToolStripMenuItem("Start the server to check for updates") { Enabled = false }); return m; }
            if (mode == "docker") { m.DropDownItems.Add(new ToolStripMenuItem("Docker: pull the new image instead") { Enabled = false }); return m; }

            m.DropDownItems.Add(new ToolStripMenuItem(available ? "Version " + latest + " is available" : "You run the newest version" + (latest != null ? " (" + latest + ")" : "")) { Enabled = false });
            m.DropDownItems.Add(new ToolStripMenuItem("Check now", null, (s, e) => ThreadPool.QueueUserWorkItem(_ =>
            {
                var r = Json.Obj(LocalApi("POST", "/update/check"));
                if (r == null) { Balloon("Update check failed", "Could not reach the server.", ToolTipIcon.Warning); return; }
                string err = Json.Str(r, "error");
                if (err != null) Balloon("Update check failed", err, ToolTipIcon.Warning);
                else if (Json.Bool(r, "available")) Balloon("Update available", "FYRDrop " + Json.Str(r, "latest") + " can be installed from this menu.", ToolTipIcon.Info);
                else Balloon("Up to date", "You run the newest FYRDrop.", ToolTipIcon.Info);
                PollStatusNow();
            })));
            if (jobState == "staging")
                m.DropDownItems.Add(new ToolStripMenuItem("Downloading and building " + (Json.Str(job, "tag") ?? "") + "...") { Enabled = false });
            else if (jobState == "ready")
            {
                m.DropDownItems.Add(new ToolStripMenuItem("Restart now to finish the update", null, (s, e) => ThreadPool.QueueUserWorkItem(_ =>
                {
                    SetState(State.Updating, "Applying the update");
                    LocalApi("POST", "/update/apply");
                })));
                m.DropDownItems.Add(new ToolStripMenuItem("Cancel the staged update", null, (s, e) => ThreadPool.QueueUserWorkItem(_ => { LocalApi("POST", "/update/cancel"); PollStatusNow(); })));
            }
            else if (available)
            {
                m.DropDownItems.Add(new ToolStripMenuItem("Install " + latest, null, (s, e) =>
                {
                    if (MessageBox.Show("Download and prepare FYRDrop " + latest + "?\n\nYour data stays where it is. When it is ready you restart once; if the new version does not start, the previous one comes back by itself.", "FYRDrop update", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
                    ThreadPool.QueueUserWorkItem(_ =>
                    {
                        var r = Json.Obj(LocalApi("POST", "/update/stage"));
                        string err = Json.Str(r, "error");
                        if (err != null) Balloon("Update", err, ToolTipIcon.Warning);
                        else Balloon("Update", "Downloading " + latest + ". The tray tells you when it is ready.", ToolTipIcon.Info);
                        WatchStaging();
                    });
                }));
            }
            if (jobState == "failed") m.DropDownItems.Add(new ToolStripMenuItem("Last attempt failed: " + Trim(Json.Str(job, "error"), 80)) { Enabled = false });
            if (failure != null) m.DropDownItems.Add(new ToolStripMenuItem("Last update: " + Trim(Json.Str(failure, "error"), 80)) { Enabled = false });
            m.DropDownItems.Add(new ToolStripSeparator());
            m.DropDownItems.Add(new ToolStripMenuItem("Release notes", null, (s, e) => Shell.Open("https://github.com/PotenFYR-Studios/FYRDrop/releases")));
            return m;
        }

        private void WatchStaging()
        {
            for (int i = 0; i < 600 && !exiting; i++)
            {
                Thread.Sleep(2000);
                var d = Json.Obj(LocalApi("GET", "/status"));
                var job = Json.Obj(Json.Obj(d, "update"), "job");
                string st = Json.Str(job, "state");
                if (st == "ready") { status = d; Balloon("Update ready", "Right-click the tray icon > Updates > Restart now to finish.", ToolTipIcon.Info); return; }
                if (st == "failed") { status = d; Balloon("Update failed", Trim(Json.Str(job, "error"), 200) ?? "See the update log.", ToolTipIcon.Error); return; }
            }
        }

        private void PollStatusNow()
        {
            var d = Json.Obj(LocalApi("GET", "/status"));
            if (d != null) status = d;
        }

        private static string Trim(string s, int n)
        {
            if (s == null) return null;
            return s.Length > n ? s.Substring(0, n) + "..." : s;
        }

        private string StateText()
        {
            switch (state)
            {
                case State.Running: return "running";
                case State.Starting: return "starting";
                case State.Preparing: return "preparing";
                case State.Updating: return "updating";
                case State.Stopped: return "stopped";
                default: return "problem";
            }
        }

        /* ----------------------------- Actions ------------------------------ */

        private void OpenApp()
        {
            var rt = Runtime.Read(dataDir);
            if (rt != null && rt.LocalUrl != null) Shell.Open(rt.LocalUrl);
            else Balloon("FYRDrop", "The server is not running yet.", ToolTipIcon.Info);
        }

        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        // Keyed on the exe's folder; src/server/lib/autostart.ts computes the same name.
        private string RunValueName { get { return "FYRDrop-" + Program.StableHash(topDir.ToLowerInvariant()); } }

        private bool AutostartEnabled()
        {
            try { using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue(RunValueName) != null; } catch { return false; }
        }

        // Task Manager > Startup apps keeps its own switch here (odd first byte = disabled).
        private const string ApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

        private bool AutostartBlocked()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(ApprovedKey))
                {
                    var v = k != null ? k.GetValue(RunValueName) as byte[] : null;
                    return AutostartEnabled() && v != null && v.Length > 0 && (v[0] & 1) == 1;
                }
            }
            catch { return false; }
        }

        /// <summary>Same entry Admin > Settings > "Start on startup" writes, so both always agree.</summary>
        private void ToggleAutostart()
        {
            try
            {
                bool turnOn = !AutostartEnabled() || AutostartBlocked();
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (turnOn) k.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\" --autostart");
                    else k.DeleteValue(RunValueName, false);
                }
                if (turnOn)
                    using (var a = Registry.CurrentUser.OpenSubKey(ApprovedKey, true))
                        if (a != null) a.DeleteValue(RunValueName, false);
                Balloon("FYRDrop", turnOn ? "FYRDrop now starts when you sign in to Windows." : "FYRDrop no longer starts with Windows.", ToolTipIcon.Info);
            }
            catch (Exception ex) { MessageBox.Show("Could not change autostart: " + ex.Message, "FYRDrop"); }
        }

        private void Repair()
        {
            if (MessageBox.Show("Stop the server, reinstall dependencies and rebuild the web app?\n\nYour data is not touched.", "FYRDrop repair", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return;
            ThreadPool.QueueUserWorkItem(_ =>
            {
                StopServer(true);
                SetState(State.Preparing, "Reinstalling dependencies");
                bool ok = RunStep(new[] { "install", "--frozen-lockfile" });
                if (ok) { SetState(State.Preparing, "Rebuilding the web app"); ok = RunStep(new[] { "run", "build" }); }
                Balloon("Repair", ok ? "Done - starting FYRDrop." : "Repair failed - see the launcher log.", ok ? ToolTipIcon.Info : ToolTipIcon.Error);
                recentStarts.Clear();
                StartServer();
            });
        }

        private void ExitAll()
        {
            exiting = true;
            poll.Stop();
            tray.Visible = false;
            var t = new Thread(() => { StopServer(true); });
            t.Start();
            t.Join(10000);
            tray.Dispose();
            ExitThread();
        }

        /* ------------------------------- UI --------------------------------- */

        private void SetState(State s, string note)
        {
            state = s;
            stateNote = note ?? "";
            ui.Post(_ =>
            {
                Color c = s == State.Running ? Color.FromArgb(52, 211, 153) : s == State.Stopped ? Color.FromArgb(148, 163, 184) : s == State.Failed ? Color.FromArgb(248, 113, 113) : Color.FromArgb(251, 191, 36);
                var old = tray.Icon;
                tray.Icon = MakeIcon(c);
                if (old != null && old != baseIcon) old.Dispose();
                string text = "FYRDrop - " + StateText() + (string.IsNullOrEmpty(stateNote) ? "" : ": " + stateNote);
                tray.Text = text.Length > 63 ? text.Substring(0, 63) : text;
            }, null);
        }

        private void Balloon(string title, string text, ToolTipIcon icon)
        {
            ui.Post(_ => { try { tray.ShowBalloonTip(5000, title, text, icon); } catch { } }, null);
        }

        private bool AskOnUi(string text, string caption)
        {
            bool result = false;
            ui.Send(_ => { result = MessageBox.Show(text, caption, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes; }, null);
            return result;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr handle);

        /// <summary>The app icon with a small status dot in the corner.</summary>
        private Icon MakeIcon(Color dot)
        {
            int size = SystemInformation.SmallIconSize.Width;
            if (size < 16) size = 16;
            using (var bmp = new Bitmap(size, size))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    using (var src = new Icon(baseIcon, size, size)) g.DrawIcon(src, new Rectangle(0, 0, size, size));
                    int r = Math.Max(6, size * 7 / 16);
                    var rect = new Rectangle(size - r, size - r, r - 1, r - 1);
                    using (var b = new SolidBrush(dot)) g.FillEllipse(b, rect);
                    using (var p = new Pen(Color.FromArgb(11, 14, 20), Math.Max(1f, size / 16f))) g.DrawEllipse(p, rect);
                }
                IntPtr h = bmp.GetHicon();
                var icon = (Icon)Icon.FromHandle(h).Clone();
                DestroyIcon(h);
                return icon;
            }
        }

        /* ------------------------------- Logs ------------------------------- */

        private void Log(string line)
        {
            lock (logLock)
            {
                try { Directory.CreateDirectory(logDir); File.AppendAllText(Path.Combine(logDir, "launcher.log"), "[" + DateTime.Now.ToString("s") + "] " + line + Environment.NewLine, Encoding.UTF8); } catch { }
            }
        }

        private void ServerLog(string line)
        {
            lock (logLock)
            {
                try { File.AppendAllText(Path.Combine(logDir, "server.log"), line + Environment.NewLine, Encoding.UTF8); } catch { }
            }
        }

        private void RotateLog(string name)
        {
            lock (logLock)
            {
                try
                {
                    string f = Path.Combine(logDir, name);
                    if (File.Exists(f) && new FileInfo(f).Length > 5 * 1024 * 1024)
                    {
                        string old = f + ".1";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(f, old);
                    }
                }
                catch { }
            }
        }
    }
}
