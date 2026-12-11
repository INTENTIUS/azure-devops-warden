/**
 * Read the organization from `--org` or the variable `--org-env` names.
 *
 * The value is an organization name (`acme`) or an Azure DevOps Services
 * organization URL: `https://dev.azure.com/acme` or `https://acme.visualstudio.com`,
 * with or without a trailing path. Anything else, an Azure DevOps Server
 * collection URL among them (`https://tfs.example.com/tfs/DefaultCollection`),
 * is refused: this warden supports Azure DevOps Services only.
 */

import { ConnectionFlagError, UnsupportedOrganizationError } from "./errors.js";

/** Letters, digits and hyphens, starting and ending with a letter or digit, at most 50 characters. */
const ORG_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

const SERVICES_ONLY =
  "azure-devops-warden supports Azure DevOps Services only: give an organization name, https://dev.azure.com/{org} or https://{org}.visualstudio.com";

/** The organization name in `value`, or a typed exit-2 error naming `flag`. */
export function parseOrganization(value: string, flag = "--org"): string {
  const input = value.trim();
  if (input === "") throw new ConnectionFlagError(`${flag} is empty; give the organization name`, flag);
  if (ORG_NAME.test(input)) return input;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UnsupportedOrganizationError(`${flag} ${quote(input)} is not an organization name or URL. ${SERVICES_ONLY}`, flag);
  }

  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "") {
    if (host === "dev.azure.com") {
      const first = url.pathname.split("/").filter(Boolean)[0];
      if (first !== undefined && ORG_NAME.test(decodeURIComponent(first))) return decodeURIComponent(first);
    }
    const sub = /^([a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?)\.visualstudio\.com$/.exec(host);
    if (sub) return sub[1];
  }
  throw new UnsupportedOrganizationError(`${flag} ${quote(redactUserInfo(input))} is not an Azure DevOps Services organization. ${SERVICES_ONLY}`, flag);
}

function quote(s: string): string {
  return `'${s}'`;
}

/** Drop any `user:password@` from a URL before it goes in a message. */
function redactUserInfo(s: string): string {
  return s.replace(/\/\/[^/@\s]*@/, "//");
}
