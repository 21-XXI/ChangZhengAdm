using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

// ChangZheng ADM 自解压安装器。
//
// 构建时：csc 编译本文件 → Setup.exe，然后把 payload.zip 追加到 exe 末尾，
// 再写 32 字节尾部（magic + offset + size）。运行时不依赖任何外部安装框架。
//
// 参数：/S 或 /silent 静默安装（自动更新用），否则显示安装窗口。
// 环境变量：ADM_UPDATE=1 也按静默处理。

internal static class Program
{
    public const string AppName = "ChangZheng ADM";
    public const string AppExe = "ChangZheng ADM.exe";
    public const string Uninstaller = "Uninstall.exe";
    public const string AppRegKey = @"Software\ChangZheng ADM";
    public const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ChangZhengADM";
    public static string TargetDir
    {
        get
        {
            string overrideDir = Environment.GetEnvironmentVariable("ADM_INSTALL_DIR");
            if (!string.IsNullOrEmpty(overrideDir)) return overrideDir;
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                @"Programs\" + AppName);
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        Trace("start args=" + string.Join(" ", args));
        bool silent = HasFlag(args, "/s") || HasFlag(args, "/silent") ||
                      string.Equals(Environment.GetEnvironmentVariable("ADM_UPDATE"), "1", StringComparison.Ordinal);

        if (silent)
        {
            try
            {
                Install(TargetDir, null);
                // 自动更新：装完把应用重新拉起来
                if (HasFlag(args, "/r"))
                {
                    try { Process.Start(Path.Combine(TargetDir, AppExe)); } catch { }
                }
                return 0;
            }
            catch (Exception ex)
            {
                Trace("silent error: " + ex);
                Log("silent install failed: " + ex);
                return 1;
            }
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new SetupForm())
        {
            Application.Run(form);
            return form.ExitCode;
        }
    }

    public static bool HasFlag(string[] args, string flag)
    {
        foreach (string arg in args)
        {
            if (string.Equals(arg, flag, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    public static void Trace(string message)
    {
        try
        {
            string file = Environment.GetEnvironmentVariable("ADM_TRACE_FILE");
            if (string.IsNullOrEmpty(file)) return;
            File.AppendAllText(file,
                DateTime.Now.ToString("s") + " " + message + Environment.NewLine);
        }
        catch { }
    }

    public static void Log(string message)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName);
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "installer.log"),
                DateTime.Now.ToString("s") + " " + message + Environment.NewLine);
        }
        catch
        {
            // 日志写不进去不影响安装
        }
    }

