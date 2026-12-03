# Gauge fixtures

`runtime-docker-unavailable.json` is real output from `gauge local runtime inspect -o json` (`@withgauge/cli` 0.35.0) on a machine without Docker. `runtime-ready.json` is the same output with `ready: true` and no `problem`.

The fake `gauge` in `gauge.test.ts` answers the other commands the engine calls. Its output follows the types in Gauge's source at `cli-v0.35.0`: `LocalBatch` and `LocalRunSummary` (`cli/src/lib/localExecutor.ts`), the session from `run get --local -o json` (`cli/src/commands/run.ts`), the analysis submission from `gauge run analysis schema --local`, and `RunRequestResponse` (`cli/api-schemas/runRequests.ts`) for hosted runs.
