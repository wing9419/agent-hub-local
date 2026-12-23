// Runs the Agent Hub dashboard behind a tray icon, so there is no console window to close by accident.
// start_dashboard.bat builds it with the C# compiler that comes with Windows (C# 5).
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Agent Hub")]
[assembly: AssemblyProduct("Agent Hub")]

namespace AgentHub
{
    internal static class Program
    {
        internal static int Port = 8790;
        internal static string Url { get { return "http://127.0.0.1:" + Port; } }

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            int port;
            if (int.TryParse(Environment.GetEnvironmentVariable("AGENT_HUB_PORT"), out port) && port > 0) Port = port;
            bool openPage = Array.IndexOf(args, "--no-browser") < 0;
            string quitName = "Local\\AgentHubTray-quit-" + Port;

            if (Array.IndexOf(args, "--quit") >= 0)
            {
                EventWaitHandle running;
                if (!EventWaitHandle.TryOpenExisting(quitName, out running)) return 1;
                running.Set();
                return 0;
            }

            bool first;
            using (Mutex single = new Mutex(true, "Local\\AgentHubTray-" + Port, out first))
            {
                if (!first || Hub.Get("/api/health") != null)
                {
                    if (openPage) Hub.OpenPage();
                    return 0;
                }
                SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (EventWaitHandle quit = new EventWaitHandle(false, EventResetMode.AutoReset, quitName))
                {
                    Application.Run(new Tray(openPage, quit));
                }
                GC.KeepAlive(single);
            }
            return 0;
        }
    }

    // The dashboard server, which runs as a hidden child process.
    internal sealed class Hub
    {
        private readonly string _folder = Path.GetDirectoryName(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location));
        private readonly object _logLock = new object();
        private Process _process;
        internal DateTime StartedAt = DateTime.MinValue;

        internal string LogFile
        {
            get
            {
                string home = Environment.GetEnvironmentVariable("AGENT_HUB_HOME");
                if (string.IsNullOrEmpty(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-hub");
                return Path.Combine(home, "logs", "dashboard.log");
            }
        }

        internal bool Alive { get { return _process != null && !_process.HasExited; } }

        internal static void OpenPage()
        {
            try { Process.Start(new ProcessStartInfo(Program.Url) { UseShellExecute = true }); } catch { }
        }

        internal static string Get(string path)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(Program.Url + path);
                req.Timeout = 2000;
                req.Proxy = null;
                using (WebResponse res = req.GetResponse())
                using (StreamReader reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) return reader.ReadToEnd();
            }
            catch { return null; }
        }

        private static string FindRuntime()
        {
            string bundled = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "antigravity", "Antigravity.exe");
            if (File.Exists(bundled)) return bundled;
            foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            {
                try
                {
                    string node = Path.Combine(dir.Trim().Trim('"'), "node.exe");
                    if (Path.IsPathRooted(node) && File.Exists(node)) return node;
                }
                catch (ArgumentException) { }
            }
            return null;
        }

        // Returns an explanation if it could not start.
        internal string Start()
        {
            string runtime = FindRuntime();
            if (runtime == null) return "Agent Hub needs Antigravity or Node.js 22.5 or newer on this PC.";
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(LogFile));
                if (File.Exists(LogFile) && new FileInfo(LogFile).Length > 1000000) File.Delete(LogFile);
                Log("--- starting");
                ProcessStartInfo info = new ProcessStartInfo(runtime, "\"" + Path.Combine(_folder, "src", "http_server.mjs") + "\"");
                info.WorkingDirectory = _folder;
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardInput = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                info.StandardOutputEncoding = Encoding.UTF8;
                info.StandardErrorEncoding = Encoding.UTF8;
                info.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                info.EnvironmentVariables["AGENT_HUB_STOP_WITH_PARENT"] = "1"; // The server stops when this program does, however that happens.
                Process p = new Process();
                p.StartInfo = info;
                p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { Log(e.Data); };
                p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { Log(e.Data); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                _process = p;
                StartedAt = DateTime.UtcNow;
                return null;
            }
            catch (Exception e) { return e.Message; }
        }

        // Closing the pipe asks the server to cancel running calls, save and exit.
        internal void Stop()
        {
            if (!Alive) return;
            try { _process.StandardInput.Close(); } catch { }
            if (!_process.WaitForExit(9000)) { try { _process.Kill(); } catch { } }
            Log("--- stopped");
        }

        private void Log(string line)
        {
            if (line == null) return;
            lock (_logLock)
            {
                try { File.AppendAllText(LogFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine); } catch { }
            }
        }
    }

    internal sealed class Tray : ApplicationContext
    {
        private enum State { Starting, Running, Busy, Stopped }

        private readonly Hub _hub = new Hub();
        private readonly EventWaitHandle _quit;
        private readonly NotifyIcon _icon = new NotifyIcon();
        private readonly ToolStripMenuItem _status = new ToolStripMenuItem("Starting...");
        private readonly System.Windows.Forms.Timer _timer = new System.Windows.Forms.Timer();
        private State _state = State.Starting;
        private bool _openPage;
        private bool _asking;
        private bool _quitting;
        private int _checking;
        private int _ticks;
        private volatile string _health;
        private volatile bool _busy;

        internal Tray(bool openPage, EventWaitHandle quit)
        {
            _openPage = openPage;
            _quit = quit;
            _icon.ContextMenuStrip = BuildMenu(_status, Hub.OpenPage, ShowLog, delegate { Restart(); }, delegate { Quit(true); });
            _icon.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Hub.OpenPage(); };
            _icon.BalloonTipClicked += delegate { ShowLog(); };
            Show(State.Starting);
            _icon.Visible = true;
            StartHub();
            _timer.Interval = 500;
            _timer.Tick += delegate { Tick(); };
            _timer.Start();
        }

        internal static ContextMenuStrip BuildMenu(ToolStripMenuItem status, Action open, Action log, Action restart, Action quit)
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            status.Enabled = false;
            menu.Items.Add(status);
            menu.Items.Add(new ToolStripSeparator());
            ToolStripMenuItem first = new ToolStripMenuItem("Open dashboard", null, delegate { open(); });
            first.Font = new Font(first.Font, FontStyle.Bold);
            menu.Items.Add(first);
            menu.Items.Add(new ToolStripMenuItem("View log", null, delegate { log(); }));
            menu.Items.Add(new ToolStripMenuItem("Restart", null, delegate { restart(); }));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Quit Agent Hub", null, delegate { quit(); }));
            return menu;
        }

        private void StartHub()
        {
            _health = null;
            _busy = false;
            Show(State.Starting);
            string problem = _hub.Start();
            if (problem == null) return;
            Show(State.Stopped);
            Tell("Agent Hub could not start", problem);
        }

        private void Tick()
        {
            if (_quit.WaitOne(0)) { Quit(false); return; }
            if (_asking) return;
            _ticks++;
            if (!_hub.Alive)
            {
                if (_state == State.Stopped) return;
                bool ranForAWhile = DateTime.UtcNow - _hub.StartedAt > TimeSpan.FromMinutes(1);
                Tell("Agent Hub stopped unexpectedly", ranForAWhile ? "It is starting again. Click here to see the log." : "Click here to see the log. To try again, right-click the icon and choose Restart.");
                if (ranForAWhile) StartHub(); else Show(State.Stopped);
                return;
            }
            if ((_state == State.Starting || _ticks % 6 == 0) && Interlocked.CompareExchange(ref _checking, 1, 0) == 0)
            {
                ThreadPool.QueueUserWorkItem(delegate
                {
                    _health = Hub.Get("/api/health");
                    _busy = _health != null && CallsRunning() == true;
                    Interlocked.Exchange(ref _checking, 0);
                });
            }
            if (_health != null)
            {
                Show(_busy ? State.Busy : State.Running);
                if (_openPage) { _openPage = false; Hub.OpenPage(); }
            }
        }

        // Null means the hub did not answer.
        private static bool? CallsRunning()
        {
            string runs = Hub.Get("/api/runs?status=pending&limit=5");
            if (runs == null) return null;
            return runs.Contains("\"status\":\"pending\"");
        }

        private void Show(State state)
        {
            if (state == _state && _icon.Icon != null) return;
            _state = state;
            string text = state == State.Running ? "Agent Hub is running"
                : state == State.Busy ? "Agent Hub: an agent is answering"
                : state == State.Starting ? "Agent Hub is starting" : "Agent Hub has stopped";
            _status.Text = text;
            _icon.Text = text;
            Icon old = _icon.Icon;
            _icon.Icon = Draw(state == State.Stopped ? Color.FromArgb(220, 60, 60) : state == State.Starting ? Color.FromArgb(120, 130, 145) : Color.FromArgb(37, 99, 235),
                state == State.Busy, SystemInformation.SmallIconSize.Width);
            if (old != null) old.Dispose();
        }

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr handle);

        // Three dots joined to one in the middle. The middle one turns yellow while an agent is answering.
        internal static Icon Draw(Color back, bool busy, int size)
        {
            using (Bitmap bmp = new Bitmap(size, size))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                using (SolidBrush fill = new SolidBrush(back))
                using (SolidBrush white = new SolidBrush(Color.White))
                using (SolidBrush middle = new SolidBrush(busy ? Color.FromArgb(255, 213, 70) : Color.White))
                using (Pen line = new Pen(Color.White, size / 12f))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.FillEllipse(fill, 0, 0, size - 1, size - 1);
                    float c = (size - 1) / 2f;
                    float far = size * 0.30f;
                    float dot = size * 0.095f;
                    float hub = size * 0.15f;
                    for (int i = 0; i < 3; i++)
                    {
                        double a = Math.PI * (-0.5 + i * 2.0 / 3.0);
                        float x = c + (float)Math.Cos(a) * far;
                        float y = c + (float)Math.Sin(a) * far;
                        g.DrawLine(line, c, c, x, y);
                        g.FillEllipse(white, x - dot, y - dot, dot * 2, dot * 2);
                    }
                    g.FillEllipse(middle, c - hub, c - hub, hub * 2, hub * 2);
                }
                IntPtr handle = bmp.GetHicon();
                try { using (Icon temp = Icon.FromHandle(handle)) return (Icon)temp.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }

        private void Tell(string title, string text)
        {
            _icon.ShowBalloonTip(8000, title, text, ToolTipIcon.Warning);
        }

        private void ShowLog()
        {
            try { Process.Start("notepad.exe", "\"" + _hub.LogFile + "\""); } catch { }
        }

        private bool MayStop(string action)
        {
            bool? calls = false;
            if (_hub.Alive && _state != State.Starting) calls = CallsRunning();
            if (calls == false) return true;
            string problem = calls == true ? "An agent is still answering." : "Agent Hub is not responding, so an agent may still be answering.";
            _asking = true;
            try
            {
                return MessageBox.Show(problem + " If you " + action + " now, any call that is running is cancelled and its answer is lost.\n\nDo you want to " + action + " anyway?",
                    "Agent Hub", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
            }
            finally { _asking = false; }
        }

        private void Restart()
        {
            if (_asking || !MayStop("restart") || _quitting) return;
            _hub.Stop();
            StartHub();
        }

        private void Quit(bool ask)
        {
            if (ask && (_asking || !MayStop("quit"))) return;
            if (_quitting) return; // Asked from outside while the question was open.
            _quitting = true;
            _timer.Stop();
            _icon.Visible = false;
            _hub.Stop();
            _icon.Dispose();
            ExitThread();
        }
    }
}
