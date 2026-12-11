// The same policy as governance.yml, as data in TypeScript. The type gives
// completion and a compile error on a misspelt key or an unknown `owned`
// name. By default the warden folds this file to its value without running
// it (--config-mode fold); it is typed JSON that may use a helper function.
import type { GovernanceConfig } from "@intentius/azure-devops-warden";

// A repository that was renamed. The plan names the argument and the line it
// is on when a field this helper sets drifts.
const renamed = (previously: string) => ({ previously, defaultBranch: "main" });

export default {
  orgs: {
    acme: {
      owned: ["branch-policy"],
      projects: {
        Platform: {
          previously: "OldName",
          repos: {
            api: renamed("old-api"),
            web: renamed("old-web"),
          },
        },
        Payments: {},
      },
    },
  },
} satisfies GovernanceConfig;
