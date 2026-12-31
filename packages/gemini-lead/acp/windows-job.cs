// A windowless executable: only the ACP pipes are inherited, no console is needed.
// The supervisor owns the only handle to the job. Joining it BEFORE launch means even
// the first child, and any descendants it detaches, are covered without a race.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class WindowsJob {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(int count, IntPtr[] handles, bool all, uint timeout);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string exe, StringBuilder args, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr child, out int exitCode);

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedLength;
        public IntPtr reservedData, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }

    static IntPtr Pipe(int id) {
        IntPtr handle = GetStdHandle(id);
        if (!SetHandleInformation(handle, 1, 1)) throw new Win32Exception();
        return handle;
    }

    // Compiled x64. JOBOBJECT_EXTENDED_LIMIT_INFORMATION begins with two LARGE_INTEGERs,
    // followed by LimitFlags. No other limits are set.
    static void Contain() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null); // non-inheritable, closed on exit
        byte[] limits = new byte[144];
        BitConverter.GetBytes(0x2000 /* JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE */).CopyTo(limits, 16);
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
            || !AssignProcessToJobObject(job, new IntPtr(-1))) throw new Win32Exception();
    }

    // CreateProcess takes one command line. Quote for CommandLineToArgvW,
    // doubling backslashes before a quote (including the closing one).
    static string Quote(string value) {
        var text = new StringBuilder("\"");
        int count = 0;
        foreach (char c in value) {
            if (c == '\\') { count++; continue; }
            text.Append('\\', c == '"' ? 2 * count + 1 : count).Append(c);
            count = 0;
        }
        return text.Append('\\', 2 * count).Append('"').ToString();
    }

    static int Main(string[] args) {
        try {
            using (var owner = Process.GetProcessById(int.Parse(args[0]))) {
                // Pin the original owner's handle, rejecting a PID reused since this process started.
                IntPtr parent = owner.Handle;
                if (owner.HasExited || owner.StartTime.ToUniversalTime() > Process.GetCurrentProcess().StartTime.ToUniversalTime()) return 1;
                Contain();
                // Inherit all three ACP pipes directly, without decoding or relaying any traffic.
                var startup = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)), flags = 0x100 /* STARTF_USESTDHANDLES */,
                    input = Pipe(-10), output = Pipe(-11), error = Pipe(-12) };
                var command = new StringBuilder(Quote(args[1]));
                for (int i = 2; i < args.Length; i++) command.Append(' ').Append(Quote(args[i]));
                ProcessInfo child;
                if (!CreateProcess(args[1], command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000 /* CREATE_NO_WINDOW */,
                    IntPtr.Zero, null, ref startup, out child)) throw new Win32Exception();
                uint result = WaitForMultipleObjects(2, new[] { parent, child.process }, false, uint.MaxValue);
                if (result == 0) return 1;
                int code;
                if (result != 1 || !GetExitCodeProcess(child.process, out code)) throw new Win32Exception();
                return code;
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Windows ACP supervisor: " + error.Message);
            return 1;
        }
    }
}
