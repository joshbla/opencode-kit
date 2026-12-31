#!/usr/bin/env node
import { runRemoteRunCli } from "@opencode-kit/remote-run/cli"

if (import.meta.main) await runRemoteRunCli()
