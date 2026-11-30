import { defineCommand, p } from "@copybook/core";

import { packageManagers, RUNNERS } from "./get-started";

export const addComponent = defineCommand({
  id: "site.registry.add",
  params: {
    item: p.string().example("agent-prompt"),
    packageManager: p.enum(packageManagers).default("npm"),
  },
  placements: ["site/docs/components"],
  // `@copybook` is in shadcn's registry directory, so the CLI resolves it
  // without a `registries` entry in components.json.
  template: (t, { item, packageManager }) =>
    t`${RUNNERS[packageManager]} shadcn@latest add @copybook/${item}`,
  title: "Add a registry component",
});
