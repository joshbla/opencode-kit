# V2 media preparation tool

Adds a direct `media_prep` tool that uses a local `ffmpeg` and `ffprobe` to turn a recording, audio file or image into files small and clear enough to attach with OpenCode's `read` tool. It makes no network requests and costs nothing. Each call writes to its own new folder under `outputDir` and returns absolute paths with dimensions, durations, sizes, source times and estimated Gemini tokens.

## Modes

Times are in seconds. An option that does not apply to the chosen mode is refused rather than ignored.

| Mode | Result | Options |
| --- | --- | --- |
| `probe` | Format, size, whether the file already fits, and estimated tokens. Writes nothing. | none |
| `ui` (default) | `overview.mp4`: fits within 1920x1080 without upscaling, 2 FPS, H.264 `yuv420p` CRF 26, mono 64 kbps AAC when the source has sound | `start`, `end`, `fps` |
| `motion` with `slowmo` | `motion.mp4`: slowed video without sound; `0.25` shows a 1 FPS sampler four times as many moments | `start`, `end`, `slowmo`, `fps` |
| `motion` with `fps` | `motion.mp4`: normal speed at a higher rate, with sound | `start`, `end`, `fps` |
| `motion` with `burst: true` | `frame-01.png`, ...: lossless full-resolution frames from a window of at most 60 seconds | `start`, `end`, `maxFrames` (default 12, at most 30), `fps` |
| `zoom` | `zoom.png`: one lossless full-resolution frame, or a crop of it; also crops still images | `time` (omit for a still image), `crop: { x, y, width, height }` |
| `audio-speech` | `audio.m4a`: mono AAC, 64 kbps by default | `start`, `end`, `bitrateKbps` |
| `audio-fidelity` | `audio.flac`, or `audio.wav` with `format: "wav"`: original channels and sample rate | `start`, `end`, `format` |
| `audio-only` | The soundtrack of a video: `m4a` by default, or `flac` or `wav` | `start`, `end`, `format`, `bitrateKbps` |

A burst takes evenly spread frames from the window, or consecutive frames at the given `fps`. It reports when frames were left out.

Lossless audio keeps 16-bit sources at 16 bits and deeper sources at 24. Compressed sources such as AAC have no bit depth and are stored at 16 bits.

Screen recorders often store a frame only when something changes. Video and image modes therefore show the frame that was on screen at the requested time, even if it was recorded seconds earlier.

## Accepted files

The source must be a regular local file; folders, FIFOs, sockets and devices are refused before `ffprobe` starts. Every `ffmpeg` and `ffprobe` input is limited to the `file` protocol and to an allowlist of formats that hold everything in one file: common video containers, WAV, FLAC, MP3, OGG, AAC, AIFF and CAF audio, and PNG, JPEG, WebP, BMP, TIFF and GIF images. Playlists and manifests such as HLS, DASH, concat and SDP are refused whatever their file extension, so a source cannot make the tool open another file or a URL. Image names containing an `ffmpeg` sequence pattern such as `%03d` are refused too.

## Why these presets

Measured on Antigravity (`agy`) 1.6.4:

- Video is sampled at about 1 FPS, so 2 FPS leaves a margin and higher rates mostly waste bytes. Use `motion` for anything faster.
- 4K video lost 14 px and 7 px text. A full-frame 4K PNG was nearly right at 14 px, and a 1200x760 crop read both sizes correctly. Use `zoom` with a tight crop for small text.
- Attachments are limited to 20 MiB of base64 each, which is 15 MiB on disk, and 30 MiB of base64 per prompt.

## PNG decompression guard

`agy` 1.6.4 rejects a PNG whose decoded size, `width * height * 4`, exceeds 1024 times its file size. Mostly blank 4K frames compress that well. Every PNG this tool writes is checked against a stricter 960 times. One that fails is re-encoded in place with `-compression_level 1 -pred none`, then with `-compression_level 0` if needed. The pixels do not change, and the result notes the re-encoding.

`probe` applies the same check to an existing PNG and advises running `zoom` on it, without a crop, when it would be rejected.

## Segmentation and limits

A video or audio result over `maxSegmentBytes` is split into `part-01`, `part-02` and so on, each under the limit and labelled with its source time range. Video is cut only at keyframes, which are placed at least every 4 seconds. If one keyframe interval is too large for a part, the video is encoded once more with a keyframe at least every second. A single interval that is still too large fails the call, which takes extreme motion or a very small `maxSegmentBytes`. FLAC and WAV parts are cut on exact samples.

A call fails, leaves no files, and advises trimming or another mode when:

- the video or audio result could use more than 250,000 tokens by the high-detail estimate, checked before encoding. That allows about 13.3 minutes of video with sound, 14.9 minutes of silent video or 130 minutes of audio per call, measured after any slowing;
- it needs more than `maxSegments` parts; encoding stops once the combined limit is reached;
- one keyframe interval does not fit a part, as described above;
- a PNG exceeds `maxSegmentBytes`.

Token estimates per second are 101 for video with sound (312 at high detail), 70 for silent video (280) and 32 for audio. A PNG is 1,120 to 1,600. Playback length counts, so slowing a clip four times costs four times as much.

## Configuration

```json
{
  "package": "file:///path/to/repository/packages/media/media-prep",
  "options": {
    "ffmpeg": "/path/to/ffmpeg",
    "ffprobe": "/path/to/ffprobe",
    "outputDir": "<home>/.local/share/opencode/media-prep",
    "maxSegmentBytes": 14680064,
    "maxSegments": 6
  }
}
```

Every option is required. The three paths must be absolute because the OpenCode service's PATH may differ from a terminal's. The recommended `maxSegmentBytes` is 14 MiB, and values above 15 MiB are refused because they cannot fit one attachment. Successful outputs are kept until deleted; nothing removes old folders automatically.

`ffmpeg` needs `libx264`. The tool does not use `drawtext`, which some builds omit.

## Reuse

`packages/media/media-prep/media-prep.ts` exports `probeMedia`, `ensureSafePng`, `estimateMediaTokens` and `prepareMedia` for other local tools.

## Verification

```sh
npm test
npm run typecheck
```

The public repository tests validate the package; media conversion also requires
`ffmpeg` and `ffprobe` on `PATH` when exercised directly.
