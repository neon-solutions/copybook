import { GitHubLink } from "@/components/landing/github-link";
import { LinkButton } from "@/components/landing/primitives";
import { NeonLabsLockup } from "@/components/neon-labs/labs-lockup";

/** A full-width bar with a hairline under it, like neon.com's header. */
export const SiteNav = () => (
  <header className="bg-background border-border fixed inset-x-0 top-0 z-40 border-b">
    <nav
      aria-label="Main"
      className="flex h-14 items-center justify-between gap-6 px-5 md:px-8"
    >
      <NeonLabsLockup current="copybook" fullWidthMenu />
      <div className="flex items-center gap-1">
        <LinkButton href="/docs" variant="ghost">
          Docs
        </LinkButton>
        <GitHubLink />
      </div>
    </nav>
  </header>
);
