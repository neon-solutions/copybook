import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";

const withMDX = createMDX();

/** Where `lib/shared.ts` serves each docs page's Markdown. */
const DOCS_CONTENT = "/llms.mdx/docs";

/**
 * A request prefers Markdown when it names a Markdown type at the default
 * quality of 1: nothing else can outrank it, because no HTML type's quality
 * exceeds 1. Entries with an explicit quality below 1 aren't matched, so
 * those requests get HTML.
 */
const PREFERS_MARKDOWN =
  "^(?:.*,\\s*|\\s*)text/(?:markdown|x-markdown|plain)\\s*(?:;\\s*q=1(?:\\.0{1,3})?\\s*)?(?:,.*)?$";

const acceptsMarkdown = () => [
  { key: "accept", type: "header" as const, value: PREFERS_MARKDOWN },
];

const nextConfig: NextConfig = {
  // Loads only the Phosphor icons each route imports, not the whole set.
  experimental: {
    optimizePackageImports: ["@phosphor-icons/react"],
  },
  // Pages with two representations, Markdown and HTML, share a URL, so they
  // say so to caches.
  headers: () =>
    Promise.resolve([
      { headers: [{ key: "Vary", value: "Accept" }], source: "/" },
      { headers: [{ key: "Vary", value: "Accept" }], source: "/docs" },
      {
        headers: [{ key: "Vary", value: "Accept" }],
        source: "/docs{/:path((?!.*\\.md$).*)}",
      },
    ]),
  reactStrictMode: true,
  // Serve each docs page as Markdown at `/docs/<page>.md`, and the stats page
  // at `/stats.md`. The `.md` rules come first: they own those URLs even for
  // clients that ask for Markdown.
  rewrites: () =>
    Promise.resolve({
      afterFiles: [
        {
          destination: `${DOCS_CONTENT}/:path*/content.md`,
          source: "/docs/:path*.md",
        },
        { destination: "/llms.mdx/stats/content.md", source: "/stats.md" },
        {
          destination: `${DOCS_CONTENT}/content.md`,
          has: acceptsMarkdown(),
          source: "/docs",
        },
        {
          destination: `${DOCS_CONTENT}/:path*/content.md`,
          has: acceptsMarkdown(),
          source: "/docs/:path*",
        },
      ],
      // The home page is static, so its negotiated rewrite must run before
      // the page is matched.
      beforeFiles: [
        { destination: "/index.md", has: acceptsMarkdown(), source: "/" },
      ],
    }),
  transpilePackages: ["@copybook/example-acme"],
};

export default withMDX(nextConfig);