    /// <summary>把安装包尾部追加的 ZIP 载荷复制到临时文件。</summary>
    public static string ExtractPayload()
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        using (var source = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (source.Length < 32) throw new InvalidOperationException("安装包不完整：没有载荷。");
            source.Seek(-32, SeekOrigin.End);
            byte[] trailer = new byte[32];
            ReadExactly(source, trailer, 32);
            if (Encoding.ASCII.GetString(trailer, 0, 8) != "ADMZIP01")
                throw new InvalidOperationException("安装包不完整：载荷标记不对。");

            long offset = BitConverter.ToInt64(trailer, 8);
            long size = BitConverter.ToInt64(trailer, 16);
            if (offset <= 0 || size <= 0 || offset + size > source.Length)
                throw new InvalidOperationException("安装包不完整：载荷长度不对。");

            Exception lastError = null;
            string[] candidates =
            {
                Path.GetTempPath(),
                Path.GetDirectoryName(self),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName, "payload"),
            };
            foreach (string dir in candidates)
            {
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    Directory.CreateDirectory(dir);
                    string temp = Path.Combine(dir, "adm-payload-" + Guid.NewGuid().ToString("N") + ".zip");
                    using (var target = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
                    {
                        source.Seek(offset, SeekOrigin.Begin);
                        byte[] buffer = new byte[1024 * 1024];
                        long remaining = size;
                        while (remaining > 0)
                        {
                            int read = source.Read(buffer, 0, (int)Math.Min(buffer.Length, remaining));
                            if (read <= 0) throw new InvalidOperationException("安装包不完整：读取载荷失败。");
                            target.Write(buffer, 0, read);
                            remaining -= read;
                        }
                    }
                    return temp;
                }
                catch (UnauthorizedAccessException ex)
                {
                    lastError = ex;
                }
                catch (IOException ex)
                {
                    lastError = ex;
                }
            }
            throw new InvalidOperationException("没有可写的临时目录：" + (lastError == null ? "未知错误" : lastError.Message));
        }
    }

    private static void ReadExactly(Stream stream, byte[] buffer, int count)
    {
        int total = 0;
        while (total < count)
        {
            int read = stream.Read(buffer, total, count - total);
            if (read <= 0) throw new InvalidOperationException("安装包不完整。");
            total += read;
        }
    }

    public static void Install(string targetDir, Action<int, string> progress)
    {
        Trace("install target=" + targetDir);
        KillRunningApp();
        string zipPath = ExtractPayload();
        Trace("payload=" + zipPath);
        try
        {
            using (var archive = ZipFile.OpenRead(zipPath))
            {
                long totalBytes = 0;
                foreach (ZipArchiveEntry entry in archive.Entries) totalBytes += entry.Length;
                long done = 0;

                Directory.CreateDirectory(targetDir);
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string name = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                    string destination = Path.Combine(targetDir, name);
                    if (string.IsNullOrEmpty(entry.Name))
                    {
                        Directory.CreateDirectory(destination);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(destination));
                    entry.ExtractToFile(destination, true);
                    done += entry.Length;
                    if (progress != null && totalBytes > 0)
                        progress((int)(done * 100 / totalBytes), "正在安装 " + entry.Name);
                }
            }

            // 快捷方式/注册表失败不算安装失败（受限用户、沙箱环境可能写不了 AppData）
            try { CreateShortcuts(targetDir); } catch (Exception ex) { Log("shortcuts failed: " + ex.Message); }
            try { WriteUninstallRegistry(targetDir); } catch (Exception ex) { Log("registry failed: " + ex.Message); }
            if (progress != null) progress(100, "安装完成");
        }
        finally
        {
            try { File.Delete(zipPath); } catch { }
        }
    }

    public static void KillRunningApp()
    {
        foreach (string name in new[] { "ChangZheng ADM", "ChangZheng ADM App" })
        foreach (Process process in Process.GetProcessesByName(name))
        {
            try
            {
                process.Kill();
                process.WaitForExit(3000);
            }
            catch
            {
                // 进程可能刚好退出
            }
        }
    }

    private static void CreateShortcuts(string targetDir)
    {
        string exe = Path.Combine(targetDir, AppExe);
        string icon = Path.Combine(targetDir, @"resources\assets\icon.ico");
        string desktop = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk");
        string programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName);
        Directory.CreateDirectory(programs);
        string startMenu = Path.Combine(programs, AppName + ".lnk");
        string uninstall = Path.Combine(programs, "Uninstall " + AppName + ".lnk");

        CreateShortcut(desktop, exe, targetDir, icon);
        CreateShortcut(startMenu, exe, targetDir, icon);
        CreateShortcut(uninstall, Path.Combine(targetDir, Uninstaller), targetDir, icon);
    }

    private static void CreateShortcut(string linkPath, string target, string workingDir, string icon)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic shortcut = shell.CreateShortcut(linkPath);
        shortcut.TargetPath = target;
        shortcut.WorkingDirectory = workingDir;
        shortcut.IconLocation = icon;
        shortcut.Description = AppName;
        shortcut.Save();
    }

    private static void WriteUninstallRegistry(string targetDir)
    {
        string version = Assembly.GetExecutingAssembly().GetName().Version.ToString(3);
        string exe = Path.Combine(targetDir, AppExe);
        using (RegistryKey app = Registry.CurrentUser.CreateSubKey(AppRegKey))
        {
            app.SetValue("InstallDir", targetDir);
            app.SetValue("Version", version);
        }
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallRegKey))
        {
            key.SetValue("DisplayName", AppName);
            key.SetValue("DisplayVersion", version);
            key.SetValue("Publisher", "ChangZheng");
            key.SetValue("DisplayIcon", Path.Combine(targetDir, @"resources\assets\icon.ico"));
            key.SetValue("InstallLocation", targetDir);
            key.SetValue("UninstallString", "\"" + Path.Combine(targetDir, Uninstaller) + "\"");
            key.SetValue("QuietUninstallString", "\"" + Path.Combine(targetDir, Uninstaller) + "\" /S");
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            key.SetValue("EstimatedSize", EstimateSizeKilobytes(targetDir), RegistryValueKind.DWord);
        }
        GC.KeepAlive(exe);
    }

    private static int EstimateSizeKilobytes(string dir)
    {
        long bytes = 0;
        try
        {
            foreach (string file in Directory.GetFiles(dir, "*", SearchOption.AllDirectories))
            {
                try { bytes += new FileInfo(file).Length; } catch { }
            }
        }
        catch
        {
            // 估算失败就报 0
        }
        return (int)Math.Min(int.MaxValue, bytes / 1024);
    }
}

