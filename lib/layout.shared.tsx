import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

import { DocsNavTitle } from "@/components/neon-labs/docs-nav-title";

import { githubUrl } from "./shared";

export const baseOptions = (): BaseLayoutProps => ({
  githubUrl,
  nav: {
    // The shared Neon Labs lockup, with the menu of Neon's other projects.
    title: DocsNavTitle,
  },
});
