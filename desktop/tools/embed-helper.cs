using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>
/// Win32 窗口嵌入 helper（Windows 专用）。
/// 每次调用执行一条命令并输出单行 JSON；由 Electron 主进程 execFile 调用。
/// </summary>
internal static class EmbedHelper
{
    private const int GWL_STYLE = -16;
    private const int WS_CHILD = 0x40000000;
    private const int WS_VISIBLE = 0x10000000;
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_CAPTION = 0x00C00000;
    private const int WS_THICKFRAME = 0x00040000;
    private const int WS_SYSMENU = 0x00080000;
    private const int WS_MINIMIZEBOX = 0x00020000;
    private const int WS_MAXIMIZEBOX = 0x00010000;
    private const int WS_OVERLAPPEDWINDOW = WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
    private const uint SW_SHOW = 5;
    private const uint SW_HIDE = 0;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_FRAMECHANGED = 0x0020;
    private const uint WM_CLOSE = 0x0010;
    private const uint PW_RENDERFULLCONTENT = 0x00000002;
    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    private const uint SRCCOPY = 0x00CC0020;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern IntPtr SetParent(IntPtr hWnd, IntPtr parent);
    [DllImport("user32.dll")] private static extern IntPtr GetParent(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] private static extern int SetWindowLong(IntPtr hWnd, int index, int value);
    [DllImport("user32.dll")] private static extern bool MoveWindow(IntPtr hWnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, uint command);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetWindowDC(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr dest, int x, int y, int width, int height, IntPtr src, int srcX, int srcY, uint flags);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr hWnd, int attribute, ref int value, int size);

    private static string Escape(string value)
    {
        if (value == null) return "";
        return value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n");
    }

    private static IntPtr ParseHandle(string value)
    {
        string text = value.Trim();
        if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) return new IntPtr(Convert.ToInt64(text.Substring(2), 16));
        return new IntPtr(Convert.ToInt64(text));
    }

    private static string Hex(IntPtr handle)
    {
        return "0x" + handle.ToInt64().ToString("x");
    }

    private static Dictionary<string, string> ParseArgs(string[] args)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) continue;
            string key = args[i].Substring(2);
            string value = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal) ? args[++i] : "1";
            map[key] = value;
        }
        return map;
    }

    private static void Emit(string json)
    {
        Console.OutputEncoding = Encoding.UTF8;
        Console.WriteLine(json);
    }

    private static void Main(string[] args)
    {
        SetProcessDPIAware();
        Dictionary<string, string> options = ParseArgs(args);
        string command = args.Length > 0 ? args[0] : "version";
        try
        {
            switch (command)
            {
                case "version":
                    Emit("{\"ok\":true,\"version\":\"1.0\",\"os\":\"" + Escape(Environment.OSVersion.VersionString) + "\"}");
                    break;
                case "find":
                    Find(options);
                    break;
                case "attach":
                    Attach(options);
                    break;
                case "detach":
                    Detach(options);
                    break;
                case "move":
                    Move(options);
                    break;
                case "dark":
                    Dark(options);
                    break;
                case "focus":
                    IntPtr focus = ParseHandle(options["hwnd"]);
                    Emit("{\"ok\":" + (SetForegroundWindow(focus) ? "true" : "false") + ",\"hwnd\":\"" + Hex(focus) + "\"}");
                    break;
                case "screenshot":
                    Screenshot(options);
                    break;
                case "close":
                    IntPtr close = ParseHandle(options["hwnd"]);
                    Emit("{\"ok\":" + (PostMessage(close, WM_CLOSE, IntPtr.Zero, IntPtr.Zero) ? "true" : "false") + ",\"hwnd\":\"" + Hex(close) + "\"}");
                    break;
                default:
                    Emit("{\"ok\":false,\"error\":\"unknown command\"}");
                    break;
            }
        }
        catch (Exception error)
        {
            Emit("{\"ok\":false,\"error\":\"" + Escape(error.Message) + "\"}");
        }
    }

    private static void Find(Dictionary<string, string> options)
    {
        uint pid = options.ContainsKey("pid") ? Convert.ToUInt32(options["pid"]) : 0;
        var rows = new List<string>();
        EnumWindows((hWnd, lParam) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            uint owner;
            GetWindowThreadProcessId(hWnd, out owner);
            if (pid != 0 && owner != pid) return true;
            int length = GetWindowTextLength(hWnd);
            if (length <= 0) return true;
            var title = new StringBuilder(length + 1);
            GetWindowText(hWnd, title, title.Capacity);
            var cls = new StringBuilder(256);
            GetClassName(hWnd, cls, cls.Capacity);
            RECT rect;
            GetWindowRect(hWnd, out rect);
            int width = Math.Max(0, rect.Right - rect.Left);
            int height = Math.Max(0, rect.Bottom - rect.Top);
            if (width < 80 || height < 60) return true;
            rows.Add("{\"hwnd\":\"" + Hex(hWnd) + "\",\"pid\":" + owner + ",\"title\":\"" + Escape(title.ToString()) + "\",\"class\":\"" + Escape(cls.ToString()) + "\",\"width\":" + width + ",\"height\":" + height + "}");
            return true;
        }, IntPtr.Zero);
        Emit("{\"ok\":true,\"windows\":[" + string.Join(",", rows.ToArray()) + "]}");
    }

    private static void Attach(Dictionary<string, string> options)
    {
        IntPtr child = ParseHandle(options["hwnd"]);
        IntPtr parent = ParseHandle(options["parent"]);
        int style = GetWindowLong(child, GWL_STYLE);
        int next = (style & ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)) | WS_CHILD | WS_VISIBLE;
        SetWindowLong(child, GWL_STYLE, next);
        SetParent(child, parent);
        SetWindowPos(child, IntPtr.Zero, 0, 0, 0, 0, SWP_NOZORDER | SWP_FRAMECHANGED);
        ShowWindow(child, SW_SHOW);
        Emit("{\"ok\":true,\"hwnd\":\"" + Hex(child) + "\",\"parent\":\"" + Hex(parent) + "\"}");
    }

    private static void Detach(Dictionary<string, string> options)
    {
        IntPtr child = ParseHandle(options["hwnd"]);
        SetParent(child, IntPtr.Zero);
        SetWindowLong(child, GWL_STYLE, WS_OVERLAPPEDWINDOW | WS_VISIBLE);
        SetWindowPos(child, IntPtr.Zero, 0, 0, 0, 0, SWP_NOZORDER | SWP_FRAMECHANGED);
        Emit("{\"ok\":true,\"hwnd\":\"" + Hex(child) + "\"}");
    }

    private static void Move(Dictionary<string, string> options)
    {
        IntPtr child = ParseHandle(options["hwnd"]);
        int x = (int)Math.Round(Convert.ToDouble(options["x"]));
        int y = (int)Math.Round(Convert.ToDouble(options["y"]));
        int w = Math.Max(1, (int)Math.Round(Convert.ToDouble(options["w"])));
        int h = Math.Max(1, (int)Math.Round(Convert.ToDouble(options["h"])));
        MoveWindow(child, x, y, w, h, true);
        Emit("{\"ok\":true,\"hwnd\":\"" + Hex(child) + "\"}");
    }

    private static void Dark(Dictionary<string, string> options)
    {
        IntPtr child = ParseHandle(options["hwnd"]);
        int enabled = options.ContainsKey("enable") && options["enable"] == "1" ? 1 : 0;
        int result = DwmSetWindowAttribute(child, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
        Emit("{\"ok\":true,\"result\":" + result + ",\"hwnd\":\"" + Hex(child) + "\"}");
    }

    private static void Screenshot(Dictionary<string, string> options)
    {
        IntPtr child = ParseHandle(options["hwnd"]);
        string output = options.ContainsKey("out") ? options["out"] : null;
        if (String.IsNullOrWhiteSpace(output)) throw new InvalidOperationException("缺少 --out");
        RECT rect;
        if (!GetWindowRect(child, out rect)) throw new InvalidOperationException("GetWindowRect 失败");
        int width = Math.Max(1, rect.Right - rect.Left);
        int height = Math.Max(1, rect.Bottom - rect.Top);
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                IntPtr hdc = graphics.GetHdc();
                try
                {
                    // PrintWindow 对嵌入的子窗口常返回白屏；先用窗口 DC 做 BitBlt，
                    // 失败/空白时再退回 PrintWindow。
                    bool copied = false;
                    IntPtr windowDc = GetWindowDC(child);
                    if (windowDc != IntPtr.Zero)
                    {
                        try { copied = BitBlt(hdc, 0, 0, width, height, windowDc, 0, 0, SRCCOPY); }
                        finally { ReleaseDC(child, windowDc); }
                    }
                    if (!copied)
                    {
                        PrintWindow(child, hdc, PW_RENDERFULLCONTENT);
                    }
                }
                finally { graphics.ReleaseHdc(hdc); }
            }
            Directory.CreateDirectory(Path.GetDirectoryName(output));
            bitmap.Save(output, ImageFormat.Png);
        }
        Emit("{\"ok\":true,\"path\":\"" + Escape(output) + "\",\"width\":" + width + ",\"height\":" + height + "}");
    }
}
