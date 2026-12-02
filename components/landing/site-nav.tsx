import { GitHubLink } from "@/components/landing/github-link";
import { LinkButton } from "@/components/landing/primitives";
import { NeonLabsLockup } from "@/components/neon-labs/labs-lockup";

export const SiteNav = () => (
  <header className="fixed inset-x-0 top-4 z-40 px-4">
    <nav
      aria-label="Main"
      className="glass border-border max-w-page mx-auto flex h-12 items-center justify-between gap-6 rounded-lg border pr-1.5 pl-4"
    >
      <NeonLabsLockup current="copybook" />
      <div className="flex items-center gap-1">
        <LinkButton href="/docs" variant="ghost">
          Docs
        </LinkButton>
        <GitHubLink />
      </div>
    </nav>
  </header>
);
