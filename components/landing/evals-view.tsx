import Link from "next/link";

interface Criterion {
  name: string;
  passed: boolean;
  /** The judge's reasoning, shown for failed criteria. */
  reasoning?: string;
}

interface AgentResult {
  agent: string;
  criteria: readonly Criterion[];
  passed: number;
  trials: number;
}

/** A demo `copybook eval --engine gauge` result for the Acme setup prompt. */
const DEMO = {
  command: "copybook eval --engine gauge",
  id: "console.create-project.agent",
  results: [
    {
      agent: "Claude Code",
      criteria: [
        { name: "Installs the CLI", passed: true },
        { name: "Deploys", passed: true },
        { name: "Proves the build", passed: true },
      ],
      passed: 3,
      trials: 3,
    },
    {
      agent: "Codex",
      criteria: [
        { name: "Installs the CLI", passed: true },
        {
          name: "Deploys",
          passed: false,
          reasoning:
            "In 1 of 3 runs, the agent ran acme init but stopped before acme deploy when the login timed out.",
        },
        { name: "Proves the build", passed: true },
      ],
      passed: 2,
      trials: 3,
    },
  ] satisfies readonly AgentResult[],
  threshold: 0.67,
} as const;

const percent = (value: number) => `${Math.round(value * 100)}%`;

const Dot = ({ passed }: { passed: boolean }) => (
  <span
    aria-hidden="true"
    className={
      passed
        ? "bg-brand-neon inline-block size-2 shrink-0 rounded-full"
        : "bg-destructive inline-block size-2 shrink-0 rounded-full"
    }
  />
);

/** Agent evals powered by Gauge, as a Studio panel. */
export const EvalsView = () => (
  <>
    <header className="flex flex-col gap-2">
      <p className="eyebrow">Project</p>
      <h3 className="text-foreground text-lg font-semibold">Evals</h3>
      <p className="text-body text-muted-foreground">
        Copybook evals, powered by Gauge. Each prompt runs through Claude Code
        and Codex in Docker, and every run is judged against the eval&apos;s
        criteria. Results land here, in the CLI, and on every pull request.
      </p>
    </header>
    <section className="flex flex-col gap-3">
      <h4 className="eyebrow">Run</h4>
      <pre className="bg-muted text-foreground overflow-x-auto rounded-md p-3 font-mono text-xs">
        {`$ ${DEMO.command}`}
      </pre>
    </section>
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h4 className="eyebrow">{DEMO.id}</h4>
        <span className="text-muted-foreground text-xs">
          Gauge · needs {percent(DEMO.threshold)}
        </span>
      </div>
      <ul className="divide-border border-border divide-y rounded-md border">
        {DEMO.results.map((result) => {
          const passed = result.passed / result.trials >= DEMO.threshold;
          return (
            <li className="flex flex-col gap-2 px-3 py-2.5" key={result.agent}>
              <div className="flex items-center justify-between gap-4">
                <span className="text-foreground flex items-center gap-2 text-sm font-medium">
                  <Dot passed={passed} />
                  {result.agent}
                </span>
                <span className="text-muted-foreground font-mono text-xs">
                  {result.passed}/{result.trials} runs ·{" "}
                  {passed ? "pass" : "fail"}
                </span>
              </div>
              <ul className="flex flex-col gap-1.5">
                {result.criteria.map((criterion) => (
                  <li className="flex flex-col gap-0.5" key={criterion.name}>
                    <span className="text-muted-foreground flex items-center gap-2 text-xs">
                      <Dot passed={criterion.passed} />
                      <span className="text-foreground">{criterion.name}</span>
                      {criterion.passed ? "passed" : "failed"}
                    </span>
                    {criterion.reasoning ? (
                      <span className="text-muted-foreground pl-4 text-xs">
                        {criterion.reasoning}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      <p className="text-muted-foreground text-sm">
        Turn it on with one prompt to your coding agent.{" "}
        <Link
          className="text-foreground underline underline-offset-4"
          href="/docs/guides/gauge"
        >
          Evaluate prompts with Gauge
        </Link>
        .
      </p>
    </section>
  </>
);
