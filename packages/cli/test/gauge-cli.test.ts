import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createGaugeCli } from "../src/eval/gauge/cli";
import {
  evalSetSpec,
  listEvalSets,
  syncEvalSet,
} from "../src/eval/gauge/eval-sets";

/**
 * Checks eval set syncing against a real Gauge CLI, which needs no Docker
 * or account for this. Set GAUGE_BIN to a `gauge` binary to run it.
 */
const { GAUGE_BIN } = process.env;

const spec = (prompt: string, rubric: string) =>
  evalSetSpec({
    id: "console.create-project.agent",
    options: {
      agents: ["claude-code", "codex"],
      criteria: [
        { name: "Installs the CLI", rubric: "Installs acme or uses npx." },
        { name: "Deploys", rubric },
      ],
      engine: "gauge",
      tags: ["launch"],
      trials: 2,
    },
    placements: ["console/create-project/done"],
    prompt,
    title: "Set up Acme with your coding agent",
  });

describe.skipIf(!GAUGE_BIN)("syncing eval sets with the real Gauge CLI", () => {
  it("creates the eval set once, then updates it in place", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "copybook-gauge-real-"));
    const cli = createGaugeCli({
      command: GAUGE_BIN as string,
      root,
      settings: {},
    });
    await cli.run(["init"]);
    const directory = await mkdtemp(path.join(os.tmpdir(), "copybook-gauge-"));
    const options = { directory, hosted: false };

    const first = await syncEvalSet(
      cli,
      spec("Set up Acme, then deploy it.", "Runs acme deploy."),
      await listEvalSets(cli),
      options
    );
    const [created] = await listEvalSets(cli);
    const again = await syncEvalSet(
      cli,
      spec("Set up Acme, then deploy it.", "Runs acme deploy."),
      await listEvalSets(cli),
      options
    );
    const edited = await syncEvalSet(
      cli,
      spec(
        "Set up Acme project proj-2, then deploy it.",
        "Runs acme deploy and reports the URL."
      ),
      await listEvalSets(cli),
      options
    );

    expect([first.action, again.action, edited.action]).toStrictEqual([
      "created",
      "unchanged",
      "updated",
    ]);
    expect(new Set([first.id, again.id, edited.id]).size).toBe(1);
    const [saved] = await listEvalSets(cli);
    // The unchanged criterion keeps its id, so its history carries over.
    expect(saved?.criteria?.[0]?.id).toBe(created?.criteria?.[0]?.id);
    expect(saved).toMatchObject({
      name: "console.create-project.agent · Set up Acme with your coding agent",
      promptText: "Set up Acme project proj-2, then deploy it.",
      sampleCount: 2,
      tags: ["copybook", "console", "console/create-project/done", "launch"],
    });
  });
});
