import { definePrompt } from "@copybook/core";

export const gaugeSetupPrompt = definePrompt({
  id: "site.docs.gauge.setup-agent",
  placements: ["site/docs/gauge"],
  template: (t) => t`
    Turn on Gauge evals for the prompts in this project. Copybook runs each prompt through a coding agent in Gauge, locally in Docker, then judges the run against criteria. Read https://copybook.dev/docs/guides/gauge.md first.
    1. Check that Docker is running and Node is 22.13 or later. If either is missing, stop and tell me what to install.
    2. Run ${t.cmd("npm i -g @withgauge/cli")}, then ${t.cmd("gauge local runtime pull")}.
    3. Check for a Claude Code login or ANTHROPIC_API_KEY, and for a Codex login or OPENAI_API_KEY. If there's neither, ask me which to use. Never write a key into a file. If only Codex is set up, add \`gauge: { judge: "codex" }\` to copybook.config.ts, so Codex also judges the runs.
    4. Add \`.gauge/\` to .gitignore. It's Gauge's private local state.
    5. Run ${t.cmd("npx copybook status --json")} and list the prompts it finds.
    6. For each prompt without a Gauge eval, write \`verify/<id>.gauge.verify.ts\` with \`defineEval(prompt, { engine: "gauge", agents, criteria })\`, where \`agents\` lists the agents set up in step 3: \`"claude-code"\`, \`"codex"\`, or both. Give it 2 to 4 criteria, each an outcome you can observe in the result, taken from what the prompt asks the agent to do. If the prompt assumes an existing project, set \`repo\` to a public repo the agent can start from. Set \`journey\` to the goal it measures: \`onboarding\` for install and sign-up, \`implementation\` for building a feature with the product, \`product-workflows\` for one workflow in the product, \`activation-cross-sell\` for an upgrade or a second product, or \`maintenance\` for fixing or migrating. Add \`verify: ["verify/**/*.verify.ts"]\` to copybook.config.ts if it's missing.
    7. Run ${t.cmd("npx copybook eval --engine gauge --trials 1")}.
    8. Summarize which prompts passed and failed, with each criterion's verdict and reasoning. Suggest fixes for the failing prompts, but don't edit a prompt without asking me.
    9. Offer to add the Gauge job to CI.
  `,
  title: "Turn on Gauge evals with a coding agent",
});
