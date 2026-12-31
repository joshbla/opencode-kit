#!/usr/bin/env node
import { runMachineStatusCli } from "@opencode-kit/machine-status/cli"

if (import.meta.main) await runMachineStatusCli()
