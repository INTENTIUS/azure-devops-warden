/**
 * Pipeline names as a policy writes them, shared by the `pipelines` cycle and
 * the cycles that name a pipeline (build validation policies and pipeline
 * permissions).
 *
 * A pipeline is named by its name alone, or by its folder and name
 * (`\team\deploy`) when two pipelines share a name. A folder is written with
 * one leading backslash and none at the end; `\` is the top folder.
 */

import type { ProjectScope } from "../config/scopes.js";
import type { PipelineConfig } from "../config/types.js";

/** `ci`, `\ci` and `\ci\` are the folder `\ci`; absent or empty is the top folder `\`. */
export function normalFolder(folder: string | undefined): string {
  const trimmed = (folder ?? "").replace(/^\\+|\\+$/g, "");
  return trimmed === "" ? "\\" : `\\${trimmed}`;
}

/** `\team\deploy` is folder `\team` and name `deploy`; `deploy` carries no folder. */
export function splitPipelineRef(ref: string): { folder?: string; name: string } {
  const i = ref.lastIndexOf("\\");
  if (i < 0) return { name: ref };
  return { folder: normalFolder(ref.slice(0, i)), name: ref.slice(i + 1) };
}

/** A pipeline's folder and name as one string, `\team\deploy`, or `\deploy` at the top. */
export function fullPipelineRef(folder: string, name: string): string {
  const f = normalFolder(folder);
  return f === "\\" ? `\\${name}` : `${f}\\${name}`;
}

export interface DeclaredPipeline {
  /** The key the policy gives it. */
  key: string;
  config: PipelineConfig;
}

/**
 * The entry of the scope's `pipelines` section that `ref` (a name, or
 * `\folder\name`) names, or undefined. A reference with a folder matches an
 * entry whose folder, from its key or its `folder` field, is the same, or
 * an entry that gives no folder.
 */
export function declaredPipeline(scope: ProjectScope, ref: string): DeclaredPipeline | undefined {
  const want = splitPipelineRef(ref);
  for (const [key, config] of Object.entries(scope.config.pipelines ?? {})) {
    const k = splitPipelineRef(key);
    if (k.name.toLowerCase() !== want.name.toLowerCase()) continue;
    if (want.folder === undefined) return { key, config };
    const folder = k.folder ?? (config.folder === undefined ? undefined : normalFolder(config.folder));
    if (folder === undefined || folder.toLowerCase() === want.folder.toLowerCase()) return { key, config };
  }
  return undefined;
}
