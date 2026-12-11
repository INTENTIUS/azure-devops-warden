/**
 * Where a policy field was written.
 *
 * When a `.ts` policy is folded, `@intentius/tsad-reference` reports, for every
 * leaf of the folded value, which writer produced it: the policy itself
 * (`direct`), a parameter of a project function such as a preset
 * (`composite-parameter`), a literal in that function's body
 * (`composite-literal`), or nothing it can name (`unknown`). This module holds
 * those types, builds policy paths, looks a path up and prints the answer, so a
 * drifted field can point at the argument or line to edit.
 *
 * A YAML or JSON policy, or a `.ts` policy loaded in `run` mode, has no
 * provenance.
 */

/** A position in the policy source, 1-based. `file` is relative to the working directory. */
export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

/**
 * What produced one field of a folded policy. The same shape as the
 * reference implementation's `FoldFieldOrigin`, restated here so the public
 * types do not depend on the evaluator's.
 */
export type FieldOrigin =
  | { kind: "direct" }
  | {
      kind: "composite-parameter";
      composite: string;
      instance?: string;
      parameters: string[];
      call?: SourceLocation;
      arguments?: Record<string, SourceLocation>;
    }
  | {
      kind: "composite-literal";
      composite: string;
      instance?: string;
      call?: SourceLocation;
      literal?: SourceLocation;
    }
  | { kind: "unknown"; reason: string };

/** Every leaf of the policy, by accessor path from the policy root (`orgs.acme.projects.Platform.previously`), to its origin. */
export interface PolicyProvenance {
  paths: Record<string, FieldOrigin>;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A path segment the way the reference writes it: `.key`, `["key"]`, or `[n]`. */
export function seg(key: string | number): string {
  if (typeof key === "number") return `[${key}]`;
  return IDENT.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

/** The path of a field from the policy root: `policyPath("orgs", "acme", "projects", "My App")` is `orgs.acme.projects["My App"]`. */
export function policyPath(...keys: Array<string | number>): string {
  return keys.map(seg).join("").replace(/^\./, "");
}

/**
 * The origins of the value at `path`. The reference reports leaves only, so a
 * scalar field is an exact hit; a list field is the distinct origins of its
 * elements; a path under a reported leaf takes that leaf's.
 */
export function originAt(prov: PolicyProvenance, path: string): FieldOrigin[] {
  const exact = prov.paths[path];
  if (exact) return [exact];

  const seen = new Set<string>();
  const below: FieldOrigin[] = [];
  for (const [p, o] of Object.entries(prov.paths)) {
    if (p.startsWith(`${path}.`) || p.startsWith(`${path}[`)) {
      const id = JSON.stringify(o);
      if (!seen.has(id)) {
        seen.add(id);
        below.push(o);
      }
    }
  }
  if (below.length > 0) return below;

  // Nearest reported ancestor: strip one trailing segment at a time.
  let at = path;
  for (;;) {
    const m = /(\.[A-Za-z_$][A-Za-z0-9_$]*|\[\d+\]|\["(?:[^"\\]|\\.)*"\])$/.exec(at);
    if (!m || m.index === 0) return [];
    at = at.slice(0, m.index);
    const o = prov.paths[at];
    if (o) return [o];
  }
}

const loc = (at: SourceLocation): string => `${at.file}:${at.line}:${at.column}`;

/** One origin as a plan prints it after `<- `. */
export function formatOrigin(o: FieldOrigin): string {
  switch (o.kind) {
    case "direct":
      return "direct";
    case "composite-parameter": {
      const parts = o.parameters.map((p) => {
        const at = o.arguments?.[p];
        if (at) return `argument ${p} at ${loc(at)}`;
        return `parameter ${p} (default applied)${o.call ? `, called at ${loc(o.call)}` : ""}`;
      });
      return `${o.composite}(...) ${parts.join(", ")}`;
    }
    case "composite-literal": {
      const lit = o.literal ? ` at ${loc(o.literal)}` : "";
      const call = o.call ? `, called at ${loc(o.call)}` : "";
      return `${o.composite}(...) sets it in its body${lit}${call}`;
    }
    case "unknown":
      return `unknown (${o.reason})`;
  }
}

/** The text after `<- ` for a field: every distinct origin, or `unknown (not reported)` when the fold named none. */
export function formatOrigins(origins: FieldOrigin[]): string {
  if (origins.length === 0) return "unknown (not reported)";
  return origins.map(formatOrigin).join("; ");
}
