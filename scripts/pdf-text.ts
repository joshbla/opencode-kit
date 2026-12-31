#!/usr/bin/env node
import { runPdfTextCli } from "@opencode-kit/pdf-text/cli"

if (import.meta.main) await runPdfTextCli()
