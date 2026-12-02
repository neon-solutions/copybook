"use client";

import { Menu } from "@base-ui/react/menu";
import { ArrowUpRightIcon, CaretDownIcon } from "@phosphor-icons/react";
import Link from "next/link";
import type { PointerEventHandler, RefObject } from "react";

import { NEON_LABS, NEON_LABS_PROJECTS } from "@/components/neon-labs/projects";
import type { LabsProjectId } from "@/components/neon-labs/projects";

const externalProps = { rel: "noopener noreferrer", target: "_blank" } as const;

const itemClass =
  "data-highlighted:bg-accent flex gap-3 rounded-md px-2 py-2 outline-none";

/** The chevron and the list of Neon Labs projects it opens. */
export const LabsMenu = ({
  anchor,
  current,
  homeHref,
  hoverProps,
  onOpenChange,
  open,
  returnFocus,
}: {
  /** The lockup, so the menu lines up with its left edge. */
  anchor: RefObject<HTMLElement | null>;
  current: LabsProjectId;
  homeHref: string;
  /** Keeps a hover-opened menu open while the pointer is over it. */
  hoverProps: {
    onPointerEnter: PointerEventHandler;
    onPointerLeave: PointerEventHandler;
  };
  onOpenChange: (open: boolean, details: Menu.Root.ChangeEventDetails) => void;
  open: boolean;
  /** Whether closing returns focus to the chevron. */
  returnFocus: () => boolean;
}) => (
  // Not modal, so the page stays scrollable and moving away can close it.
  <Menu.Root modal={false} onOpenChange={onOpenChange} open={open}>
    <Menu.Trigger
      aria-label={`${NEON_LABS.name} projects`}
      className="group text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 data-popup-open:text-foreground inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
    >
      <CaretDownIcon
        aria-hidden="true"
        className="size-3.5 transition-transform group-data-popup-open:rotate-180"
        weight="bold"
      />
    </Menu.Trigger>
    {/* Inside the lockup, so the menu takes the colors and fonts around it. */}
    <Menu.Portal container={anchor}>
      <Menu.Positioner
        align="start"
        anchor={anchor}
        className="isolate z-50"
        side="bottom"
        sideOffset={16}
      >
        <Menu.Popup
          {...hoverProps}
          finalFocus={returnFocus}
          className="bg-popover text-popover-foreground border-border w-72 origin-(--transform-origin) rounded-lg border p-1.5 font-normal shadow-md transition-all duration-150 outline-none data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0"
        >
          <Menu.Group>
            <Menu.GroupLabel className="eyebrow px-2 pt-1.5 pb-1">
              {NEON_LABS.name}
            </Menu.GroupLabel>
            {NEON_LABS_PROJECTS.map((project) => {
              const isCurrent = project.id === current;
              return (
                <Menu.LinkItem
                  aria-current={isCurrent ? "page" : undefined}
                  className={itemClass}
                  closeOnClick
                  key={project.id}
                  label={project.name}
                  {...(isCurrent
                    ? { render: <Link href={homeHref} /> }
                    : { href: project.href, ...externalProps })}
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                    {project.mark("size-5")}
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      {project.name}
                      {isCurrent ? (
                        <span className="bg-muted text-muted-foreground rounded-sm px-1.5 py-px text-xs font-normal">
                          Current
                        </span>
                      ) : (
                        <ArrowUpRightIcon
                          aria-hidden="true"
                          className="text-muted-foreground size-3"
                        />
                      )}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {project.description}
                    </span>
                  </span>
                </Menu.LinkItem>
              );
            })}
          </Menu.Group>
          <Menu.Separator className="bg-border mx-1 my-1.5 h-px" />
          <Menu.LinkItem
            className={`${itemClass} text-muted-foreground items-center justify-between text-sm`}
            closeOnClick
            href={NEON_LABS.neonUrl}
            {...externalProps}
          >
            {NEON_LABS.neonLabel}
            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
          </Menu.LinkItem>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>
);
