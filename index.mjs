// The TaskToHuman GitHub Action's entry point (action.yml `runs.main`). Plain ESM, no build, no dependencies: the
// runner's Node.js 24 with its built-in fetch. What it does: lib/run.mjs; the inputs and outputs: action.yml.

import { run } from "./lib/run.mjs";

process.exitCode = await run({ env: process.env });
