using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

// ChangZheng ADM 卸载器：由安装器复制到安装目录，注册表 UninstallString 指向它。
// 参数：/S 静默卸载。

internal static class Program
{
    private const string AppName = "ChangZheng ADM";
    private const string AppExe = "ChangZheng ADM.exe";
    private const string AppRegKey = @"Software\ChangZheng ADM";
    private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ChangZhengADM";

    [STAThread]
    private static int Main(string[] args)
    {
        bool silent = false;
        foreach (string arg in args)
        {
            if (string.Equals(arg, "/s", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(arg, "/silent", StringComparison.OrdinalIgnoreCase)) silent = true;
        }

        string target = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        if (!silent)
        {
            DialogResult answer = MessageBox.Show(
                "确定卸载 " + AppName + " 吗？\n\n安装目录：" + target + "\n\n用户数据（%APPDATA%\\" + AppName + "）会保留。",
                "卸载 " + AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (answer != DialogResult.Yes) return 0;
        }

        KillRunningApp();

        try
        {
            string desktop = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk");
            if (File.Exists(desktop)) File.Delete(desktop);

            string programs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName);
            if (Directory.Exists(programs)) Directory.Delete(programs, true);
        }
        catch (Exception ex)
        {
            Log("shortcut cleanup failed: " + ex.Message);
        }

        try
        {
            Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false);
            Registry.CurrentUser.DeleteSubKeyTree(AppRegKey, false);
        }
        catch (Exception ex)
        {
            Log("registry cleanup failed: " + ex.Message);
        }

        // 进程占着自己的文件，交给 cmd 等一秒后删目录
        try
        {
            var info = new ProcessStartInfo("cmd.exe",
                "/c ping -n 2 127.0.0.1 >nul & rmdir /s /q \"" + target + "\"");
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(info);
        }
        catch (Exception ex)
        {
            Log("schedule delete failed: " + ex.Message);
            if (!silent) MessageBox.Show("无法删除安装目录，请手动删除：" + target, "卸载", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }

        if (!silent) MessageBox.Show("已卸载 " + AppName + "。", "卸载", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 0;
    }

    private static void KillRunningApp()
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
                // 进程可能已经退出
            }
        }
    }

    private static void Log(string message)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName);
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "installer.log"),
                DateTime.Now.ToString("s") + " [uninstall] " + message + Environment.NewLine);
        }
        catch
        {
            // 日志失败不影响卸载
        }
    }
}
