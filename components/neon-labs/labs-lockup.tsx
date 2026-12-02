"use client";

import Link from "next/link";
import { useRef } from "react";

import { LabsMenu } from "@/components/neon-labs/labs-menu";
import { NeonMark } from "@/components/neon-labs/marks";
import { NEON_LABS, NEON_LABS_PROJECTS } from "@/components/neon-labs/projects";
import type { LabsProjectId } from "@/components/neon-labs/projects";
import { cn } from "@/lib/utils";

/**
 * The shared Neon Labs lockup: the Neon mark, a faint green line, then the
 * current project, whose chevron opens the other Neon Labs projects.
 */
export const NeonLabsLockup = ({
  className,
  current,
  homeHref = "/",
}: {
  className?: string;
  current: LabsProjectId;
  /** The current project's home page. */
  homeHref?: string;
}) => {
  const lockup = useRef<HTMLDivElement>(null);
  const project = NEON_LABS_PROJECTS.find((entry) => entry.id === current);
  if (!project) {
    return null;
  }

  return (
    <div className={cn("flex items-center gap-3", className)} ref={lockup}>
      <a
        aria-label="Neon"
        className="text-foreground focus-visible:ring-ring/50 rounded-sm transition-opacity outline-none hover:opacity-80 focus-visible:ring-2"
        href={NEON_LABS.neonUrl}
      >
        <NeonMark className="size-4.5" />
      </a>
      <span aria-hidden="true" className="labs-divider" />
      <div className="flex items-center gap-1">
        <Link
          className="text-foreground focus-visible:ring-ring/50 flex items-center gap-2 rounded-sm whitespace-nowrap outline-none focus-visible:ring-2"
          href={homeHref}
        >
          {project.mark("size-5")}
          <span className="text-nav font-medium">{project.name}</span>
        </Link>
        <LabsMenu anchor={lockup} current={current} homeHref={homeHref} />
      </div>
    </div>
  );
};
