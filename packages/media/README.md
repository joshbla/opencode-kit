# `@opencode-kit/media`

OpenCode V2 plugins that help agents record, inspect and attach media. They run locally and make no network requests. Each is independent and is registered by its own directory.

| Plugin | Tool | What it does | Needs |
| --- | --- | --- | --- |
| [media-prep](media-prep/README.md) | `media_prep` | Turns recordings, audio and images into files small and clear enough to attach. | `ffmpeg`, `ffprobe` |
| [visual-diff](visual-diff/README.md) | `visual_diff` | Checks every frame of a recording for brief flashes, glitches and transitions. | `ffmpeg`, `ffprobe` |
| [window-capture](window-capture/README.md) | `window_capture` | Lists desktop windows and records one, even behind other windows. | macOS or Windows, and a prebuilt helper |

They work together: record a window with `window_capture`, find the moments that matter with `visual_diff`, and prepare a clip or crop with `media_prep`. The last two also accept recordings from any other source.

Each README lists the plugin's options. Outputs are kept until you delete them.