internal sealed class SetupForm : Form
{
    private readonly TextBox _path;
    private readonly Button _install;
    private readonly Button _cancel;
    private readonly Label _status;
    private readonly ProgressBar _progress;
    public int ExitCode { get; private set; }

    public SetupForm()
    {
        Text = Program.AppName + " 安装程序";
        Width = 520;
        Height = 250;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        BackColor = Color.FromArgb(24, 12, 15);
        ForeColor = Color.FromArgb(242, 230, 232);
        Font = new Font("Microsoft YaHei", 9f);

        var title = new Label
        {
            Text = Program.AppName,
            Font = new Font("Microsoft YaHei", 15f, FontStyle.Bold),
            ForeColor = Color.FromArgb(207, 59, 70),
            Left = 22,
            Top = 18,
            Width = 460,
            Height = 32,
        };
        var hint = new Label
        {
            Text = "安装到当前用户目录，不需要管理员权限。",
            Left = 24,
            Top = 54,
            Width = 460,
            Height = 22,
            ForeColor = Color.FromArgb(201, 169, 174),
        };
        var pathLabel = new Label { Text = "安装目录", Left = 24, Top = 88, Width = 70, Height = 22 };
        _path = new TextBox
        {
            Text = Program.TargetDir,
            Left = 100,
            Top = 84,
            Width = 300,
            BackColor = Color.FromArgb(35, 18, 23),
            ForeColor = Color.FromArgb(242, 230, 232),
            BorderStyle = BorderStyle.FixedSingle,
        };
        _install = new Button
        {
            Text = "安装",
            Left = 300,
            Top = 164,
            Width = 92,
            Height = 30,
            BackColor = Color.FromArgb(207, 59, 70),
            ForeColor = Color.White,
            FlatStyle = FlatStyle.Flat,
        };
        _cancel = new Button
        {
            Text = "取消",
            Left = 400,
            Top = 164,
            Width = 76,
            Height = 30,
            FlatStyle = FlatStyle.Flat,
        };
        _progress = new ProgressBar { Left = 24, Top = 126, Width = 452, Height = 14 };
        _status = new Label
        {
            Text = "准备就绪。",
            Left = 24,
            Top = 146,
            Width = 452,
            Height = 20,
            ForeColor = Color.FromArgb(145, 112, 118),
        };

        var browse = new Button
        {
            Text = "…",
            Left = 406,
            Top = 83,
            Width = 30,
            Height = 24,
            FlatStyle = FlatStyle.Flat,
        };
        browse.Click += delegate
        {
            using (var dialog = new FolderBrowserDialog())
            {
                dialog.SelectedPath = _path.Text;
                if (dialog.ShowDialog(this) == DialogResult.OK) _path.Text = dialog.SelectedPath;
            }
        };

        _install.Click += delegate { StartInstall(); };
        _cancel.Click += delegate { Close(); };

        Controls.Add(title);
        Controls.Add(hint);
        Controls.Add(pathLabel);
        Controls.Add(_path);
        Controls.Add(browse);
        Controls.Add(_progress);
        Controls.Add(_status);
        Controls.Add(_install);
        Controls.Add(_cancel);
    }

    private void StartInstall()
    {
        string target = _path.Text.Trim();
        if (target.Length == 0)
        {
            MessageBox.Show(this, "请填写安装目录。", Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        _install.Enabled = false;
        _cancel.Text = "关闭";
        _status.Text = "正在解压安装包…";

        var worker = new Thread(delegate()
        {
            try
            {
                Program.Install(target, delegate(int percent, string message)
                {
                    if (IsDisposed) return;
                    BeginInvoke((Action)delegate
                    {
                        _progress.Value = Math.Max(0, Math.Min(100, percent));
                        _status.Text = message;
                    });
                });
                if (IsDisposed) return;
                BeginInvoke((Action)delegate
                {
                    _progress.Value = 100;
                    _status.Text = "安装完成。";
                    DialogResult answer = MessageBox.Show(this,
                        "安装完成，现在启动 " + Program.AppName + " 吗？",
                        Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Information);
                    if (answer == DialogResult.Yes)
                    {
                        try { Process.Start(Path.Combine(target, Program.AppExe)); } catch { }
                    }
                    ExitCode = 0;
                    Close();
                });
            }
            catch (Exception ex)
            {
                Program.Log("install failed: " + ex);
                if (IsDisposed) return;
                BeginInvoke((Action)delegate
                {
                    _progress.Value = 0;
                    _status.Text = "安装失败。";
                    MessageBox.Show(this, ex.Message, "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    _install.Enabled = true;
                    ExitCode = 1;
                });
            }
        });
        worker.IsBackground = true;
        worker.Start();
    }
}
