import { canonicalLink } from "@/lib/shared";
import { STATS, statsMarkdown } from "@/lib/stats";

// The same hourly refresh as the page.
export const revalidate = 3600;

export const GET = async () =>
  new Response(await statsMarkdown(), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      Link: canonicalLink(STATS.path),
    },
  });
