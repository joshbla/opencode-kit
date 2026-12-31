# V2 window capture tool

Adds a direct `window_capture` tool that lists capturable desktop windows and records a specific window into a standard `.mp4` file — including when the window is behind other windows, without activating it or stealing focus. It runs a prebuilt, integrity-verified native helper: ScreenCaptureKit on macOS, Windows Graphics Capture and Media Foundation on Windows. Capture stays decoupled from `visual_diff` and `media_prep`, both of which analyze recordings from any source across platforms.

## Actions

Options that do not apply to the chosen action are refused rather than ignored.

- `list`: lists capturable application windows with `windowId`, application name, title, geometry, and whether each window is on-screen (visible or occluded on the active Space/virtual desktop) or off-screen (minimized, hidden, cloaked, or on another Space/virtual desktop). Accepts optional case-insensitive `app` and `title` substring filters.
- `record`: records a single window to an H.264 (`yuv420p`) `.mp4` file under `outputDir`. Target the window either by explicit `windowId` or by `app` and/or `title` substring filters. If filters match zero windows or more than one window, the call fails clearly (listing candidate `windowId`s when ambiguous) rather than guessing.
  - `duration`: recording length in seconds (default `5`, bounded `0.5..maxDurationSeconds`).
  - `fps`: target frame rate (default `min(60, maxFps)`, bounded `1..maxFps`).
  - `scale`: `1` or `2` (default `1`), clamped to at most 3840x2160 with even H.264 pixel dimensions.
  - `showsCursor`: include cursor in the capture (default `false`).

Both macOS ScreenCaptureKit and Windows Graphics Capture use compositor-pushed frame delivery, emitting frames only when window contents change. Defaulting to 60 FPS (when `maxFps >= 60`) matches standard 60 Hz renders and can catch 16.7 ms single-frame paints when capture is not starved, while staying cheap during static stretches (compositor timing or dropped frames can still miss a frame). For completely static windows, the helper extends the last captured frame to the requested duration before finalizing the `.mp4` so downstream players and `ffmpeg`/`ffprobe` see a valid, full-length file. Windows animating faster than 60 Hz (for example on 120 Hz displays) or at non-60 Hz cadences remain bounded by the configured `fps` ceiling (60 FPS by default; configurable up to 120 via `maxFps`).

## Native helper build and integrity verification

Each supported platform compiles its helper ahead of time into `.local/window-capture/` alongside a `.manifest.json` storing the architecture, source SHA-256, and binary SHA-256:

- **macOS (`darwin`):** compiles `packages/media/window-capture/darwin-window-capture.swift` with `/usr/bin/swiftc` (requires Xcode Command Line Tools).
- **Windows (`win32`):** compiles `packages/media/window-capture/win32-window-capture.cs` into a framework-dependent single-file `.exe` using the installed .NET 8+ SDK (`dotnet`, no NuGet downloads required) with Windows Graphics Capture (`Windows.Graphics.Capture`), Direct3D 11, and Media Foundation H.264 (`IMFSinkWriter`).

Build the helper ahead of time by calling `buildWindowCaptureHelper()` exported from `@opencode-kit/media/window-capture` (pass `{ force: true }` to rebuild unconditionally). On unsupported platforms (such as Linux) the builder exits cleanly without compiling.

At runtime, `window_capture` verifies the parent (`.local/`) and cache directories, manifest integrity (regular file, not a symlink/junction, size cap, matching arch and source hash), and binary integrity (regular file, not a symlink, matching SHA-256; plus POSIX ownership, non-group/world-writable modes, `O_NOFOLLOW`, and executable bit on macOS). It never compiles implicitly at runtime.

**Pathname-execution trust boundary:** Because Node.js launches subprocesses by pathname (`spawn`) rather than by open file descriptor (`fexecve`), verification closes the inspected file descriptor before executing the path. On macOS, enforcing ownership and non-group/world-writable permissions on both `.local/` and `.local/window-capture/` protects against other local users as well as accidental, stale, or symlinked artifacts. On Windows, verification checks non-symlink/junction directory and file types, size caps, and source/binary SHA-256 hashes — it does not inspect Windows NTFS ACLs, so `.local/window-capture/` relies on living inside a private user-owned directory. Both platforms assume another process running under the same OS account is not concurrently swapping files between verification and `spawn`.

## Permissions and platform limits

- **macOS Screen Recording permission:** Listing and recording windows via ScreenCaptureKit requires macOS Screen Recording access for the host app or terminal running OpenCode. The helper checks permission via `CGPreflightScreenCaptureAccess()` without triggering a modal prompt or bypassing OS controls. When permission is not granted, `window_capture` fails cleanly with instructions to enable access in `System Settings > Privacy & Security > Screen & System Audio Recording`.
- **Windows Graphics Capture & UIPI:** Windows 10 version 2004+ and Windows 11 support `Windows.Graphics.Capture` with cursor visibility control (`IsCursorCaptureEnabled`, required for `--cursor`) without a separate OS permission dialog; the helper suppresses the yellow capture border (`IsBorderRequired = false`) where supported and permitted by the OS (such as Windows 11). Due to Windows User Interface Privilege Isolation (UIPI), a non-elevated process cannot capture a window owned by an elevated (administrator) process; targeting one fails clearly with `PERMISSION_DENIED`.
- **Minimized, hidden, cloaked, or off-space windows:** Both platforms capture occluded windows on the active Space/virtual desktop (`onScreen: true`) without activating or focusing them. Windows that are minimized, hidden, cloaked (for example on another Space/virtual desktop or suspended), or closed report `onScreen: false` and have no active frame stream, so recording fails cleanly with an explanatory error — both at startup and if a window enters that state mid-recording (incomplete output is cancelled and removed rather than returning a frozen recording).
- **Other platforms (such as Linux):** Calls to `window_capture` fail with a structured `UNSUPPORTED_PLATFORM` error explaining that `window_capture` currently supports macOS (ScreenCaptureKit) and Windows (Windows Graphics Capture) while `visual_diff` and `media_prep` work cross-platform on recordings from any capture source (Playwright video recording, `ffmpeg`, OBS, or game capture).

## Configuration

```json
{
  "package": "file:///path/to/repository/packages/media/window-capture",
  "options": {
    "outputDir": "<home>/.local/share/opencode/window-capture",
    "maxDurationSeconds": 60,
    "maxFps": 60
  }
}
```

`outputDir` must be an absolute path. `maxDurationSeconds` (default `60`) and `maxFps` (default `60`) are optional. Each recording is written inside its own private per-call directory (`capture-*`) under `outputDir` and remains there until deleted; on error or abort, only that per-call directory is removed automatically without touching any pre-existing recordings.

## Verification

```sh
npm test
npm run typecheck
```

The public repository tests validate the package. Live capture additionally
requires a supported platform, its native build tools, and the operating-system
permission described above.
