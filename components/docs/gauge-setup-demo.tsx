"use client";

import { render } from "@copybook/core";

import { AgentPrompt } from "@/components/copybook/agent-prompt";
import { gaugeSetupPrompt } from "@/content/definitions/gauge";

const rendered = render(gaugeSetupPrompt);

/** The one prompt that turns on Gauge evals, to paste into a coding agent. */
export const GaugeSetupDemo = () => (
  <div className="not-prose">
    <AgentPrompt
      defaultView="rendered"
      openIn={["claude-code", "codex", "cursor"]}
      rendered={rendered}
      viewToggle
    />
  </div>
);
