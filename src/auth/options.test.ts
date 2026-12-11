import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import { ConnectionFlagError, UnsupportedOrganizationError, exitCodeOf } from "./errors.js";
import { parseOrganization } from "./organization.js";
import { API_URL_ENV, DEFAULT_REQUEST_BUDGET, parseConnectionFlags, resolveConnection, type Env } from "./options.js";

const TOKEN = "entra-token-value-123";
const env: Env = { AZDO_TOKEN: TOKEN, AZDO_ORG: "acme" };

function fails(argv: string[], e: Env = env): ConnectionFlagError {
  try {
    parseConnectionFlags(argv, e);
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectionFlagError);
    expect(exitCodeOf(err)).toBe(2);
    return err as ConnectionFlagError;
  }
  throw new Error(`expected ${argv.join(" ")} to fail`);
}

describe("parseConnectionFlags", () => {
  it("reads the flags, defaults to bearer and chant's budget, and passes other arguments through", () => {
    const { connection, rest } = parseConnectionFlags(["--dry-run", "--org", "acme", "--token-env", "AZDO_TOKEN", "--config", "g.yml"], env);
    expect(connection.organization).toBe("acme");
    expect(connection.auth).toBe("bearer");
    expect(connection.token.reveal()).toBe(TOKEN);
    expect(connection.tokenEnv).toBe("AZDO_TOKEN");
    expect(connection.requestBudget).toBe(DEFAULT_REQUEST_BUDGET);
    expect(rest).toEqual(["--dry-run", "--config", "g.yml"]);
  });

  it("accepts --flag=value, --org-env, --auth pat and --request-budget", () => {
    const { connection } = parseConnectionFlags(["--org-env=AZDO_ORG", "--token-env=AZDO_TOKEN", "--auth=pat", "--request-budget", "5000"], env);
    expect(connection).toMatchObject({ organization: "acme", auth: "pat", requestBudget: 5000 });
  });

  it("a missing --org names the flag", () => {
    const e = fails(["--token-env", "AZDO_TOKEN"]);
    expect(e.flag).toBe("--org");
    expect(e.message).toContain("--org");
  });

  it("a missing --token-env names the flag", () => {
    const e = fails(["--org", "acme"]);
    expect(e.flag).toBe("--token-env");
    expect(e.message).toContain("--token-env");
  });

  it("a --token-env naming an unset variable names the flag and the variable", () => {
    const e = fails(["--org", "acme", "--token-env", "NOPE"]);
    expect(e.flag).toBe("--token-env");
    expect(e.message).toContain("NOPE");
  });

  it("an --org-env naming an unset variable names the flag", () => {
    expect(fails(["--org-env", "NOPE", "--token-env", "AZDO_TOKEN"]).flag).toBe("--org-env");
  });

  it("refuses --org with --org-env, a flag twice, a flag without a value, a bad --auth or budget", () => {
    expect(fails(["--org", "a", "--org-env", "AZDO_ORG", "--token-env", "AZDO_TOKEN"]).flag).toBe("--org");
    expect(fails(["--org", "a", "--org", "b", "--token-env", "AZDO_TOKEN"]).message).toContain("more than once");
    expect(fails(["--org", "--token-env", "AZDO_TOKEN"]).message).toContain("--org needs a value");
    expect(fails(["--org", "a", "--token-env", "AZDO_TOKEN", "--auth", "oauth"]).flag).toBe("--auth");
    for (const n of ["0", "-1", "1e3", "lots"]) {
      expect(fails(["--org", "a", "--token-env", "AZDO_TOKEN", "--request-budget", n]).flag).toBe("--request-budget");
    }
  });

  it("reads no environment variable but the ones the flags name", () => {
    const read: string[] = [];
    const spy = new Proxy({ AZDO_TOKEN: TOKEN, AZURE_DEVOPS_PAT: "pat-should-not-be-read" } as Env, {
      get(target, key) {
        read.push(String(key));
        return Reflect.get(target, key);
      },
    });
    const { connection } = parseConnectionFlags(["--org", "acme", "--token-env", "AZDO_TOKEN"], spy);
    expect(connection.auth).toBe("bearer");
    expect(read.filter((k) => k !== API_URL_ENV)).toEqual(["AZDO_TOKEN"]);
  });

  it("the token never shows when the connection is printed or serialised", () => {
    const { connection } = parseConnectionFlags(["--org", "acme", "--token-env", "AZDO_TOKEN"], env);
    const shown = [JSON.stringify(connection), inspect(connection, { depth: 5 }), String(connection.token), `${connection.token}`].join("\n");
    expect(shown).not.toContain(TOKEN);
    expect(shown).toContain("[redacted]");
  });

  it("no message from a failed parse contains the token", () => {
    const all: string[] = [];
    for (const argv of [["--token-env", "AZDO_TOKEN"], ["--org", "https://tfs.example.com/tfs/Default", "--token-env", "AZDO_TOKEN"], ["--org", "a", "--token-env", "AZDO_TOKEN", "--auth", TOKEN]]) {
      all.push(fails(argv).message);
    }
    expect(all.join("\n")).not.toContain(TOKEN.slice(0, 5) + "-token-value");
  });

  it("takes a loopback API URL from the environment and refuses any other host", () => {
    const ok = resolveConnection({ org: "acme", tokenEnv: "AZDO_TOKEN" }, { ...env, [API_URL_ENV]: "http://127.0.0.1:4567/" });
    expect(ok.apiUrl).toBe("http://127.0.0.1:4567");
    expect(() => resolveConnection({ org: "acme", tokenEnv: "AZDO_TOKEN" }, { ...env, [API_URL_ENV]: "https://evil.example.com" })).toThrow(ConnectionFlagError);
  });
});

describe("parseOrganization", () => {
  it("accepts a name and the two Services URL forms", () => {
    expect(parseOrganization("acme")).toBe("acme");
    expect(parseOrganization("acme-corp-2")).toBe("acme-corp-2");
    expect(parseOrganization("https://dev.azure.com/acme")).toBe("acme");
    expect(parseOrganization("https://dev.azure.com/acme/Platform/_git/api")).toBe("acme");
    expect(parseOrganization("dev.azure.com/acme/")).toBe("acme");
    expect(parseOrganization("https://acme.visualstudio.com")).toBe("acme");
    expect(parseOrganization("https://acme.visualstudio.com/DefaultCollection")).toBe("acme");
  });

  for (const url of [
    "https://tfs.example.com/tfs/DefaultCollection",
    "http://dev.azure.com/acme",
    "https://dev.azure.com/",
    "https://dev.azure.com.evil.example/acme",
    "https://gitlab.com/acme",
    "https://user:pw@dev.azure.com/acme",
    "https://acme.visualstudio.com:8080",
  ]) {
    it(`refuses ${url} with exit 2 and says Services only`, () => {
      let err: unknown;
      try {
        parseOrganization(url);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(UnsupportedOrganizationError);
      expect(exitCodeOf(err)).toBe(2);
      expect((err as Error).message).toContain("Azure DevOps Services only");
      expect((err as Error).message).not.toContain("pw@");
    });
  }

  it("refuses an empty value", () => {
    expect(() => parseOrganization("  ")).toThrow(ConnectionFlagError);
  });
});
