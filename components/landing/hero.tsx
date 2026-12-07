import { render, toText } from "@copybook/core";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/ssr";
import type { ReactNode } from "react";

import { CopyPromptButton } from "@/components/landing/copy-prompt-button";
import {
  Container,
  LinkButton,
  MetaStrip,
} from "@/components/landing/primitives";
import { NeonAurora } from "@/components/neon-aurora/neon-aurora";
import { setupPrompt } from "@/content/definitions/get-started";
import { HOME } from "@/lib/home";

/** Clears an ellipse around the hero copy, so the bars never sit behind the headline. */
const AURORA_VIGNETTE = { centerY: 390, radiusX: 640, radiusY: 330 } as const;

/** The copy rises in, staggered, while the aurora comes alive. */
export const Hero = ({ window }: { window?: ReactNode }) => (
  <section
    aria-labelledby="top-title"
    className="pb-section relative isolate pt-36 md:pt-44"
    id="top"
  >
    <div
      aria-hidden="true"
      className="hero-backdrop bg-background pointer-events-none absolute inset-x-0 top-0 -z-10 overflow-hidden"
    >
      {/* The shader draws on black; light mode maps it to ink on paper. */}
      <NeonAurora className="absolute inset-0" vignette={AURORA_VIGNETTE} />
      <div className="to-background absolute inset-x-0 bottom-0 h-1/2 bg-linear-to-b from-transparent" />
    </div>

    <Container className="flex flex-col items-center text-center">
      <p className="hero-enter hero-delay-150 eyebrow">{HOME.eyebrow}</p>
      <h1
        className="hero-enter hero-delay-250 text-display tracking-display text-foreground mt-5 max-w-4xl font-normal text-balance"
        id="top-title"
      >
        {HOME.headline.map((line) => (
          <span className="block" key={line}>
            {line}
          </span>
        ))}
      </h1>
      <p className="hero-enter hero-delay-400 text-body-lg text-muted-foreground mt-6 max-w-xl text-pretty">
        {HOME.description}
      </p>
      <div className="hero-enter hero-delay-550 mt-8 flex flex-wrap justify-center gap-2">
        <LinkButton href="/docs/quick-start" size="lg">
          Get started
          <ArrowRightIcon aria-hidden="true" />
        </LinkButton>
        <CopyPromptButton prompt={toText(render(setupPrompt))} />
      </div>
      <div className="hero-enter hero-delay-650 mt-5">
        <MetaStrip items={[...HOME.meta]} />
      </div>
      {window ? (
        <div className="hero-enter-window hero-delay-800 mt-16 w-full max-w-5xl text-left">
          {window}
        </div>
      ) : null}
    </Container>
  </section>
);
