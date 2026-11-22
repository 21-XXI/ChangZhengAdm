using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

// ChangZheng ADM 启动器（用户双击的就是它）。
//
// 为什么需要：
// - 宿主环境（例如 DSH）可能全局设置 ELECTRON_RUN_AS_NODE=1，Electron 会把自己当 Node 跑；
//   这里启动子进程前把它从环境里删掉（exe 里 RunAsNode fuse 也已关闭）。
// - 某些受限桌面会话里 Chromium 的沙箱初始化会直接 0x80000003 退出；
//   先按正常方式启动，若 15 秒内以崩溃码退出，就自动加 --no-sandbox 重试。
//   正常桌面上第一次就会成功，不会无端关闭沙箱。

internal static class Program
{
    private const string AppExe = "ChangZheng ADM App.exe";
    private const int TimeoutMs = 15000;

    [STAThread]
    private static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string app = Path.Combine(dir, AppExe);
        if (!File.Exists(app))
        {
            MessageBox.Show("找不到主程序：\n" + app, "ChangZheng ADM", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 2;
        }

        int code;
        if (!TryStart(app, dir, args, false, out code)) return 1;
        if (code == 0) return 0;

        if (IsChromiumCrash(code))
        {
            TryStart(app, dir, args, true, out code);
        }
        return 0;
    }

    private static bool TryStart(string app, string dir, string[] args, bool compatibility, out int exitCode)
    {
        exitCode = 0;
        var info = new ProcessStartInfo(app)
        {
            UseShellExecute = false,
            WorkingDirectory = dir,
            Arguments = BuildArguments(args, compatibility),
        };
        info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        info.EnvironmentVariables.Remove("ELECTRON_NO_ATTACH_CONSOLE");
        try
        {
            Process process = Process.Start(info);
            if (process == null) return false;
            if (process.WaitForExit(TimeoutMs)) exitCode = process.ExitCode;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string BuildArguments(string[] args, bool compatibility)
    {
        var builder = new StringBuilder();
        foreach (string arg in args)
        {
            if (builder.Length > 0) builder.Append(' ');
            builder.Append(Quote(arg));
        }
        if (compatibility)
        {
            if (builder.Length > 0) builder.Append(' ');
            builder.Append("--no-sandbox");
        }
        return builder.ToString();
    }

    private static string Quote(string value)
    {
        if (value.Length == 0) return "\"\"";
        if (value.IndexOf(' ') < 0 && value.IndexOf('\t') < 0 && value.IndexOf('"') < 0) return value;
        var builder = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\')
            {
                backslashes++;
            }
            else if (ch == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
            }
            else
            {
                builder.Append('\\', backslashes);
                builder.Append(ch);
                backslashes = 0;
            }
        }
        builder.Append('\\', backslashes * 2);
        builder.Append('"');
        return builder.ToString();
    }

    private static bool IsChromiumCrash(int code)
    {
        // 0x80000003 STATUS_BREAKPOINT / 0xC0000005 ACCESS_VIOLATION
        return code == unchecked((int)0x80000003) || code == unchecked((int)0xC0000005);
    }
}
