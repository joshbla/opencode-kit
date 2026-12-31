using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading;

namespace Win32WindowCapture;

internal static unsafe class Program
{
    private const int MaxOutputWidth = 3840;
    private const int MaxOutputHeight = 2160;
    private const int MinWindowDimension = 16;
    private const long TicksPerSecond = 10_000_000L; // 100ns units (WinRT TimeSpan & Media Foundation)

    private const int ExitFailure = 1;
    private const int ExitPermissionDenied = 2;
    private const int ExitInterrupted = 130;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false,
    };

    private sealed class HelperException : Exception
    {
        public string Prefix { get; }
        public int ExitCode { get; }

        public HelperException(string prefix, string message, int exitCode = ExitFailure)
            : base(message)
        {
            Prefix = prefix;
            ExitCode = exitCode;
        }
    }

    private sealed class RecordConfig
    {
        public long WindowId { get; init; }
        public string OutputPath { get; init; } = "";
        public double Duration { get; init; }
        public int Fps { get; init; }
        public int Scale { get; init; }
        public bool ShowsCursor { get; init; }
    }

    private sealed class WindowInfo
    {
        public long windowID { get; init; }
        public string ownerName { get; init; } = "";
        public int ownerPID { get; init; }
        public string title { get; init; } = "";
        public int width { get; init; }
        public int height { get; init; }
        public int x { get; init; }
        public int y { get; init; }
        public bool onScreen { get; init; }
        public bool isActive { get; init; }
    }

    private sealed class RecordResult
    {
        public long windowID { get; init; }
        public string ownerName { get; init; } = "";
        public string title { get; init; } = "";
        public string output { get; init; } = "";
        public int width { get; init; }
        public int height { get; init; }
        public int fps { get; init; }
        public double requestedDuration { get; init; }
        public double actualDuration { get; init; }
        public int framesWritten { get; init; }
        public long bytes { get; init; }
    }

    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

        // Enable Per-Monitor V2 DPI awareness so window bounds and WGC surfaces
        // use consistent physical pixel coordinates.
        _ = Native.SetProcessDpiAwarenessContext(Native.DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

        int roHr = Native.RoInitialize(Native.RO_INIT_MULTITHREADED);
        bool roInitialized = roHr >= 0;

        try
        {
            if (args.Length == 0)
            {
                throw new HelperException("INVALID_ARGUMENT", "Expected one of --check-permission, --list, or --record.");
            }

            switch (args[0])
            {
                case "--check-permission":
                    if (args.Length != 1)
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--check-permission does not accept additional arguments.");
                    }
                    bool supported = IsGraphicsCaptureSupported();
                    WriteJson(new { granted = supported });
                    return 0;

                case "--list":
                    if (args.Length != 1)
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--list does not accept additional arguments.");
                    }
                    if (!IsGraphicsCaptureSupported())
                    {
                        throw new HelperException(
                            "PERMISSION_DENIED",
                            "Windows Graphics Capture is not supported on this Windows version (requires Windows 10 version 1903 or later).",
                            ExitPermissionDenied);
                    }
                    List<WindowInfo> windows = EnumerateCapturableWindows();
                    WriteJson(windows);
                    return 0;

                case "--record":
                    RecordConfig config = ParseRecordArgs(args);
                    if (!IsGraphicsCaptureSupported())
                    {
                        throw new HelperException(
                            "PERMISSION_DENIED",
                            "Windows Graphics Capture is not supported on this Windows version (requires Windows 10 version 1903 or later).",
                            ExitPermissionDenied);
                    }
                    RecordResult summary = RunRecord(config);
                    WriteJson(summary);
                    return 0;

                default:
                    throw new HelperException(
                        "INVALID_ARGUMENT",
                        $"Unknown command: {args[0]}. Expected --check-permission, --list, or --record.");
            }
        }
        catch (HelperException ex)
        {
            Console.Error.WriteLine($"{ex.Prefix}: {ex.Message}");
            return ex.ExitCode;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"CAPTURE_FAILED: {ex.Message}");
            return ExitFailure;
        }
        finally
        {
            if (roInitialized)
            {
                Native.RoUninitialize();
            }
        }
    }

    private static void WriteJson<T>(T value)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(value, JsonOptions));
    }

    private static RecordConfig ParseRecordArgs(string[] args)
    {
        long? windowId = null;
        string? outputPath = null;
        double? duration = null;
        int? fps = null;
        int? scale = null;
        bool? showsCursor = null;

        int i = 1;
        while (i < args.Length)
        {
            string flag = args[i];
            if (i + 1 >= args.Length)
            {
                throw new HelperException("INVALID_ARGUMENT", $"Missing value for {flag}.");
            }
            string value = args[i + 1];
            i += 2;

            switch (flag)
            {
                case "--window-id":
                    if (windowId.HasValue) throw new HelperException("INVALID_ARGUMENT", "Duplicate --window-id flag.");
                    if (!long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out long parsedId) || parsedId <= 0)
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--window-id must be a positive integer.");
                    }
                    windowId = parsedId;
                    break;

                case "--output":
                    if (outputPath is not null) throw new HelperException("INVALID_ARGUMENT", "Duplicate --output flag.");
                    if (!Path.IsPathFullyQualified(value) || !value.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--output must be an absolute path ending in .mp4.");
                    }
                    outputPath = value;
                    break;

                case "--duration":
                    if (duration.HasValue) throw new HelperException("INVALID_ARGUMENT", "Duplicate --duration flag.");
                    if (!double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out double parsedDuration)
                        || !double.IsFinite(parsedDuration) || parsedDuration < 0.1 || parsedDuration > 3600.0)
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--duration must be a finite number between 0.1 and 3600.");
                    }
                    duration = parsedDuration;
                    break;

                case "--fps":
                    if (fps.HasValue) throw new HelperException("INVALID_ARGUMENT", "Duplicate --fps flag.");
                    if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out int parsedFps)
                        || parsedFps < 1 || parsedFps > 120)
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--fps must be an integer between 1 and 120.");
                    }
                    fps = parsedFps;
                    break;

                case "--scale":
                    if (scale.HasValue) throw new HelperException("INVALID_ARGUMENT", "Duplicate --scale flag.");
                    if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out int parsedScale)
                        || (parsedScale != 1 && parsedScale != 2))
                    {
                        throw new HelperException("INVALID_ARGUMENT", "--scale must be 1 or 2.");
                    }
                    scale = parsedScale;
                    break;

                case "--cursor":
                    if (showsCursor.HasValue) throw new HelperException("INVALID_ARGUMENT", "Duplicate --cursor flag.");
                    if (value == "true") showsCursor = true;
                    else if (value == "false") showsCursor = false;
                    else throw new HelperException("INVALID_ARGUMENT", "--cursor must be true or false.");
                    break;

                default:
                    throw new HelperException("INVALID_ARGUMENT", $"Unknown option: {flag}.");
            }
        }

        if (!windowId.HasValue) throw new HelperException("INVALID_ARGUMENT", "--record requires --window-id.");
        if (outputPath is null) throw new HelperException("INVALID_ARGUMENT", "--record requires --output.");
        if (!duration.HasValue) throw new HelperException("INVALID_ARGUMENT", "--record requires --duration.");
        if (!fps.HasValue) throw new HelperException("INVALID_ARGUMENT", "--record requires --fps.");

        return new RecordConfig
        {
            WindowId = windowId.Value,
            OutputPath = outputPath,
            Duration = duration.Value,
            Fps = fps.Value,
            Scale = scale ?? 1,
            ShowsCursor = showsCursor ?? false,
        };
    }

    private static void ValidateOutputPath(string outputPath)
    {
        string? parent = Path.GetDirectoryName(outputPath);
        if (string.IsNullOrEmpty(parent) || !Directory.Exists(parent))
        {
            throw new HelperException("INVALID_ARGUMENT", $"Output parent directory does not exist: {parent ?? "(none)"}");
        }
        if (File.Exists(outputPath) || Directory.Exists(outputPath))
        {
            throw new HelperException("INVALID_ARGUMENT", $"Output path already exists: {outputPath}");
        }
    }

    private static bool IsGraphicsCaptureSupported()
    {
        IntPtr hstring = IntPtr.Zero;
        IntPtr factory = IntPtr.Zero;
        try
        {
            const string className = "Windows.Graphics.Capture.GraphicsCaptureSession";
            int hr = Native.WindowsCreateString(className, (uint)className.Length, out hstring);
            if (hr < 0) return false;

            Guid iid = Guids.IGraphicsCaptureSessionStatics;
            hr = Native.RoGetActivationFactory(hstring, ref iid, out factory);
            if (hr < 0 || factory == IntPtr.Zero) return false;

            // IGraphicsCaptureSessionStatics::IsSupported is vtable slot 6
            var fn = (delegate* unmanaged[Stdcall]<IntPtr, byte*, int>)ComVtable(factory, 6);
            byte supported = 0;
            hr = fn(factory, &supported);
            return hr >= 0 && supported != 0;
        }
        catch
        {
            return false;
        }
        finally
        {
            ReleaseCom(ref factory);
            if (hstring != IntPtr.Zero) Native.WindowsDeleteString(hstring);
        }
    }

    // -------------------------------------------------------------------------
    // Window enumeration & metadata
    // -------------------------------------------------------------------------

    private static readonly HashSet<string> ExcludedShellClasses = new(StringComparer.OrdinalIgnoreCase)
    {
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "EdgeUiInputTopWndClass",
        "Windows.UI.Core.CoreWindow",
        "MultitaskingViewFrame",
        "ForegroundStaging",
        "Shell_InputSwitchTopLevelWindow",
        "TaskListThumbnailWnd",
        "NotifyIconOverflowWindow",
        "TopLevelWindowForOverflowXamlIsland",
    };

    private static readonly HashSet<string> ExcludedShellProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "TextInputHost",
        "ShellExperienceHost",
        "StartMenuExperienceHost",
        "SearchHost",
        "SearchApp",
        "LockApp",
        "SystemSettingsBroker",
        "Widgets",
    };

    private static List<WindowInfo> EnumerateCapturableWindows()
    {
        IntPtr shellWnd = Native.GetShellWindow();
        IntPtr desktopWnd = Native.GetDesktopWindow();
        IntPtr foregroundWnd = Native.GetForegroundWindow();
        var results = new List<WindowInfo>();
        var pidNameCache = new Dictionary<uint, string>();

        Native.EnumWindows((hwnd, _) =>
        {
            if (hwnd == IntPtr.Zero || hwnd == shellWnd || hwnd == desktopWnd) return true;
            if (!Native.IsWindowVisible(hwnd)) return true;

            long idValue = hwnd.ToInt64();
            if (idValue <= 0 || idValue > 9_007_199_254_740_991L) return true;

            long style = Native.GetWindowLongPtr(hwnd, Native.GWL_STYLE).ToInt64();
            if ((style & Native.WS_CHILD) != 0) return true;

            long exStyle = Native.GetWindowLongPtr(hwnd, Native.GWL_EXSTYLE).ToInt64();
            bool isAppWindow = (exStyle & Native.WS_EX_APPWINDOW) != 0;
            if (!isAppWindow && ((exStyle & Native.WS_EX_TOOLWINDOW) != 0 || (exStyle & Native.WS_EX_NOACTIVATE) != 0))
            {
                return true;
            }
            if (!isAppWindow && Native.GetWindow(hwnd, Native.GW_OWNER) != IntPtr.Zero)
            {
                return true;
            }

            string className = GetWindowClassName(hwnd);
            if (ExcludedShellClasses.Contains(className)) return true;

            bool isMinimized = Native.IsIconic(hwnd);
            bool isCloaked = IsWindowCloaked(hwnd);
            string title = GetWindowTitle(hwnd);

            // Suspended or hidden UWP ApplicationFrameWindow entries without a title
            // are background shell frames rather than user windows.
            if (isCloaked && string.IsNullOrWhiteSpace(title) &&
                string.Equals(className, "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (!TryGetWindowBounds(hwnd, isMinimized, out Native.RECT rect)) return true;
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width < MinWindowDimension || height < MinWindowDimension) return true;

            uint ownerPid = ResolveEffectiveOwnerPid(hwnd, className);
            if (ownerPid == 0) return true;

            string ownerName = GetProcessOwnerName(ownerPid, pidNameCache);
            if (string.IsNullOrWhiteSpace(ownerName)) return true;
            if (ExcludedShellProcesses.Contains(ownerName)) return true;

            // Skip untitled invisible/cloaked system frames from ApplicationFrameHost itself
            // (which occur when a UWP app has no hosted CoreWindow).
            if (string.Equals(ownerName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase)
                && (isCloaked || string.IsNullOrWhiteSpace(title)))
            {
                return true;
            }

            bool onScreen = !isMinimized && !isCloaked;
            bool isActive = onScreen && hwnd == foregroundWnd;

            results.Add(new WindowInfo
            {
                windowID = idValue,
                ownerName = ownerName,
                ownerPID = unchecked((int)ownerPid),
                title = title,
                width = width,
                height = height,
                x = rect.Left,
                y = rect.Top,
                onScreen = onScreen,
                isActive = isActive,
            });
            return true;
        }, IntPtr.Zero);

        results.Sort((a, b) =>
        {
            int cmp = StringComparer.OrdinalIgnoreCase.Compare(a.ownerName, b.ownerName);
            if (cmp != 0) return cmp;
            cmp = StringComparer.OrdinalIgnoreCase.Compare(a.title, b.title);
            if (cmp != 0) return cmp;
            return a.windowID.CompareTo(b.windowID);
        });

        return results;
    }

    private static string GetWindowTitle(IntPtr hwnd)
    {
        int len = Native.GetWindowTextLengthW(hwnd);
        if (len <= 0) return "";
        char[] buf = new char[len + 1];
        int copied = Native.GetWindowTextW(hwnd, buf, buf.Length);
        return copied > 0 ? new string(buf, 0, copied) : "";
    }

    private static string GetWindowClassName(IntPtr hwnd)
    {
        char[] buf = new char[256];
        int copied = Native.GetClassNameW(hwnd, buf, buf.Length);
        return copied > 0 ? new string(buf, 0, copied) : "";
    }

    private static bool IsWindowCloaked(IntPtr hwnd)
    {
        int cloaked = 0;
        int hr = Native.DwmGetWindowAttribute(hwnd, Native.DWMWA_CLOAKED, &cloaked, sizeof(int));
        return hr >= 0 && cloaked != 0;
    }

    private static bool TryGetWindowBounds(IntPtr hwnd, bool isMinimized, out Native.RECT rect)
    {
        if (isMinimized)
        {
            Native.WINDOWPLACEMENT placement = default;
            placement.length = (uint)sizeof(Native.WINDOWPLACEMENT);
            if (Native.GetWindowPlacement(hwnd, ref placement))
            {
                rect = placement.rcNormalPosition;
                return true;
            }
        }

        Native.RECT dwmRect = default;
        if (Native.DwmGetWindowAttribute(hwnd, Native.DWMWA_EXTENDED_FRAME_BOUNDS, &dwmRect, sizeof(Native.RECT)) >= 0)
        {
            if (dwmRect.Right > dwmRect.Left && dwmRect.Bottom > dwmRect.Top)
            {
                rect = dwmRect;
                return true;
            }
        }

        return Native.GetWindowRect(hwnd, out rect);
    }

    private static uint ResolveEffectiveOwnerPid(IntPtr hwnd, string className)
    {
        Native.GetWindowThreadProcessId(hwnd, out uint pid);
        if (!string.Equals(className, "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase))
        {
            return pid;
        }

        uint childPid = 0;
        Native.EnumChildWindows(hwnd, (child, _) =>
        {
            Native.GetWindowThreadProcessId(child, out uint cpid);
            if (cpid != 0 && cpid != pid)
            {
                string childClass = GetWindowClassName(child);
                if (string.Equals(childClass, "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase))
                {
                    childPid = cpid;
                    return false;
                }
                if (childPid == 0) childPid = cpid;
            }
            return true;
        }, IntPtr.Zero);

        return childPid != 0 ? childPid : pid;
    }

    private static string GetProcessOwnerName(uint pid, Dictionary<uint, string>? cache = null)
    {
        if (cache is not null && cache.TryGetValue(pid, out string? cached))
        {
            return cached;
        }

        string name = "";
        IntPtr hProcess = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProcess != IntPtr.Zero)
        {
            try
            {
                char[] buf = new char[1024];
                uint size = (uint)buf.Length;
                if (Native.QueryFullProcessImageNameW(hProcess, 0, buf, ref size) && size > 0)
                {
                    string fullPath = new string(buf, 0, (int)size);
                    name = Path.GetFileNameWithoutExtension(fullPath);
                }
            }
            finally
            {
                Native.CloseHandle(hProcess);
            }
        }

        if (string.IsNullOrWhiteSpace(name))
        {
            try
            {
                using Process proc = Process.GetProcessById(unchecked((int)pid));
                name = proc.ProcessName;
            }
            catch
            {
                name = "";
            }
        }

        if (cache is not null)
        {
            cache[pid] = name;
        }
        return name;
    }

    private static bool IsBlockedByUipi(uint targetPid)
    {
        if (targetPid == (uint)Environment.ProcessId) return false;

        uint selfIl = GetProcessIntegrityLevel(Native.GetCurrentProcess(), out bool selfOk);
        IntPtr hTarget = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, targetPid);
        if (hTarget == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            return err == Native.ERROR_ACCESS_DENIED;
        }

        try
        {
            uint targetIl = GetProcessIntegrityLevel(hTarget, out bool targetOk);
            if (!targetOk)
            {
                int err = Marshal.GetLastWin32Error();
                return err == Native.ERROR_ACCESS_DENIED;
            }
            if (selfOk && targetIl > selfIl)
            {
                return true;
            }
            return false;
        }
        finally
        {
            Native.CloseHandle(hTarget);
        }
    }

    private static uint GetProcessIntegrityLevel(IntPtr hProcess, out bool ok)
    {
        ok = false;
        if (!Native.OpenProcessToken(hProcess, Native.TOKEN_QUERY, out IntPtr hToken))
        {
            return 0;
        }

        try
        {
            uint needed = 0;
            Native.GetTokenInformation(hToken, Native.TokenIntegrityLevel, IntPtr.Zero, 0, out needed);
            if (needed == 0) return 0;

            IntPtr buffer = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!Native.GetTokenInformation(hToken, Native.TokenIntegrityLevel, buffer, needed, out _))
                {
                    return 0;
                }
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                if (sid == IntPtr.Zero) return 0;

                IntPtr countPtr = Native.GetSidSubAuthorityCount(sid);
                if (countPtr == IntPtr.Zero) return 0;
                byte subAuthCount = Marshal.ReadByte(countPtr);
                if (subAuthCount == 0) return 0;

                IntPtr ridPtr = Native.GetSidSubAuthority(sid, (uint)(subAuthCount - 1));
                if (ridPtr == IntPtr.Zero) return 0;

                ok = true;
                return unchecked((uint)Marshal.ReadInt32(ridPtr));
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        finally
        {
            Native.CloseHandle(hToken);
        }
    }

    // -------------------------------------------------------------------------
    // Recording via Windows Graphics Capture + D3D11 + Media Foundation H.264
    // -------------------------------------------------------------------------

    private static (int width, int height) ComputeEvenPixelDimensions(int rawW, int rawH, int scale)
    {
        double w = rawW * (double)scale;
        double h = rawH * (double)scale;

        if (w > MaxOutputWidth || h > MaxOutputHeight)
        {
            double factor = Math.Min(MaxOutputWidth / w, MaxOutputHeight / h);
            w *= factor;
            h *= factor;
        }

        int evenW = Math.Max(2, ((int)Math.Round(w) / 2) * 2);
        int evenH = Math.Max(2, ((int)Math.Round(h) / 2) * 2);
        return (Math.Min(MaxOutputWidth, evenW), Math.Min(MaxOutputHeight, evenH));
    }

    private static RecordResult RunRecord(RecordConfig config)
    {
        ValidateOutputPath(config.OutputPath);

        IntPtr hwnd = new IntPtr(config.WindowId);
        if (!Native.IsWindow(hwnd))
        {
            throw new HelperException("WINDOW_NOT_FOUND", $"Window ID {config.WindowId} was not found or is not capturable.");
        }
        if (!Native.IsWindowVisible(hwnd))
        {
            throw new HelperException("WINDOW_NOT_FOUND", $"Window ID {config.WindowId} is not visible or is not capturable.");
        }
        if (Native.IsIconic(hwnd))
        {
            throw new HelperException(
                "CAPTURE_FAILED",
                $"Window ID {config.WindowId} is minimized and has no active DWM surface to capture. Restore the window before recording.");
        }
        if (IsWindowCloaked(hwnd))
        {
            throw new HelperException(
                "CAPTURE_FAILED",
                $"Window ID {config.WindowId} is cloaked (for example on another virtual desktop or suspended) and has no active DWM surface to capture.");
        }

        string className = GetWindowClassName(hwnd);
        Native.GetWindowThreadProcessId(hwnd, out uint rawPid);
        uint effectivePid = ResolveEffectiveOwnerPid(hwnd, className);
        if (IsBlockedByUipi(rawPid) || (effectivePid != rawPid && IsBlockedByUipi(effectivePid)))
        {
            throw new HelperException(
                "PERMISSION_DENIED",
                $"Window ID {config.WindowId} belongs to an elevated (administrator) process and cannot be captured from a non-elevated process due to Windows UIPI.",
                ExitPermissionDenied);
        }

        string ownerName = GetProcessOwnerName(effectivePid);
        string title = GetWindowTitle(hwnd);

        IntPtr d3dDevice = IntPtr.Zero;
        IntPtr d3dContext = IntPtr.Zero;
        IntPtr dxgiDevice = IntPtr.Zero;
        IntPtr winrtDevice = IntPtr.Zero;
        IntPtr captureItem = IntPtr.Zero;
        IntPtr framePool = IntPtr.Zero;
        IntPtr captureSession = IntPtr.Zero;
        ComEventHandler? frameArrivedHandler = null;
        ComEventHandler? closedHandler = null;
        long frameArrivedToken = 0;
        long closedToken = 0;
        bool mfStarted = false;
        WindowRecorder? recorder = null;

        ConsoleCancelEventHandler? cancelHandler = null;

        try
        {
            int mfHr = Native.MFStartup(Native.MF_VERSION, 0);
            if (mfHr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"MFStartup failed (HRESULT 0x{mfHr:X8}).");
            }
            mfStarted = true;

            // Create D3D11 device (hardware first, WARP fallback).
            CreateD3D11Device(out d3dDevice, out d3dContext);

            // Wrap as WinRT IDirect3DDevice.
            Guid iidDxgiDevice = Guids.IDXGIDevice;
            int hr = QueryInterface(d3dDevice, ref iidDxgiDevice, out dxgiDevice);
            if (hr < 0 || dxgiDevice == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"QueryInterface(IDXGIDevice) failed (0x{hr:X8}).");
            }

            hr = Native.CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice, out IntPtr inspectableDevice);
            if (hr < 0 || inspectableDevice == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"CreateDirect3D11DeviceFromDXGIDevice failed (0x{hr:X8}).");
            }
            try
            {
                Guid iidDirect3DDevice = Guids.IDirect3DDevice;
                hr = QueryInterface(inspectableDevice, ref iidDirect3DDevice, out winrtDevice);
                if (hr < 0 || winrtDevice == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"QueryInterface(IDirect3DDevice) failed (0x{hr:X8}).");
                }
            }
            finally
            {
                ReleaseCom(ref inspectableDevice);
            }

            // Create GraphicsCaptureItem for HWND.
            captureItem = CreateCaptureItemForWindow(hwnd, config.WindowId);
            Native.SizeInt32 itemSize = GetCaptureItemSize(captureItem);
            if (itemSize.Width <= 0 || itemSize.Height <= 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"Window ID {config.WindowId} has non-positive capture dimensions ({itemSize.Width}x{itemSize.Height}).");
            }

            (int outWidth, int outHeight) = ComputeEvenPixelDimensions(itemSize.Width, itemSize.Height, config.Scale);

            // Create Media Foundation H.264 sink writer & recorder.
            recorder = new WindowRecorder(
                d3dDevice,
                d3dContext,
                winrtDevice,
                hwnd,
                config.OutputPath,
                outWidth,
                outHeight,
                config.Fps,
                config.Duration,
                itemSize);

            // Create FreeThreaded frame pool (requires no DispatcherQueue / STA message pump).
            framePool = CreateFreeThreadedFramePool(winrtDevice, itemSize);
            recorder.AttachFramePool(framePool);

            // Subscribe to FrameArrived and Closed events.
            frameArrivedHandler = new ComEventHandler(
                Guids.TypedEventHandler_FramePool_Object,
                recorder.OnFrameArrived,
                ex => recorder.Abort(new HelperException("CAPTURE_FAILED", $"Unexpected error in FrameArrived callback: {ex.Message}")));
            hr = AddFrameArrived(framePool, frameArrivedHandler.NativePtr, out frameArrivedToken);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFramePool.add_FrameArrived failed (0x{hr:X8}).");
            }

            closedHandler = new ComEventHandler(
                Guids.TypedEventHandler_CaptureItem_Object,
                recorder.OnItemClosed,
                ex => recorder.Abort(new HelperException("CAPTURE_FAILED", $"Unexpected error in Closed callback: {ex.Message}")));
            hr = AddItemClosed(captureItem, closedHandler.NativePtr, out closedToken);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"GraphicsCaptureItem.add_Closed failed (0x{hr:X8}).");
            }

            // Create & configure capture session (cursor + disable yellow capture border when supported).
            captureSession = CreateCaptureSession(framePool, captureItem);
            ConfigureCaptureSession(captureSession, config.ShowsCursor, config.Fps);

            // Handle Ctrl+C / cancel cleanly.
            cancelHandler = (_, e) =>
            {
                e.Cancel = true;
                recorder.Abort(new HelperException("INTERRUPTED", $"Capture stopped by signal ({ExitInterrupted}).", ExitInterrupted));
            };
            Console.CancelKeyPress += cancelHandler;

            double startupTimeoutSeconds = Math.Max(3.0, Math.Min(10.0, config.Duration + 2.0));
            recorder.StartWatchers(startupTimeoutSeconds);

            // Start capture!
            var startCaptureFn = (delegate* unmanaged[Stdcall]<IntPtr, int>)ComVtable(captureSession, 6);
            hr = startCaptureFn(captureSession);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"GraphicsCaptureSession.StartCapture failed (0x{hr:X8}).");
            }

            // Wait until recording completes or fails.
            recorder.WaitUntilDone();

            // Stop capture session and frame pool BEFORE finalizing writer so no
            // callbacks race or deadlock with Close().
            CloseAndReleaseSessionAndPool(
                ref captureSession,
                ref framePool,
                ref frameArrivedToken,
                ref captureItem,
                ref closedToken);

            (int framesWritten, double actualDuration) = recorder.FinalizeRecording();

            FileInfo fi = new(config.OutputPath);
            if (!fi.Exists || fi.Length <= 0)
            {
                throw new HelperException("CAPTURE_FAILED", "Recorded MP4 file is missing or empty.");
            }

            return new RecordResult
            {
                windowID = config.WindowId,
                ownerName = ownerName,
                title = title,
                output = config.OutputPath,
                width = outWidth,
                height = outHeight,
                fps = config.Fps,
                requestedDuration = config.Duration,
                actualDuration = Math.Round(actualDuration * 1000.0) / 1000.0,
                framesWritten = framesWritten,
                bytes = fi.Length,
            };
        }
        catch
        {
            CloseAndReleaseSessionAndPool(
                ref captureSession,
                ref framePool,
                ref frameArrivedToken,
                ref captureItem,
                ref closedToken);

            recorder?.Dispose();
            recorder = null;

            TryDeleteFile(config.OutputPath);
            throw;
        }
        finally
        {
            if (cancelHandler is not null)
            {
                Console.CancelKeyPress -= cancelHandler;
            }

            CloseAndReleaseSessionAndPool(
                ref captureSession,
                ref framePool,
                ref frameArrivedToken,
                ref captureItem,
                ref closedToken);

            recorder?.Dispose();
            frameArrivedHandler?.ReleaseOwnerRef();
            closedHandler?.ReleaseOwnerRef();

            CloseComIfClosable(winrtDevice);
            ReleaseCom(ref winrtDevice);
            ReleaseCom(ref dxgiDevice);
            ReleaseCom(ref d3dContext);
            ReleaseCom(ref d3dDevice);

            if (mfStarted)
            {
                _ = Native.MFShutdown();
            }
        }
    }

    private static void CloseAndReleaseSessionAndPool(
        ref IntPtr captureSession,
        ref IntPtr framePool,
        ref long frameArrivedToken,
        ref IntPtr captureItem,
        ref long closedToken)
    {
        if (captureSession != IntPtr.Zero)
        {
            CloseComIfClosable(captureSession);
            ReleaseCom(ref captureSession);
        }
        if (framePool != IntPtr.Zero)
        {
            if (frameArrivedToken != 0)
            {
                var removeFn = (delegate* unmanaged[Stdcall]<IntPtr, long, int>)ComVtable(framePool, 9);
                _ = removeFn(framePool, frameArrivedToken);
                frameArrivedToken = 0;
            }
            CloseComIfClosable(framePool);
            ReleaseCom(ref framePool);
        }
        if (captureItem != IntPtr.Zero)
        {
            if (closedToken != 0)
            {
                var removeFn = (delegate* unmanaged[Stdcall]<IntPtr, long, int>)ComVtable(captureItem, 9);
                _ = removeFn(captureItem, closedToken);
                closedToken = 0;
            }
            ReleaseCom(ref captureItem);
        }
    }

    private static void CreateD3D11Device(out IntPtr device, out IntPtr context)
    {
        uint[] featureLevels = { 0xb100, 0xb000, 0xa100, 0xa000 }; // 11_1, 11_0, 10_1, 10_0
        uint flags = Native.D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        int hr;

        fixed (uint* fl = featureLevels)
        {
            hr = Native.D3D11CreateDevice(
                IntPtr.Zero,
                Native.D3D_DRIVER_TYPE_HARDWARE,
                IntPtr.Zero,
                flags,
                fl,
                (uint)featureLevels.Length,
                Native.D3D11_SDK_VERSION,
                out device,
                out _,
                out context);

            if (hr < 0 || device == IntPtr.Zero)
            {
                hr = Native.D3D11CreateDevice(
                    IntPtr.Zero,
                    Native.D3D_DRIVER_TYPE_WARP,
                    IntPtr.Zero,
                    flags,
                    fl,
                    (uint)featureLevels.Length,
                    Native.D3D11_SDK_VERSION,
                    out device,
                    out _,
                    out context);
            }
        }

        if (hr < 0 || device == IntPtr.Zero || context == IntPtr.Zero)
        {
            throw new HelperException("CAPTURE_FAILED", $"D3D11CreateDevice failed (0x{hr:X8}).");
        }
    }

    private static IntPtr CreateCaptureItemForWindow(IntPtr hwnd, long windowId)
    {
        IntPtr hstring = IntPtr.Zero;
        IntPtr interop = IntPtr.Zero;
        try
        {
            const string className = "Windows.Graphics.Capture.GraphicsCaptureItem";
            int hr = Native.WindowsCreateString(className, (uint)className.Length, out hstring);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"WindowsCreateString failed (0x{hr:X8}).");
            }

            Guid iidInterop = Guids.IGraphicsCaptureItemInterop;
            hr = Native.RoGetActivationFactory(hstring, ref iidInterop, out interop);
            if (hr < 0 || interop == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"Failed to activate GraphicsCaptureItem interop (0x{hr:X8}).");
            }

            Guid iidItem = Guids.IGraphicsCaptureItem;
            // IGraphicsCaptureItemInterop::CreateForWindow is vtable slot 3 (inherits IUnknown)
            var createForWindowFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, Guid*, IntPtr*, int>)ComVtable(interop, 3);
            IntPtr item = IntPtr.Zero;
            hr = createForWindowFn(interop, hwnd, &iidItem, &item);
            if (hr == unchecked((int)0x80070005)) // E_ACCESSDENIED
            {
                throw new HelperException(
                    "PERMISSION_DENIED",
                    $"Access denied creating Windows Graphics Capture item for window ID {windowId} (the window may belong to an elevated/administrator process).",
                    ExitPermissionDenied);
            }
            if (hr == unchecked((int)0x80070057)) // E_INVALIDARG
            {
                throw new HelperException(
                    "CAPTURE_FAILED",
                    $"Windows Graphics Capture rejected window ID {windowId} (it may be minimized, cloaked, protected, or have no capturable DWM surface).");
            }
            if (hr < 0 || item == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"CreateForWindow failed for window ID {windowId} (0x{hr:X8}).");
            }
            return item;
        }
        finally
        {
            ReleaseCom(ref interop);
            if (hstring != IntPtr.Zero) Native.WindowsDeleteString(hstring);
        }
    }

    private static Native.SizeInt32 GetCaptureItemSize(IntPtr captureItem)
    {
        // IGraphicsCaptureItem::get_Size is vtable slot 7
        var getSizeFn = (delegate* unmanaged[Stdcall]<IntPtr, Native.SizeInt32*, int>)ComVtable(captureItem, 7);
        Native.SizeInt32 size = default;
        int hr = getSizeFn(captureItem, &size);
        if (hr < 0)
        {
            throw new HelperException("CAPTURE_FAILED", $"GraphicsCaptureItem.get_Size failed (0x{hr:X8}).");
        }
        return size;
    }

    private static IntPtr CreateFreeThreadedFramePool(IntPtr winrtDevice, Native.SizeInt32 size)
    {
        IntPtr hstring = IntPtr.Zero;
        IntPtr statics2 = IntPtr.Zero;
        try
        {
            const string className = "Windows.Graphics.Capture.Direct3D11CaptureFramePool";
            int hr = Native.WindowsCreateString(className, (uint)className.Length, out hstring);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"WindowsCreateString failed (0x{hr:X8}).");
            }

            Guid iidStatics2 = Guids.IDirect3D11CaptureFramePoolStatics2;
            hr = Native.RoGetActivationFactory(hstring, ref iidStatics2, out statics2);
            if (hr < 0 || statics2 == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"Failed to activate IDirect3D11CaptureFramePoolStatics2 (0x{hr:X8}).");
            }

            // IDirect3D11CaptureFramePoolStatics2::CreateFreeThreaded is vtable slot 6
            var createFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, int, int, Native.SizeInt32, IntPtr*, int>)ComVtable(statics2, 6);
            IntPtr pool = IntPtr.Zero;
            hr = createFn(statics2, winrtDevice, Native.DXGI_FORMAT_B8G8R8A8_UNORM, 2, size, &pool);
            if (hr < 0 || pool == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFramePool.CreateFreeThreaded failed (0x{hr:X8}).");
            }
            return pool;
        }
        finally
        {
            ReleaseCom(ref statics2);
            if (hstring != IntPtr.Zero) Native.WindowsDeleteString(hstring);
        }
    }

    private static int AddFrameArrived(IntPtr framePool, IntPtr handler, out long token)
    {
        // IDirect3D11CaptureFramePool::add_FrameArrived is vtable slot 8
        var addFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, long*, int>)ComVtable(framePool, 8);
        long t = 0;
        int hr = addFn(framePool, handler, &t);
        token = t;
        return hr;
    }

    private static int AddItemClosed(IntPtr captureItem, IntPtr handler, out long token)
    {
        // IGraphicsCaptureItem::add_Closed is vtable slot 8
        var addFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, long*, int>)ComVtable(captureItem, 8);
        long t = 0;
        int hr = addFn(captureItem, handler, &t);
        token = t;
        return hr;
    }

    private static IntPtr CreateCaptureSession(IntPtr framePool, IntPtr captureItem)
    {
        // IDirect3D11CaptureFramePool::CreateCaptureSession is vtable slot 10
        var createFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, IntPtr*, int>)ComVtable(framePool, 10);
        IntPtr session = IntPtr.Zero;
        int hr = createFn(framePool, captureItem, &session);
        if (hr < 0 || session == IntPtr.Zero)
        {
            throw new HelperException("CAPTURE_FAILED", $"CreateCaptureSession failed (0x{hr:X8}).");
        }
        return session;
    }

    private static void ConfigureCaptureSession(IntPtr captureSession, bool showsCursor, int fps)
    {
        // IGraphicsCaptureSession2::put_IsCursorCaptureEnabled (slot 7, Windows 10 2004+)
        Guid iid2 = Guids.IGraphicsCaptureSession2;
        int hr2 = QueryInterface(captureSession, ref iid2, out IntPtr session2);
        if (hr2 < 0 || session2 == IntPtr.Zero)
        {
            throw new HelperException(
                "CAPTURE_FAILED",
                $"Windows Graphics Capture cursor control (IGraphicsCaptureSession2) is unavailable on this Windows version (requires Windows 10 version 2004 or later; HRESULT 0x{hr2:X8}).");
        }
        try
        {
            var putCursor = (delegate* unmanaged[Stdcall]<IntPtr, byte, int>)ComVtable(session2, 7);
            int putHr = putCursor(session2, showsCursor ? (byte)1 : (byte)0);
            if (putHr < 0)
            {
                throw new HelperException(
                    "CAPTURE_FAILED",
                    $"Failed to set cursor capture visibility (showsCursor={showsCursor}) on Windows Graphics Capture session (0x{putHr:X8}).");
            }
        }
        finally
        {
            ReleaseCom(ref session2);
        }

        // IGraphicsCaptureSession3::put_IsBorderRequired (slot 7) — suppress yellow capture border when supported.
        Guid iid3 = Guids.IGraphicsCaptureSession3;
        if (QueryInterface(captureSession, ref iid3, out IntPtr session3) >= 0 && session3 != IntPtr.Zero)
        {
            try
            {
                var putBorder = (delegate* unmanaged[Stdcall]<IntPtr, byte, int>)ComVtable(session3, 7);
                _ = putBorder(session3, 0);
            }
            finally
            {
                ReleaseCom(ref session3);
            }
        }

        // IGraphicsCaptureSession5::put_MinUpdateInterval (slot 7) — Windows 11 24H2+ frame pacing hint.
        if (fps > 0)
        {
            Guid iid5 = Guids.IGraphicsCaptureSession5;
            if (QueryInterface(captureSession, ref iid5, out IntPtr session5) >= 0 && session5 != IntPtr.Zero)
            {
                try
                {
                    long interval = Math.Max(1L, TicksPerSecond / fps);
                    var putInterval = (delegate* unmanaged[Stdcall]<IntPtr, long, int>)ComVtable(session5, 7);
                    _ = putInterval(session5, interval);
                }
                finally
                {
                    ReleaseCom(ref session5);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // WindowRecorder: D3D11 staging copy, BGRA -> NV12, Media Foundation H.264
    // -------------------------------------------------------------------------

    private sealed class WindowRecorder : IDisposable
    {
        private readonly object _lock = new();
        private readonly ManualResetEventSlim _doneEvent = new(false);

        private readonly IntPtr _d3dDevice;
        private readonly IntPtr _d3dContext;
        private readonly IntPtr _winrtDevice;
        private readonly IntPtr _hwnd;
        private readonly string _outputPath;
        private readonly int _outWidth;
        private readonly int _outHeight;
        private readonly int _fps;
        private readonly double _requestedDuration;
        private readonly long _targetEndTicks;
        private readonly long _frameDurationTicks;
        private readonly long _minIntervalTicks;
        private readonly int _nv12Bytes;

        private IntPtr _framePool;
        private Native.SizeInt32 _poolSize;
        private IntPtr _stagingTexture;
        private int _stagingWidth;
        private int _stagingHeight;

        private IntPtr _sinkWriter;
        private uint _streamIndex;
        private bool _writingStarted;

        private byte[] _workingNv12;
        private byte[]? _lastNv12;
        private long? _startTicks;
        private long _lastWrittenTicks = -1;
        private int _framesWritten;
        private bool _ended;
        private HelperException? _failure;

        private Timer? _startupTimer;
        private Timer? _durationTimer;
        private Timer? _healthTimer;

        public WindowRecorder(
            IntPtr d3dDevice,
            IntPtr d3dContext,
            IntPtr winrtDevice,
            IntPtr hwnd,
            string outputPath,
            int outWidth,
            int outHeight,
            int fps,
            double requestedDuration,
            Native.SizeInt32 initialSize)
        {
            _d3dDevice = d3dDevice;
            _d3dContext = d3dContext;
            _winrtDevice = winrtDevice;
            _hwnd = hwnd;
            _outputPath = outputPath;
            _outWidth = outWidth;
            _outHeight = outHeight;
            _fps = fps;
            _requestedDuration = requestedDuration;
            _targetEndTicks = (long)Math.Round(requestedDuration * TicksPerSecond);
            _frameDurationTicks = Math.Max(1L, Math.Min(_targetEndTicks, (long)Math.Round(TicksPerSecond / (double)fps)));
            // Allow ~15% vsync jitter so 60Hz compositor frames are not dropped at fps=60.
            _minIntervalTicks = Math.Max(1L, (long)Math.Floor(_frameDurationTicks * 0.85));
            _nv12Bytes = outWidth * outHeight * 3 / 2;
            _workingNv12 = new byte[_nv12Bytes];
            _poolSize = initialSize;

            InitializeSinkWriter();
        }

        public void AttachFramePool(IntPtr framePool)
        {
            lock (_lock)
            {
                _framePool = framePool;
            }
        }

        public void StartWatchers(double startupTimeoutSeconds)
        {
            lock (_lock)
            {
                if (_ended) return;
                int startupMs = Math.Max(1000, (int)Math.Ceiling(startupTimeoutSeconds * 1000.0));
                _startupTimer = new Timer(_ =>
                {
                    lock (_lock)
                    {
                        if (_ended || _startTicks.HasValue) return;
                        EndLocked(new HelperException(
                            "CAPTURE_FAILED",
                            $"No complete frames were received from the window within {startupTimeoutSeconds:F1}s (the window may be minimized, cloaked, protected, or have no rendered surface)."));
                    }
                }, null, startupMs, Timeout.Infinite);

                _healthTimer = new Timer(_ => CheckWindowHealth(), null, 100, 100);
            }
        }

        private HelperException? CheckWindowCapturable()
        {
            if (!Native.IsWindow(_hwnd) || !Native.IsWindowVisible(_hwnd))
            {
                return new HelperException(
                    "CAPTURE_FAILED",
                    "Target window was closed or hidden during recording. Cancelled incomplete recording.");
            }
            if (Native.IsIconic(_hwnd))
            {
                return new HelperException(
                    "CAPTURE_FAILED",
                    "Window was minimized during recording and has no active DWM surface. Cancelled incomplete recording.");
            }
            if (IsWindowCloaked(_hwnd))
            {
                return new HelperException(
                    "CAPTURE_FAILED",
                    "Window became cloaked (for example moved to another virtual desktop or suspended) during recording. Cancelled incomplete recording.");
            }
            return null;
        }

        private void CheckWindowHealth()
        {
            lock (_lock)
            {
                if (_ended) return;
                HelperException? problem = CheckWindowCapturable();
                if (problem is not null)
                {
                    EndLocked(problem);
                }
            }
        }

        public void OnItemClosed()
        {
            lock (_lock)
            {
                if (_ended) return;
                EndLocked(new HelperException(
                    "CAPTURE_FAILED",
                    "Target window was closed during recording. Cancelled incomplete recording."));
            }
        }

        public void Abort(HelperException error)
        {
            lock (_lock)
            {
                EndLocked(error);
            }
        }

        public void OnFrameArrived()
        {
            // Bound each lock-held batch so a sustained frame burst cannot starve
            // health/duration timers waiting on _lock.
            const int MaxFramesPerBatch = 4;

            while (true)
            {
                bool morePending = false;
                lock (_lock)
                {
                    if (_ended || _framePool == IntPtr.Zero) return;

                    int processed = 0;
                    while (!_ended && processed < MaxFramesPerBatch)
                    {
                        var tryGetNextFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr*, int>)ComVtable(_framePool, 7);
                        IntPtr frame = IntPtr.Zero;
                        int hr = tryGetNextFn(_framePool, &frame);
                        if (hr < 0)
                        {
                            EndLocked(new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFramePool.TryGetNextFrame failed (0x{hr:X8})."));
                            return;
                        }
                        if (frame == IntPtr.Zero)
                        {
                            // S_OK with null frame means the frame pool queue is empty.
                            return;
                        }

                        Native.SizeInt32? recreateSize = null;
                        try
                        {
                            ProcessFrameLocked(frame, out recreateSize);
                        }
                        catch (HelperException ex)
                        {
                            EndLocked(ex);
                        }
                        catch (Exception ex)
                        {
                            EndLocked(new HelperException("CAPTURE_FAILED", $"Unexpected error processing captured frame: {ex.Message}"));
                        }
                        finally
                        {
                            // Always release the current frame BEFORE recreating the frame pool.
                            CloseComIfClosable(frame);
                            ReleaseCom(ref frame);
                        }

                        if (!_ended && recreateSize.HasValue)
                        {
                            RecreatePoolLocked(recreateSize.Value);
                        }

                        processed++;
                    }

                    morePending = !_ended && processed == MaxFramesPerBatch;
                }

                if (!morePending) return;
                Thread.Yield();
            }
        }

        private void ProcessFrameLocked(IntPtr frame, out Native.SizeInt32? recreateSize)
        {
            recreateSize = null;

            // IDirect3D11CaptureFrame: 6=get_Surface, 7=get_SystemRelativeTime, 8=get_ContentSize
            var getTimeFn = (delegate* unmanaged[Stdcall]<IntPtr, long*, int>)ComVtable(frame, 7);
            long rawTicks = 0;
            int hr = getTimeFn(frame, &rawTicks);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFrame.get_SystemRelativeTime failed (0x{hr:X8}).");
            }

            var getContentSizeFn = (delegate* unmanaged[Stdcall]<IntPtr, Native.SizeInt32*, int>)ComVtable(frame, 8);
            Native.SizeInt32 contentSize = default;
            hr = getContentSizeFn(frame, &contentSize);
            if (hr < 0)
            {
                throw new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFrame.get_ContentSize failed (0x{hr:X8}).");
            }
            if (contentSize.Width <= 0 || contentSize.Height <= 0)
            {
                throw new HelperException(
                    "CAPTURE_FAILED",
                    $"Captured frame reported non-positive content dimensions ({contentSize.Width}x{contentSize.Height}).");
            }

            if (contentSize.Width != _poolSize.Width || contentSize.Height != _poolSize.Height)
            {
                recreateSize = contentSize;
            }

            if (!_startTicks.HasValue)
            {
                int beginHr = ((delegate* unmanaged[Stdcall]<IntPtr, int>)ComVtable(_sinkWriter, 5))(_sinkWriter);
                if (beginHr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSinkWriter.BeginWriting failed (0x{beginHr:X8}).");
                }
                _writingStarted = true;
                _startTicks = rawTicks;

                _startupTimer?.Dispose();
                _startupTimer = null;

                int durationMs = Math.Max(50, (int)Math.Ceiling(_requestedDuration * 1000.0));
                _durationTimer = new Timer(_ =>
                {
                    lock (_lock)
                    {
                        EndLocked(null);
                    }
                }, null, durationMs, Timeout.Infinite);
            }

            long relTicks = rawTicks - _startTicks.Value;
            if (relTicks < 0) relTicks = 0;

            if (relTicks >= _targetEndTicks)
            {
                EndLocked(null);
                return;
            }

            if (_lastWrittenTicks >= 0 && (relTicks <= _lastWrittenTicks || (relTicks - _lastWrittenTicks) < _minIntervalTicks))
            {
                return;
            }

            var getSurfaceFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr*, int>)ComVtable(frame, 6);
            IntPtr surface = IntPtr.Zero;
            hr = getSurfaceFn(frame, &surface);
            if (hr < 0 || surface == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"Direct3D11CaptureFrame.get_Surface failed (0x{hr:X8}).");
            }

            try
            {
                ConvertSurfaceToNv12Locked(surface, contentSize, _workingNv12);
                WriteNv12SampleLocked(_workingNv12, relTicks, _frameDurationTicks);

                _lastWrittenTicks = relTicks;
                _framesWritten += 1;
                _lastNv12 ??= new byte[_nv12Bytes];
                Buffer.BlockCopy(_workingNv12, 0, _lastNv12, 0, _nv12Bytes);
            }
            finally
            {
                ReleaseCom(ref surface);
            }
        }

        private void RecreatePoolLocked(Native.SizeInt32 newSize)
        {
            if (_framePool == IntPtr.Zero) return;
            var recreateFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, int, int, Native.SizeInt32, int>)ComVtable(_framePool, 6);
            int hr = recreateFn(_framePool, _winrtDevice, Native.DXGI_FORMAT_B8G8R8A8_UNORM, 2, newSize);
            if (hr < 0)
            {
                EndLocked(new HelperException(
                    "CAPTURE_FAILED",
                    $"Direct3D11CaptureFramePool.Recreate failed after window resize to {newSize.Width}x{newSize.Height} (0x{hr:X8})."));
                return;
            }
            _poolSize = newSize;
        }

        private void ConvertSurfaceToNv12Locked(IntPtr surface, Native.SizeInt32 contentSize, byte[] dstNv12)
        {
            Guid iidAccess = Guids.IDirect3DDxgiInterfaceAccess;
            int hr = QueryInterface(surface, ref iidAccess, out IntPtr access);
            if (hr < 0 || access == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"QueryInterface(IDirect3DDxgiInterfaceAccess) failed (0x{hr:X8}).");
            }

            IntPtr srcTex = IntPtr.Zero;
            try
            {
                Guid iidTex2D = Guids.ID3D11Texture2D;
                var getInterfaceFn = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, IntPtr*, int>)ComVtable(access, 3);
                hr = getInterfaceFn(access, &iidTex2D, &srcTex);
                if (hr < 0 || srcTex == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IDirect3DDxgiInterfaceAccess.GetInterface(ID3D11Texture2D) failed (0x{hr:X8}).");
                }

                Native.D3D11_TEXTURE2D_DESC desc = default;
                var getDescFn = (delegate* unmanaged[Stdcall]<IntPtr, Native.D3D11_TEXTURE2D_DESC*, void>)ComVtable(srcTex, 10);
                getDescFn(srcTex, &desc);

                int copyW = Math.Min((int)desc.Width, contentSize.Width);
                int copyH = Math.Min((int)desc.Height, contentSize.Height);
                if (copyW <= 0 || copyH <= 0)
                {
                    throw new HelperException(
                        "CAPTURE_FAILED",
                        $"Captured texture copy region is non-positive ({copyW}x{copyH}).");
                }

                EnsureStagingTextureLocked(copyW, copyH);

                // ID3D11DeviceContext::CopySubresourceRegion is vtable slot 46
                var copySubFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, uint, uint, uint, uint, IntPtr, uint, Native.D3D11_BOX*, void>)ComVtable(_d3dContext, 46);
                Native.D3D11_BOX box = new()
                {
                    left = 0,
                    top = 0,
                    front = 0,
                    right = (uint)copyW,
                    bottom = (uint)copyH,
                    back = 1,
                };
                copySubFn(_d3dContext, _stagingTexture, 0, 0, 0, 0, srcTex, 0, &box);

                // ID3D11DeviceContext::Map (14) & Unmap (15)
                var mapFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, uint, uint, uint, Native.D3D11_MAPPED_SUBRESOURCE*, int>)ComVtable(_d3dContext, 14);
                Native.D3D11_MAPPED_SUBRESOURCE mapped = default;
                hr = mapFn(_d3dContext, _stagingTexture, 0, Native.D3D11_MAP_READ, 0, &mapped);
                if (hr < 0 || mapped.pData == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"ID3D11DeviceContext.Map(staging) failed (0x{hr:X8}).");
                }

                try
                {
                    ConvertBgraToNv12((byte*)mapped.pData, (int)mapped.RowPitch, copyW, copyH, dstNv12, _outWidth, _outHeight);
                }
                finally
                {
                    var unmapFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, uint, void>)ComVtable(_d3dContext, 15);
                    unmapFn(_d3dContext, _stagingTexture, 0);
                }
            }
            finally
            {
                ReleaseCom(ref srcTex);
                ReleaseCom(ref access);
            }
        }

        private void EnsureStagingTextureLocked(int width, int height)
        {
            if (_stagingTexture != IntPtr.Zero && _stagingWidth == width && _stagingHeight == height)
            {
                return;
            }

            ReleaseCom(ref _stagingTexture);

            Native.D3D11_TEXTURE2D_DESC desc = new()
            {
                Width = (uint)width,
                Height = (uint)height,
                MipLevels = 1,
                ArraySize = 1,
                Format = (uint)Native.DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleCount = 1,
                SampleQuality = 0,
                Usage = Native.D3D11_USAGE_STAGING,
                BindFlags = 0,
                CPUAccessFlags = Native.D3D11_CPU_ACCESS_READ,
                MiscFlags = 0,
            };

            // ID3D11Device::CreateTexture2D is vtable slot 5
            var createTexFn = (delegate* unmanaged[Stdcall]<IntPtr, Native.D3D11_TEXTURE2D_DESC*, IntPtr, IntPtr*, int>)ComVtable(_d3dDevice, 5);
            IntPtr tex = IntPtr.Zero;
            int hr = createTexFn(_d3dDevice, &desc, IntPtr.Zero, &tex);
            if (hr < 0 || tex == IntPtr.Zero)
            {
                throw new HelperException("CAPTURE_FAILED", $"ID3D11Device.CreateTexture2D(staging) failed (0x{hr:X8}).");
            }
            _stagingTexture = tex;
            _stagingWidth = width;
            _stagingHeight = height;
        }

        private static void ConvertBgraToNv12(
            byte* src,
            int srcStride,
            int srcW,
            int srcH,
            byte[] dst,
            int dstW,
            int dstH)
        {
            int yPlaneBytes = dstW * dstH;

            fixed (byte* dstBase = dst)
            {
                byte* yPlane = dstBase;
                byte* uvPlane = dstBase + yPlaneBytes;

                if (srcW == dstW && srcH == dstH)
                {
                    // Fast 1:1 path: 2x2 pixel blocks -> 4 Y + 1 UV pair (BT.709 limited range).
                    for (int y = 0; y < dstH; y += 2)
                    {
                        byte* sRow0 = src + y * srcStride;
                        byte* sRow1 = src + (y + 1) * srcStride;
                        byte* yRow0 = yPlane + y * dstW;
                        byte* yRow1 = yPlane + (y + 1) * dstW;
                        byte* uvRow = uvPlane + (y >> 1) * dstW;

                        for (int x = 0; x < dstW; x += 2)
                        {
                            int sx = x << 2;

                            int b00 = sRow0[sx];
                            int g00 = sRow0[sx + 1];
                            int r00 = sRow0[sx + 2];

                            int b01 = sRow0[sx + 4];
                            int g01 = sRow0[sx + 5];
                            int r01 = sRow0[sx + 6];

                            int b10 = sRow1[sx];
                            int g10 = sRow1[sx + 1];
                            int r10 = sRow1[sx + 2];

                            int b11 = sRow1[sx + 4];
                            int g11 = sRow1[sx + 5];
                            int r11 = sRow1[sx + 6];

                            yRow0[x] = (byte)(((47 * r00 + 157 * g00 + 16 * b00 + 128) >> 8) + 16);
                            yRow0[x + 1] = (byte)(((47 * r01 + 157 * g01 + 16 * b01 + 128) >> 8) + 16);
                            yRow1[x] = (byte)(((47 * r10 + 157 * g10 + 16 * b10 + 128) >> 8) + 16);
                            yRow1[x + 1] = (byte)(((47 * r11 + 157 * g11 + 16 * b11 + 128) >> 8) + 16);

                            int rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
                            int gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
                            int bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;

                            int u = ((-26 * rAvg - 86 * gAvg + 112 * bAvg + 128) >> 8) + 128;
                            int v = ((112 * rAvg - 102 * gAvg - 10 * bAvg + 128) >> 8) + 128;

                            uvRow[x] = (byte)Clamp(u, 16, 240);
                            uvRow[x + 1] = (byte)Clamp(v, 16, 240);
                        }
                    }
                    return;
                }

                // General scaled path (handles scale=2, 4K clamping, odd dimensions, and mid-capture resizes).
                // Uses 16.16 fixed-point bilinear sampling.
                long stepX = ((long)srcW << 16) / dstW;
                long stepY = ((long)srcH << 16) / dstH;
                int maxSx = srcW - 1;
                int maxSy = srcH - 1;

                for (int y = 0; y < dstH; y += 2)
                {
                    long fy0 = (y * stepY) + (stepY >> 1) - 32768;
                    long fy1 = ((y + 1) * stepY) + (stepY >> 1) - 32768;
                    if (fy0 < 0) fy0 = 0;
                    if (fy1 < 0) fy1 = 0;

                    int sy0a = Math.Min(maxSy, (int)(fy0 >> 16));
                    int sy0b = Math.Min(maxSy, sy0a + 1);
                    int wy0 = sy0a == sy0b ? 0 : (int)((fy0 & 0xFFFF) >> 8);

                    int sy1a = Math.Min(maxSy, (int)(fy1 >> 16));
                    int sy1b = Math.Min(maxSy, sy1a + 1);
                    int wy1 = sy1a == sy1b ? 0 : (int)((fy1 & 0xFFFF) >> 8);

                    byte* row0a = src + sy0a * srcStride;
                    byte* row0b = src + sy0b * srcStride;
                    byte* row1a = src + sy1a * srcStride;
                    byte* row1b = src + sy1b * srcStride;

                    byte* yRow0 = yPlane + y * dstW;
                    byte* yRow1 = yPlane + (y + 1) * dstW;
                    byte* uvRow = uvPlane + (y >> 1) * dstW;

                    for (int x = 0; x < dstW; x += 2)
                    {
                        SampleBilinear(row0a, row0b, wy0, x, stepX, maxSx, out int r00, out int g00, out int b00);
                        SampleBilinear(row0a, row0b, wy0, x + 1, stepX, maxSx, out int r01, out int g01, out int b01);
                        SampleBilinear(row1a, row1b, wy1, x, stepX, maxSx, out int r10, out int g10, out int b10);
                        SampleBilinear(row1a, row1b, wy1, x + 1, stepX, maxSx, out int r11, out int g11, out int b11);

                        yRow0[x] = (byte)(((47 * r00 + 157 * g00 + 16 * b00 + 128) >> 8) + 16);
                        yRow0[x + 1] = (byte)(((47 * r01 + 157 * g01 + 16 * b01 + 128) >> 8) + 16);
                        yRow1[x] = (byte)(((47 * r10 + 157 * g10 + 16 * b10 + 128) >> 8) + 16);
                        yRow1[x + 1] = (byte)(((47 * r11 + 157 * g11 + 16 * b11 + 128) >> 8) + 16);

                        int rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
                        int gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
                        int bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;

                        int u = ((-26 * rAvg - 86 * gAvg + 112 * bAvg + 128) >> 8) + 128;
                        int v = ((112 * rAvg - 102 * gAvg - 10 * bAvg + 128) >> 8) + 128;

                        uvRow[x] = (byte)Clamp(u, 16, 240);
                        uvRow[x + 1] = (byte)Clamp(v, 16, 240);
                    }
                }
            }
        }

        private static void SampleBilinear(
            byte* rowA,
            byte* rowB,
            int wy,
            int dstX,
            long stepX,
            int maxSx,
            out int r,
            out int g,
            out int b)
        {
            long fx = (dstX * stepX) + (stepX >> 1) - 32768;
            if (fx < 0) fx = 0;
            int sxA = Math.Min(maxSx, (int)(fx >> 16));
            int sxB = Math.Min(maxSx, sxA + 1);
            int wx = sxA == sxB ? 0 : (int)((fx & 0xFFFF) >> 8);
            int iwx = 256 - wx;
            int iwy = 256 - wy;

            int oA = sxA << 2;
            int oB = sxB << 2;

            int bTop = (rowA[oA] * iwx + rowA[oB] * wx) >> 8;
            int gTop = (rowA[oA + 1] * iwx + rowA[oB + 1] * wx) >> 8;
            int rTop = (rowA[oA + 2] * iwx + rowA[oB + 2] * wx) >> 8;

            int bBot = (rowB[oA] * iwx + rowB[oB] * wx) >> 8;
            int gBot = (rowB[oA + 1] * iwx + rowB[oB + 1] * wx) >> 8;
            int rBot = (rowB[oA + 2] * iwx + rowB[oB + 2] * wx) >> 8;

            b = (bTop * iwy + bBot * wy) >> 8;
            g = (gTop * iwy + gBot * wy) >> 8;
            r = (rTop * iwy + rBot * wy) >> 8;
        }

        private static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        private void InitializeSinkWriter()
        {
            // Try hardware-accelerated H.264 first (High profile), then fall back
            // to software MFT (Main profile) for headless/virtual GPUs.
            if (TryCreateSinkWriter(enableHardware: true, h264Profile: 100, out string hwErr))
            {
                return;
            }
            TryDeleteFile(_outputPath);
            if (TryCreateSinkWriter(enableHardware: false, h264Profile: 77, out string swErr))
            {
                return;
            }
            TryDeleteFile(_outputPath);
            throw new HelperException("CAPTURE_FAILED", $"Failed to initialize Media Foundation H.264 MP4 writer (hw: {hwErr}; sw: {swErr}).");
        }

        private bool TryCreateSinkWriter(bool enableHardware, uint h264Profile, out string error)
        {
            error = "";
            IntPtr attrs = IntPtr.Zero;
            IntPtr writer = IntPtr.Zero;
            IntPtr outType = IntPtr.Zero;
            IntPtr inType = IntPtr.Zero;

            try
            {
                int hr = Native.MFCreateAttributes(out attrs, 3);
                if (hr < 0) { error = $"MFCreateAttributes 0x{hr:X8}"; return false; }

                SetAttrUint32(attrs, Guids.MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, enableHardware ? 1u : 0u);
                SetAttrUint32(attrs, Guids.MF_SINK_WRITER_DISABLE_THROTTLING, 1u);
                SetAttrGuid(attrs, Guids.MF_TRANSCODE_CONTAINERTYPE, Guids.MFTranscodeContainerType_MPEG4);

                hr = Native.MFCreateSinkWriterFromURL(_outputPath, IntPtr.Zero, attrs, out writer);
                if (hr < 0 || writer == IntPtr.Zero) { error = $"MFCreateSinkWriterFromURL 0x{hr:X8}"; return false; }

                hr = Native.MFCreateMediaType(out outType);
                if (hr < 0) { error = $"MFCreateMediaType(out) 0x{hr:X8}"; return false; }

                uint targetBitrate = (uint)Math.Max(1_500_000, Math.Min(20_000_000, (long)Math.Round(_outWidth * (double)_outHeight * _fps * 0.12)));
                ulong frameSize = ((ulong)(uint)_outWidth << 32) | (uint)_outHeight;
                ulong frameRate = ((ulong)(uint)_fps << 32) | 1UL;
                ulong par = (1UL << 32) | 1UL;

                SetAttrGuid(outType, Guids.MF_MT_MAJOR_TYPE, Guids.MFMediaType_Video);
                SetAttrGuid(outType, Guids.MF_MT_SUBTYPE, Guids.MFVideoFormat_H264);
                SetAttrUint32(outType, Guids.MF_MT_AVG_BITRATE, targetBitrate);
                SetAttrUint32(outType, Guids.MF_MT_INTERLACE_MODE, 2u); // Progressive
                SetAttrUint64(outType, Guids.MF_MT_FRAME_SIZE, frameSize);
                SetAttrUint64(outType, Guids.MF_MT_FRAME_RATE, frameRate);
                SetAttrUint64(outType, Guids.MF_MT_PIXEL_ASPECT_RATIO, par);
                SetAttrUint32(outType, Guids.MF_MT_MPEG2_PROFILE, h264Profile);
                SetAttrUint32(outType, Guids.MF_MT_YUV_MATRIX, 1u); // MFVideoTransferMatrix_BT709
                SetAttrUint32(outType, Guids.MF_MT_VIDEO_NOMINAL_RANGE, 2u); // MFNominalRange_16_235
                SetAttrUint32(outType, Guids.MF_MT_VIDEO_PRIMARIES, 2u); // MFVideoPrimaries_BT709
                SetAttrUint32(outType, Guids.MF_MT_TRANSFER_FUNCTION, 5u); // MFVideoTransFunc_709

                uint streamIndex = 0;
                var addStreamFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, uint*, int>)ComVtable(writer, 3);
                hr = addStreamFn(writer, outType, &streamIndex);
                if (hr < 0) { error = $"AddStream 0x{hr:X8}"; return false; }

                hr = Native.MFCreateMediaType(out inType);
                if (hr < 0) { error = $"MFCreateMediaType(in) 0x{hr:X8}"; return false; }

                SetAttrGuid(inType, Guids.MF_MT_MAJOR_TYPE, Guids.MFMediaType_Video);
                SetAttrGuid(inType, Guids.MF_MT_SUBTYPE, Guids.MFVideoFormat_NV12);
                SetAttrUint32(inType, Guids.MF_MT_INTERLACE_MODE, 2u);
                SetAttrUint64(inType, Guids.MF_MT_FRAME_SIZE, frameSize);
                SetAttrUint64(inType, Guids.MF_MT_FRAME_RATE, frameRate);
                SetAttrUint64(inType, Guids.MF_MT_PIXEL_ASPECT_RATIO, par);
                SetAttrUint32(inType, Guids.MF_MT_DEFAULT_STRIDE, (uint)_outWidth);
                SetAttrUint32(inType, Guids.MF_MT_YUV_MATRIX, 1u); // MFVideoTransferMatrix_BT709
                SetAttrUint32(inType, Guids.MF_MT_VIDEO_NOMINAL_RANGE, 2u); // MFNominalRange_16_235
                SetAttrUint32(inType, Guids.MF_MT_VIDEO_PRIMARIES, 2u); // MFVideoPrimaries_BT709
                SetAttrUint32(inType, Guids.MF_MT_TRANSFER_FUNCTION, 5u); // MFVideoTransFunc_709

                var setInputFn = (delegate* unmanaged[Stdcall]<IntPtr, uint, IntPtr, IntPtr, int>)ComVtable(writer, 4);
                hr = setInputFn(writer, streamIndex, inType, IntPtr.Zero);
                if (hr < 0) { error = $"SetInputMediaType 0x{hr:X8}"; return false; }

                _sinkWriter = writer;
                _streamIndex = streamIndex;
                writer = IntPtr.Zero; // ownership transferred
                return true;
            }
            finally
            {
                ReleaseCom(ref inType);
                ReleaseCom(ref outType);
                ReleaseCom(ref writer);
                ReleaseCom(ref attrs);
            }
        }

        private void WriteNv12SampleLocked(byte[] nv12Data, long sampleTimeTicks, long sampleDurationTicks)
        {
            IntPtr buffer = IntPtr.Zero;
            IntPtr sample = IntPtr.Zero;

            try
            {
                int hr = Native.MFCreateMemoryBuffer((uint)nv12Data.Length, out buffer);
                if (hr < 0 || buffer == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"MFCreateMemoryBuffer failed (0x{hr:X8}).");
                }

                // IMFMediaBuffer: 3=Lock, 4=Unlock, 6=SetCurrentLength
                var lockFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr*, uint*, uint*, int>)ComVtable(buffer, 3);
                IntPtr dstPtr = IntPtr.Zero;
                uint maxLen = 0;
                uint curLen = 0;
                hr = lockFn(buffer, &dstPtr, &maxLen, &curLen);
                if (hr < 0 || dstPtr == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFMediaBuffer.Lock failed (0x{hr:X8}).");
                }

                try
                {
                    Marshal.Copy(nv12Data, 0, dstPtr, nv12Data.Length);
                }
                finally
                {
                    var unlockFn = (delegate* unmanaged[Stdcall]<IntPtr, int>)ComVtable(buffer, 4);
                    _ = unlockFn(buffer);
                }

                var setLenFn = (delegate* unmanaged[Stdcall]<IntPtr, uint, int>)ComVtable(buffer, 6);
                hr = setLenFn(buffer, (uint)nv12Data.Length);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFMediaBuffer.SetCurrentLength failed (0x{hr:X8}).");
                }

                hr = Native.MFCreateSample(out sample);
                if (hr < 0 || sample == IntPtr.Zero)
                {
                    throw new HelperException("CAPTURE_FAILED", $"MFCreateSample failed (0x{hr:X8}).");
                }

                // IMFSample: 36=SetSampleTime, 38=SetSampleDuration, 42=AddBuffer
                var addBufFn = (delegate* unmanaged[Stdcall]<IntPtr, IntPtr, int>)ComVtable(sample, 42);
                hr = addBufFn(sample, buffer);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSample.AddBuffer failed (0x{hr:X8}).");
                }

                var setTimeFn = (delegate* unmanaged[Stdcall]<IntPtr, long, int>)ComVtable(sample, 36);
                hr = setTimeFn(sample, sampleTimeTicks);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSample.SetSampleTime failed (0x{hr:X8}).");
                }

                var setDurFn = (delegate* unmanaged[Stdcall]<IntPtr, long, int>)ComVtable(sample, 38);
                hr = setDurFn(sample, sampleDurationTicks);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSample.SetSampleDuration failed (0x{hr:X8}).");
                }

                // IMFSinkWriter::WriteSample is vtable slot 6
                var writeSampleFn = (delegate* unmanaged[Stdcall]<IntPtr, uint, IntPtr, int>)ComVtable(_sinkWriter, 6);
                hr = writeSampleFn(_sinkWriter, _streamIndex, sample);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSinkWriter.WriteSample failed (0x{hr:X8}).");
                }
            }
            finally
            {
                ReleaseCom(ref sample);
                ReleaseCom(ref buffer);
            }
        }

        private void EndLocked(HelperException? error)
        {
            if (_ended) return;
            _ended = true;
            _failure = error;

            _startupTimer?.Dispose();
            _startupTimer = null;
            _durationTimer?.Dispose();
            _durationTimer = null;
            _healthTimer?.Dispose();
            _healthTimer = null;

            _doneEvent.Set();
        }

        public void WaitUntilDone()
        {
            _doneEvent.Wait();
        }

        public (int framesWritten, double actualDuration) FinalizeRecording()
        {
            lock (_lock)
            {
                if (_failure is not null)
                {
                    ReleaseCom(ref _sinkWriter);
                    throw _failure;
                }

                // Re-check window health right before finalizing so a late minimize,
                // cloak, hide, or close fails cleanly instead of reporting success.
                HelperException? lateProblem = CheckWindowCapturable();
                if (lateProblem is not null)
                {
                    ReleaseCom(ref _sinkWriter);
                    throw lateProblem;
                }

                if (!_writingStarted || _framesWritten <= 0 || _lastWrittenTicks < 0)
                {
                    ReleaseCom(ref _sinkWriter);
                    throw new HelperException("CAPTURE_FAILED", "No complete video frames were written.");
                }

                // WGC is event-driven and may emit only one frame for a static window.
                // Duplicate the last frame near target end so the MP4 has full playable duration.
                long tailTicks = _targetEndTicks - _frameDurationTicks;
                if (_lastNv12 is not null && tailTicks > _lastWrittenTicks)
                {
                    WriteNv12SampleLocked(_lastNv12, tailTicks, _frameDurationTicks);
                    _lastWrittenTicks = tailTicks;
                    _framesWritten += 1;
                }

                // IMFSinkWriter::Finalize is vtable slot 11
                var finalizeFn = (delegate* unmanaged[Stdcall]<IntPtr, int>)ComVtable(_sinkWriter, 11);
                int hr = finalizeFn(_sinkWriter);
                ReleaseCom(ref _sinkWriter);
                if (hr < 0)
                {
                    throw new HelperException("CAPTURE_FAILED", $"IMFSinkWriter.Finalize failed (0x{hr:X8}).");
                }

                long finalTicks = Math.Max(_targetEndTicks, _lastWrittenTicks + _frameDurationTicks);
                double actualDuration = Math.Max(_frameDurationTicks, finalTicks) / (double)TicksPerSecond;
                return (_framesWritten, actualDuration);
            }
        }

        public void Dispose()
        {
            lock (_lock)
            {
                _startupTimer?.Dispose();
                _startupTimer = null;
                _durationTimer?.Dispose();
                _durationTimer = null;
                _healthTimer?.Dispose();
                _healthTimer = null;

                ReleaseCom(ref _sinkWriter);
                ReleaseCom(ref _stagingTexture);
                _framePool = IntPtr.Zero;
            }
            _doneEvent.Dispose();
        }
    }

    // -------------------------------------------------------------------------
    // Agile COM event handler for WinRT TypedEventHandler<TSender, object>
    // -------------------------------------------------------------------------

    private sealed class ComEventHandler
    {
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int QueryInterfaceDelegate(IntPtr thisPtr, Guid* riid, IntPtr* ppv);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate uint AddRefDelegate(IntPtr thisPtr);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate uint ReleaseDelegate(IntPtr thisPtr);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int InvokeDelegate(IntPtr thisPtr, IntPtr sender, IntPtr args);

        private readonly Guid _handlerIid;
        private readonly Action _callback;
        private readonly Action<Exception> _onError;
        private readonly QueryInterfaceDelegate _qiDel;
        private readonly AddRefDelegate _addRefDel;
        private readonly ReleaseDelegate _releaseDel;
        private readonly InvokeDelegate _invokeDel;

        private IntPtr _vtablePtr;
        private IntPtr _objPtr;
        private GCHandle _selfHandle;
        private int _refCount;

        public IntPtr NativePtr => _objPtr;

        public ComEventHandler(Guid handlerIid, Action callback, Action<Exception> onError)
        {
            _handlerIid = handlerIid;
            _callback = callback;
            _onError = onError;
            _qiDel = OnQueryInterface;
            _addRefDel = OnAddRef;
            _releaseDel = OnRelease;
            _invokeDel = OnInvoke;

            _selfHandle = GCHandle.Alloc(this);
            _refCount = 1; // owned by creator until ReleaseOwnerRef()

            _vtablePtr = Marshal.AllocHGlobal(IntPtr.Size * 4);
            Marshal.WriteIntPtr(_vtablePtr, 0 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_qiDel));
            Marshal.WriteIntPtr(_vtablePtr, 1 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_addRefDel));
            Marshal.WriteIntPtr(_vtablePtr, 2 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_releaseDel));
            Marshal.WriteIntPtr(_vtablePtr, 3 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_invokeDel));

            _objPtr = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(_objPtr, _vtablePtr);
        }

        public void ReleaseOwnerRef()
        {
            if (_objPtr != IntPtr.Zero)
            {
                OnRelease(_objPtr);
            }
        }

        private int OnQueryInterface(IntPtr thisPtr, Guid* riid, IntPtr* ppv)
        {
            if (riid == null || ppv == null) return unchecked((int)0x80004003); // E_POINTER
            Guid requested = *riid;
            if (requested == Guids.IUnknown || requested == Guids.IAgileObject || requested == _handlerIid)
            {
                *ppv = thisPtr;
                Interlocked.Increment(ref _refCount);
                return 0; // S_OK
            }
            *ppv = IntPtr.Zero;
            return unchecked((int)0x80004002); // E_NOINTERFACE
        }

        private uint OnAddRef(IntPtr thisPtr)
        {
            return (uint)Interlocked.Increment(ref _refCount);
        }

        private uint OnRelease(IntPtr thisPtr)
        {
            int remaining = Interlocked.Decrement(ref _refCount);
            if (remaining == 0)
            {
                IntPtr obj = Interlocked.Exchange(ref _objPtr, IntPtr.Zero);
                IntPtr vtbl = Interlocked.Exchange(ref _vtablePtr, IntPtr.Zero);
                if (obj != IntPtr.Zero) Marshal.FreeHGlobal(obj);
                if (vtbl != IntPtr.Zero) Marshal.FreeHGlobal(vtbl);
                if (_selfHandle.IsAllocated) _selfHandle.Free();
            }
            return remaining > 0 ? (uint)remaining : 0u;
        }

        private int OnInvoke(IntPtr thisPtr, IntPtr sender, IntPtr args)
        {
            try
            {
                _callback();
            }
            catch (Exception ex)
            {
                // Exceptions must never cross the COM boundary, but never swallow them silently.
                try
                {
                    _onError(ex);
                }
                catch
                {
                    // Last-resort guard against crossing the COM boundary.
                }
            }
            return 0;
        }
    }

    // -------------------------------------------------------------------------
    // COM / Media Foundation helpers
    // -------------------------------------------------------------------------

    private static IntPtr ComVtable(IntPtr comPtr, int slot)
    {
        IntPtr vtable = *(IntPtr*)comPtr;
        return *((IntPtr*)vtable + slot);
    }

    private static int QueryInterface(IntPtr comPtr, ref Guid iid, out IntPtr result)
    {
        var qiFn = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, IntPtr*, int>)ComVtable(comPtr, 0);
        Guid localIid = iid;
        IntPtr res = IntPtr.Zero;
        int hr = qiFn(comPtr, &localIid, &res);
        result = res;
        return hr;
    }

    private static void ReleaseCom(ref IntPtr ptr)
    {
        if (ptr != IntPtr.Zero)
        {
            var relFn = (delegate* unmanaged[Stdcall]<IntPtr, uint>)ComVtable(ptr, 2);
            _ = relFn(ptr);
            ptr = IntPtr.Zero;
        }
    }

    private static void CloseComIfClosable(IntPtr ptr)
    {
        if (ptr == IntPtr.Zero) return;
        Guid iidClosable = Guids.IClosable;
        if (QueryInterface(ptr, ref iidClosable, out IntPtr closable) >= 0 && closable != IntPtr.Zero)
        {
            try
            {
                var closeFn = (delegate* unmanaged[Stdcall]<IntPtr, int>)ComVtable(closable, 6);
                _ = closeFn(closable);
            }
            finally
            {
                ReleaseCom(ref closable);
            }
        }
    }

    private static void SetAttrUint32(IntPtr attrs, Guid key, uint value)
    {
        // IMFAttributes::SetUINT32 is vtable slot 21
        var fn = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, uint, int>)ComVtable(attrs, 21);
        Guid k = key;
        int hr = fn(attrs, &k, value);
        if (hr < 0) throw new HelperException("CAPTURE_FAILED", $"IMFAttributes.SetUINT32 failed (0x{hr:X8}).");
    }

    private static void SetAttrUint64(IntPtr attrs, Guid key, ulong value)
    {
        // IMFAttributes::SetUINT64 is vtable slot 22
        var fn = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, ulong, int>)ComVtable(attrs, 22);
        Guid k = key;
        int hr = fn(attrs, &k, value);
        if (hr < 0) throw new HelperException("CAPTURE_FAILED", $"IMFAttributes.SetUINT64 failed (0x{hr:X8}).");
    }

    private static void SetAttrGuid(IntPtr attrs, Guid key, Guid value)
    {
        // IMFAttributes::SetGUID is vtable slot 24
        var fn = (delegate* unmanaged[Stdcall]<IntPtr, Guid*, Guid*, int>)ComVtable(attrs, 24);
        Guid k = key;
        Guid v = value;
        int hr = fn(attrs, &k, &v);
        if (hr < 0) throw new HelperException("CAPTURE_FAILED", $"IMFAttributes.SetGUID failed (0x{hr:X8}).");
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Best-effort cleanup of partial capture output.
        }
    }

    // -------------------------------------------------------------------------
    // GUIDs & Win32 / WinRT / D3D11 / Media Foundation P/Invoke declarations
    // -------------------------------------------------------------------------

    private static class Guids
    {
        public static readonly Guid IUnknown = new("00000000-0000-0000-C000-000000000046");
        public static readonly Guid IAgileObject = new("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90");
        public static readonly Guid IClosable = new("30D5A829-7FA4-4026-83BB-D75BAE4EA99E");

        // Windows.Graphics.Capture & Direct3D11 WinRT
        public static readonly Guid IGraphicsCaptureSessionStatics = new("2224A540-5974-49AA-B232-0882536F4CB5");
        public static readonly Guid IGraphicsCaptureItemInterop = new("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356");
        public static readonly Guid IGraphicsCaptureItem = new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        public static readonly Guid IDirect3D11CaptureFramePoolStatics2 = new("589B103F-6BBC-5DF5-A991-02E28B3B66D5");
        public static readonly Guid IGraphicsCaptureSession2 = new("2C39AE40-7D2E-5044-804E-8B6799D4CF9E");
        public static readonly Guid IGraphicsCaptureSession3 = new("F2CDD966-22AE-5EA1-9596-3A289344C3BE");
        public static readonly Guid IGraphicsCaptureSession5 = new("67C0EA62-1F85-5061-925A-239BE0AC09CB");
        public static readonly Guid IDirect3DDevice = new("A37624AB-8D5F-4650-9D3E-9EAE3D9BC670");
        public static readonly Guid IDirect3DDxgiInterfaceAccess = new("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1");

        // Parameterized WinRT delegate IIDs
        public static readonly Guid TypedEventHandler_FramePool_Object = new("51A947F7-79CF-5A3E-A3A5-1289CFA6DFE8");
        public static readonly Guid TypedEventHandler_CaptureItem_Object = new("E9C610C0-A68C-5BD9-8021-8589346EEEE2");

        // Direct3D11 / DXGI
        public static readonly Guid IDXGIDevice = new("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
        public static readonly Guid ID3D11Texture2D = new("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

        // Media Foundation
        public static readonly Guid MFMediaType_Video = new("73646976-0000-0010-8000-00AA00389B71");
        public static readonly Guid MFVideoFormat_H264 = new("34363248-0000-0010-8000-00AA00389B71");
        public static readonly Guid MFVideoFormat_NV12 = new("3231564E-0000-0010-8000-00AA00389B71");
        public static readonly Guid MFTranscodeContainerType_MPEG4 = new("DC6CD05D-B9D0-40EF-BD35-FA622C1AB28A");

        public static readonly Guid MF_MT_MAJOR_TYPE = new("48EBA18E-F8C9-4687-BF11-0A74C9F96A8F");
        public static readonly Guid MF_MT_SUBTYPE = new("F7E34C9A-42E8-4714-B74B-CB29D72C35E5");
        public static readonly Guid MF_MT_AVG_BITRATE = new("20332624-FB0D-4D9E-BD0D-CBF6786C102E");
        public static readonly Guid MF_MT_INTERLACE_MODE = new("E2724BB8-E676-4806-B4B2-A8D6EFB44CCD");
        public static readonly Guid MF_MT_FRAME_SIZE = new("1652C33D-D6B2-4012-B834-72030849A37D");
        public static readonly Guid MF_MT_FRAME_RATE = new("C459A2E8-3D2C-4E44-B132-FEE5156C7BB0");
        public static readonly Guid MF_MT_PIXEL_ASPECT_RATIO = new("C6376A1E-8D0A-4027-BE45-6D9A0AD39BB6");
        public static readonly Guid MF_MT_DEFAULT_STRIDE = new("644B4E48-1E02-4516-B0EB-C01CA9D49AC6");
        public static readonly Guid MF_MT_MPEG2_PROFILE = new("AD76A80B-2D5C-4E0B-B375-64E520137036");
        public static readonly Guid MF_MT_YUV_MATRIX = new("3E23D450-2C75-4D25-A00E-B91670D12327");
        public static readonly Guid MF_MT_VIDEO_NOMINAL_RANGE = new("C21B8EE5-B956-4071-8DAF-325EDF5CAB11");
        public static readonly Guid MF_MT_VIDEO_PRIMARIES = new("DBFBE4D7-0740-4EE0-8192-850AB0E21935");
        public static readonly Guid MF_MT_TRANSFER_FUNCTION = new("5FB0FCE9-BE5C-4935-A811-EC838F8EED93");
        public static readonly Guid MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS = new("A634A91C-822B-41B9-A494-4DE4643612B0");
        public static readonly Guid MF_SINK_WRITER_DISABLE_THROTTLING = new("08B845D8-2B74-4AFE-9D53-BE16D2D5AE4F");
        public static readonly Guid MF_TRANSCODE_CONTAINERTYPE = new("150FF23F-4ABC-478B-AC4F-E1916FBA1CCA");
    }

    private static class Native
    {
        public static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new(-4);
        public const int RO_INIT_MULTITHREADED = 1;

        public const int GWL_STYLE = -16;
        public const int GWL_EXSTYLE = -20;
        public const uint GW_OWNER = 4;

        public const long WS_CHILD = 0x40000000L;
        public const long WS_EX_TOOLWINDOW = 0x00000080L;
        public const long WS_EX_APPWINDOW = 0x00040000L;
        public const long WS_EX_NOACTIVATE = 0x08000000L;

        public const uint DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        public const uint DWMWA_CLOAKED = 14;

        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint TOKEN_QUERY = 0x0008;
        public const int TokenIntegrityLevel = 25;
        public const int ERROR_ACCESS_DENIED = 5;

        public const int DXGI_FORMAT_B8G8R8A8_UNORM = 87;
        public const uint D3D_DRIVER_TYPE_HARDWARE = 1;
        public const uint D3D_DRIVER_TYPE_WARP = 5;
        public const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
        public const uint D3D11_SDK_VERSION = 7;
        public const uint D3D11_USAGE_STAGING = 3;
        public const uint D3D11_CPU_ACCESS_READ = 0x20000;
        public const uint D3D11_MAP_READ = 1;

        public const uint MF_VERSION = (0x0002u << 16) | 0x0070u;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct SizeInt32
        {
            public int Width;
            public int Height;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct WINDOWPLACEMENT
        {
            public uint length;
            public uint flags;
            public uint showCmd;
            public POINT ptMinPosition;
            public POINT ptMaxPosition;
            public RECT rcNormalPosition;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct D3D11_TEXTURE2D_DESC
        {
            public uint Width;
            public uint Height;
            public uint MipLevels;
            public uint ArraySize;
            public uint Format;
            public uint SampleCount;
            public uint SampleQuality;
            public uint Usage;
            public uint BindFlags;
            public uint CPUAccessFlags;
            public uint MiscFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct D3D11_BOX
        {
            public uint left;
            public uint top;
            public uint front;
            public uint right;
            public uint bottom;
            public uint back;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct D3D11_MAPPED_SUBRESOURCE
        {
            public IntPtr pData;
            public uint RowPitch;
            public uint DepthPitch;
        }

        // User32
        [DllImport("user32.dll")]
        public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetShellWindow();

        [DllImport("user32.dll")]
        public static extern IntPtr GetDesktopWindow();

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        private static extern IntPtr GetWindowLong32(IntPtr hWnd, int nIndex);

        public static IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex)
            => IntPtr.Size == 8 ? GetWindowLongPtr64(hWnd, nIndex) : GetWindowLong32(hWnd, nIndex);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hWnd, [Out] char[] lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassNameW(IntPtr hWnd, [Out] char[] lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        // DWM
        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, uint dwAttribute, void* pvAttribute, int cbAttribute);

        // Kernel32 / Advapi32
        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, [Out] char[] lpExeName, ref uint lpdwSize);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, uint TokenInformationLength, out uint ReturnLength);

        [DllImport("advapi32.dll")]
        public static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

        [DllImport("advapi32.dll")]
        public static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

        // WinRT / COM
        [DllImport("combase.dll")]
        public static extern int RoInitialize(int initType);

        [DllImport("combase.dll")]
        public static extern void RoUninitialize();

        [DllImport("combase.dll")]
        public static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

        [DllImport("api-ms-win-core-winrt-string-l1-1-0.dll", CharSet = CharSet.Unicode)]
        public static extern int WindowsCreateString(string sourceString, uint length, out IntPtr hstring);

        [DllImport("api-ms-win-core-winrt-string-l1-1-0.dll")]
        public static extern int WindowsDeleteString(IntPtr hstring);

        // D3D11
        [DllImport("d3d11.dll")]
        public static extern int D3D11CreateDevice(
            IntPtr pAdapter,
            uint DriverType,
            IntPtr Software,
            uint Flags,
            uint* pFeatureLevels,
            uint FeatureLevels,
            uint SDKVersion,
            out IntPtr ppDevice,
            out uint pFeatureLevel,
            out IntPtr ppImmediateContext);

        [DllImport("d3d11.dll")]
        public static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

        // Media Foundation
        [DllImport("mfplat.dll")]
        public static extern int MFStartup(uint version, uint dwFlags);

        [DllImport("mfplat.dll")]
        public static extern int MFShutdown();

        [DllImport("mfplat.dll")]
        public static extern int MFCreateAttributes(out IntPtr ppMFAttributes, uint cInitialSize);

        [DllImport("mfplat.dll")]
        public static extern int MFCreateMediaType(out IntPtr ppMFType);

        [DllImport("mfplat.dll")]
        public static extern int MFCreateSample(out IntPtr ppIMFSample);

        [DllImport("mfplat.dll")]
        public static extern int MFCreateMemoryBuffer(uint cbMaxLength, out IntPtr ppBuffer);

        [DllImport("mfreadwrite.dll", CharSet = CharSet.Unicode)]
        public static extern int MFCreateSinkWriterFromURL(
            string pwszOutputURL,
            IntPtr pByteStream,
            IntPtr pAttributes,
            out IntPtr ppSinkWriter);
    }
}
