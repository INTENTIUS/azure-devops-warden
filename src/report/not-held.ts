/**
 * The settings no cycle holds, among the strongest controls in Azure DevOps:
 * they have no documented REST API, or only a preview one, so the warden
 * neither reads nor writes them. It is not a list of everything the warden
 * leaves alone; `NOT_HELD_STATEMENT` in `report.ts` names the rest. `report` lists every row, and the
 * "Not held" section of CYCLES.md carries the same rows. A new row here is
 * a row in the report with no other edit; a test checks the report against
 * this table.
 */

export interface NotHeldSetting {
  /** Stable id, used in the JSON report. */
  id: string;
  /** What the setting is. */
  setting: string;
  /** Where a person checks it in the Azure DevOps web portal. */
  page: string;
  /** The documentation page that describes the setting. */
  docs: string;
  /** One sentence on why the warden does not hold it. */
  why: string;
}

const L = "https://learn.microsoft.com/en-us/azure/devops";

export const NOT_HELD: readonly NotHeldSetting[] = [
  {
    id: "org-third-party-oauth",
    setting: "Third-party application access via OAuth",
    page: "Organization settings > Policies > Application connection policies",
    docs: `${L}/organizations/accounts/change-application-access-policies`,
    why: "The organization Policies page has no documented REST API, so the policy can be neither read nor written.",
  },
  {
    id: "org-ssh-authentication",
    setting: "SSH authentication",
    page: "Organization settings > Policies > Application connection policies",
    docs: `${L}/organizations/accounts/change-application-access-policies`,
    why: "The organization Policies page has no documented REST API, so the policy can be neither read nor written.",
  },
  {
    id: "org-audit-logging",
    setting: "Log audit events",
    page: "Organization settings > Policies > Security policies",
    docs: `${L}/organizations/audit/azure-devops-auditing`,
    why: "The switch that turns audit logging on sits on the organization Policies page, which has no documented REST API.",
  },
  {
    id: "org-restrict-pat-creation",
    setting: "Restrict personal access token creation",
    page: "Organization settings > Policies > Security policies",
    docs: `${L}/organizations/accounts/manage-pats-with-policies-for-administrators`,
    why: "The organization Policies page has no documented REST API, so the restriction can be neither read nor written.",
  },
  {
    id: "org-external-guests",
    setting: "External guest access",
    page: "Organization settings > Policies > User policies",
    docs: `${L}/organizations/accounts/add-external-user`,
    why: "The organization Policies page has no documented REST API, so the policy can be neither read nor written.",
  },
  {
    id: "org-request-access",
    setting: "Request access",
    page: "Organization settings > Policies > User policies",
    docs: `${L}/organizations/accounts/disable-request-access-policy`,
    why: "The organization Policies page has no documented REST API, so the policy can be neither read nor written.",
  },
  {
    id: "tenant-pat-policies",
    setting: "Tenant personal access token policies (global PAT creation, full-scoped PATs, maximum lifespan, glob PATs)",
    page: "Organization settings > Microsoft Entra > Tenant policies (set by a tenant administrator)",
    docs: `${L}/organizations/accounts/manage-pats-with-policies-for-administrators`,
    why: "These policies belong to the Microsoft Entra tenant and have no documented REST API in Azure DevOps.",
  },
  {
    id: "advanced-security-organization",
    setting: "Advanced Security enablement for the organization",
    page: "Organization settings > Repositories > Settings",
    docs: `${L}/repos/security/configure-github-advanced-security-features`,
    why: "The REST API for Advanced Security enablement at the organization level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it.",
  },
  {
    id: "advanced-security-project",
    setting: "Advanced Security enablement for a project",
    page: "Project settings > Repos > Repositories > Settings",
    docs: `${L}/repos/security/configure-github-advanced-security-features`,
    why: "The REST API for Advanced Security enablement at the project level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it.",
  },
  {
    id: "advanced-security-repository",
    setting: "Advanced Security enablement for a repository",
    page: "Project settings > Repos > Repositories > the repository > Settings",
    docs: `${L}/repos/security/configure-github-advanced-security-features`,
    why: "The REST API for Advanced Security enablement at the repository level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it.",
  },
  {
    id: "copilot-code-review",
    setting: "Copilot code review enablement",
    page: "Organization settings > Repos > Repositories, then the project and repository settings",
    docs: `${L}/repos/git/copilot-code-reviews`,
    why: "The organization, project and repository switches for Copilot code review have no documented REST API.",
  },
  {
    id: "artifacts-public-registry-protection",
    setting: "Artifacts public-registry protection (externally sourced versions from upstream sources)",
    page: "Artifacts > the feed > Feed settings > Upstream sources",
    docs: `${L}/artifacts/concepts/upstream-behavior`,
    why: "The protection that blocks externally sourced versions of a package has no documented REST API.",
  },
];
