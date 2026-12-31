#!/usr/bin/env node
import { runPlaywrightCli } from "@opencode-kit/playwright-cli/cli"

if (import.meta.main) await runPlaywrightCli()
