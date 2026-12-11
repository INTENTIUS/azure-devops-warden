/**
 * The connection flags every command that talks to Azure DevOps takes, read
 * into a `Connection` by one pure function.
 *
 *   --org <name|url>         the organization (or --org-env <VAR>)
 *   --org-env <VAR>          a variable holding the organization
 *   --token-env <VAR>        the variable holding the token (required)
 *   --auth bearer|pat        bearer (default): a Microsoft Entra access token;
 *                            pat: a personal access token scoped to one organization
 *   --request-budget <n>     the most requests one run may send (default 1000)
 *
 * The token is only ever read from the environment, never from a flag, so it
 * stays out of shell history and process listings. Every problem is a
 * `ConnectionFlagError` (exit 2) whose message names the flag to fix.
 *
 * `AZURE_DEVOPS_WARDEN_API_URL` points every host at one loopback URL. It
 * exists for the hermetic test suite's mock and accepts only localhost.
 */

import { ConnectionFlagError } from "./errors.js";
import { parseOrganization } from "./organization.js";
import { Secret } from "./secret.js";

export type AuthMode = "bearer" | "pat";

/** chant's own default for `runReconcile`'s `requestBudget`. */
export const DEFAULT_REQUEST_BUDGET = 1000;

/** The variable that points the client at a local mock. Loopback URLs only. */
export const API_URL_ENV = "AZURE_DEVOPS_WARDEN_API_URL";

export interface Connection {
  /** The organization name, such as `acme`. */
  organization: string;
  auth: AuthMode;
  /** The token. Prints and serialises as `[redacted]`. */
  token: Secret;
  /** The name of the variable the token came from, for messages. */
  tokenEnv: string;
  requestBudget: number;
  /** Set only from `AZURE_DEVOPS_WARDEN_API_URL`, for the mock. */
  apiUrl?: string;
}

/** The flags as given, before validation. */
export interface ConnectionFlags {
  org?: string;
  orgEnv?: string;
  tokenEnv?: string;
  auth?: string;
  requestBudget?: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

const FLAG_NAMES = {
  "--org": "org",
  "--org-env": "orgEnv",
  "--token-env": "tokenEnv",
  "--auth": "auth",
  "--request-budget": "requestBudget",
} as const satisfies Record<string, keyof ConnectionFlags>;

type FlagName = keyof typeof FLAG_NAMES;

/** The connection flags, for a command's help text. */
export const CONNECTION_FLAGS_HELP = [
  "  --org <name|url>        Azure DevOps organization (or --org-env <VAR>)",
  "  --org-env <VAR>         Environment variable holding the organization",
  "  --token-env <VAR>       Environment variable holding the token (required)",
  "  --auth bearer|pat       bearer: a Microsoft Entra access token (default); pat: a PAT scoped to one organization",
  `  --request-budget <n>    Most requests one run may send (default ${DEFAULT_REQUEST_BUDGET})`,
].join("\n");

/**
 * Take the connection flags out of `argv`. Returns the validated connection
 * and the arguments that are not connection flags, in their order, for the
 * command to parse.
 */
export function parseConnectionFlags(argv: readonly string[], env: Env): { connection: Connection; rest: string[] } {
  const flags: ConnectionFlags = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = (eq > 0 ? arg.slice(0, eq) : arg) as FlagName;
    if (!Object.hasOwn(FLAG_NAMES, name)) {
      rest.push(arg);
      continue;
    }
    let value: string | undefined;
    if (eq > 0) {
      value = arg.slice(eq + 1);
    } else {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new ConnectionFlagError(`${name} needs a value`, name);
      }
      i++;
    }
    const key = FLAG_NAMES[name];
    if (flags[key] !== undefined) throw new ConnectionFlagError(`${name} is given more than once`, name);
    flags[key] = value;
  }
  return { connection: resolveConnection(flags, env), rest };
}

/** Validate flags already parsed (for a command that parses its own argv) and read the environment they name. */
export function resolveConnection(flags: ConnectionFlags, env: Env): Connection {
  const organization = resolveOrganization(flags, env);

  if (flags.tokenEnv === undefined || flags.tokenEnv.trim() === "") {
    throw new ConnectionFlagError(
      "missing --token-env <VAR>: name the environment variable that holds the token (a Microsoft Entra access token, or with --auth pat a PAT scoped to one organization)",
      "--token-env",
    );
  }
  const tokenEnv = flags.tokenEnv.trim();
  const tokenValue = env[tokenEnv];
  if (tokenValue === undefined || tokenValue.trim() === "") {
    throw new ConnectionFlagError(`--token-env names ${tokenEnv}, which is not set or is empty`, "--token-env");
  }

  const auth = flags.auth ?? "bearer";
  if (auth !== "bearer" && auth !== "pat") {
    throw new ConnectionFlagError("--auth must be bearer or pat", "--auth");
  }

  let requestBudget = DEFAULT_REQUEST_BUDGET;
  if (flags.requestBudget !== undefined) {
    const n = Number(flags.requestBudget);
    if (!/^\d+$/.test(flags.requestBudget.trim()) || !Number.isSafeInteger(n) || n < 1) {
      throw new ConnectionFlagError(`--request-budget must be a whole number of requests, 1 or more, not '${flags.requestBudget}'`, "--request-budget");
    }
    requestBudget = n;
  }

  const connection: Connection = {
    organization,
    auth,
    token: new Secret(tokenValue.trim()),
    tokenEnv,
    requestBudget,
  };
  const apiUrl = env[API_URL_ENV];
  if (apiUrl !== undefined && apiUrl !== "") connection.apiUrl = loopbackUrl(apiUrl);
  return connection;
}

function resolveOrganization(flags: ConnectionFlags, env: Env): string {
  if (flags.org !== undefined && flags.orgEnv !== undefined) {
    throw new ConnectionFlagError("give --org or --org-env, not both", "--org");
  }
  if (flags.org !== undefined) return parseOrganization(flags.org, "--org");
  if (flags.orgEnv !== undefined) {
    const name = flags.orgEnv.trim();
    const value = name === "" ? undefined : env[name];
    if (value === undefined || value.trim() === "") {
      throw new ConnectionFlagError(`--org-env names ${name || "nothing"}, which is not set or is empty`, "--org-env");
    }
    return parseOrganization(value, "--org-env");
  }
  throw new ConnectionFlagError("missing --org <name>: name the Azure DevOps organization, or use --org-env <VAR>", "--org");
}

function loopbackUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConnectionFlagError(`${API_URL_ENV} is not a URL`, API_URL_ENV);
  }
  const host = url.hostname;
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") {
    throw new ConnectionFlagError(`${API_URL_ENV} must point at localhost; it exists for the test mock`, API_URL_ENV);
  }
  return url.origin;
}
