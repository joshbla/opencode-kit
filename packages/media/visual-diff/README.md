# V2 visual change and flash detector

Adds a direct `visual_diff` tool that uses a local `ffmpeg` and `ffprobe` to check every frame of a recording for brief flashes, glitches and other changes. It returns a short timeline and a limited number of lossless PNGs that any vision model can open with OpenCode's `read` tool. It makes no network requests and uses no model. The recording can come from any screen recorder, browser, game or camera.

Models that sample video about once per second miss a flash lasting one to three frames. This tool finds the moment first, so the model only looks at the frames that matter.

## Scan mode (default)

| Option | Meaning | Default |
| --- | --- | --- |
| `path` | Absolute path of the video | required |
| `start`, `end` | Window in seconds | whole video |
| `maxFrames` | Most PNGs to write, crops included, up to 30 | plugin option |
| `maxFlashMs` | Longest change that still counts as a flash, 1 to 2000 | 500 |
| `ignoreRegions` | Up to 32 `{ x, y, width, height }` areas in source pixels, such as a clock | none |
| `strict` | Also report small and faint changes | `false` |
| `cropLocalized` | Add full-resolution crops around small changes | `true` |

Events:

- **flash**: something appears and the picture returns to what it was before within `maxFlashMs`. Reported with the frames before, at the peak and after, the exact duration and frame count, and how much still differs afterwards. One frame is enough.
- **transition**: the picture settles into a new state. If it passed through a short-lived state on the way, such as a white frame between two pages, that moment is reported and gets a PNG too.
- **motion**: at least 4 changes over at least 250 ms, such as scrolling or animation. Shown by its start, midpoint and settled end.
- **static**: an unchanged stretch, shown by at most one PNG, which can also serve as the "after" of one event and the "before" of the next.

A flash during motion is listed as its own event, inside the motion's time range.

PNGs are chosen in this order: flash peaks, crops of the peaks, frames before and after flashes, frames around transitions and motion, midpoints, transition crops, then still pictures. The result says how many were left out.

Crops are added for flashes and transitions that cover less than 35% of a frame of at least 1280x720. They are padded, at least 320x200, and cut from the full-resolution PNG.

## Burst mode

`mode: "burst"` with `start` and `end`, at most 10 seconds apart, writes every frame in that window. If there are more than `maxFrames`, it writes the first ones and gives the `start` for the next call. Unlike `media_prep` bursts, it never skips frames in between.

## How it decides

`ffmpeg` streams every frame at its own time, reduced to fit 640x360 (360x640 for portrait) and never enlarged. Only a few reference frames are held in memory and nothing is written to disk during the scan. PNGs are then extracted from the original at full resolution.

A pixel has changed when a colour channel differs by more than 24 of 255. A change counts when 48 such pixels fall within a two-by-two block of tiles, with about 32 tiles along the longer side. That ignores blinking carets and compression noise. `strict` lowers the limits to 10 and 12. Percentages and areas are measured on the reduced frame, so areas are accurate to a few source pixels.

A change is over after 150 ms without further change, or longer for videos below about 17 FPS.

A tile that has recently been changing needs a much larger change to count as a new flash, so spinners, scrolling and moving objects are not reported as flashes.

## Limits

- By default a change smaller than about 48 pixels on the reduced frame is skipped. That is roughly 21x21 source pixels at 1080p and 42x42 at 4K. Use `strict` for less.
- A flash that resembles the motion around it, in the same place, can be missed. Use `burst` when one is suspected.
- A loading indicator's first turn, or a blinking element faster than `maxFlashMs`, can be reported as a flash. Use `ignoreRegions` if it is expected.
- A fade lasting more than about a second can appear as several transitions.
- A flash still showing when the window ends is reported as a transition, because its return is not visible.
- The comparison runs inside the OpenCode service, one frame at a time between other work. Use `start` and `end` on very long recordings.

## Input and PNG safety

Input checks are shared with `media_prep`: regular local files only, the `file` protocol only, and an allowlist of single-file formats. See `packages/media/media-prep/README.md`. Every PNG, crops included, also passes that tool's decompression guard. PNGs over 15 MiB are kept but named in the result, because they are too large to attach whole.

Each call writes to its own new folder under `outputDir`. A failed or cancelled call removes it. Successful outputs are kept until deleted.

## Configuration

```json
{
  "package": "file:///path/to/repository/packages/media/visual-diff",
  "options": {
    "ffmpeg": "/path/to/ffmpeg",
    "ffprobe": "/path/to/ffprobe",
    "outputDir": "<home>/.local/share/opencode/visual-diff",
    "maxFrames": 14
  }
}
```

Every option is required and the paths must be absolute. `maxFrames` is the default budget, from 1 to 30.

## Verification

```sh
npm test
npm run typecheck
```

The public repository tests validate the package. Exercise video processing with
`ffmpeg` (including `libx264` and `libvpx`) and `ffprobe` available on `PATH`.
