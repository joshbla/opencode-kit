# `@opencode-kit/pdf-text`

A command that gives agents PDF metadata and the text of selected pages, instead of attaching a whole document to a conversation. It works locally with whichever supported PDF backend is installed.

```sh
node packages/pdf-text/cli.ts info report.pdf
node packages/pdf-text/cli.ts extract report.pdf --pages 1-3,7
```

## Commands

- `info <file>`: page count, title, author, file size, and which of the first 10 pages have text.
- `extract <file> --pages <range>`: text of those pages only. `--pages` is required, for example `3`, `1-3` or `1,3-5`.

| Option | Meaning |
| --- | --- |
| `--max-chars <n>` | `extract` only. Stops after this many characters of headings and text (default 24,000) and says which pages to continue with. |
| `--backend <name>` | `auto` (default), `pdftotext`, `pdfkit` or `gs`. |

Pages without a text layer (scanned, image-only or blank) are listed by number, so only those need rendering to images. The tool does no OCR.

## Backends

`auto` uses the first one available:

1. `pdftotext`: Poppler's `pdftotext` and `pdfinfo`, both on PATH.
2. `pdfkit`: built into macOS.
3. `gs`: Ghostscript (`gswin64c` on Windows).

Each backend call is limited to 60 seconds and 32 MB of output. Files that do not start with a PDF header are refused, and password-protected files fail with an error.

The exit code is 0 on success, 1 when the document cannot be read and 2 for incorrect usage.

## Verification

```sh
npm test
npm run typecheck
```

The public repository checks run the package test suite and TypeScript checks.
