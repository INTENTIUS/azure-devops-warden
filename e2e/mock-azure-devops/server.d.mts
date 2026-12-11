/** Types for the mock, so TypeScript tests can import server.mjs. */

export interface RepoSeed {
  defaultBranch?: string | null;
  isDisabled?: boolean;
  size?: number;
}
export interface ProjectSeed {
  description?: string;
  visibility?: "private" | "public";
  state?: string;
  repos?: Record<string, RepoSeed>;
  /** Environments and their checks, for the environments area. */
  environments?: Record<string, { description?: string; checks?: { type: string | { id: string; name: string }; settings?: Record<string, unknown>; timeout?: number }[] }>;
  /** Pools the project has a queue on, besides those autoProvision gives it. */
  queues?: string[];
  /** Build definitions, for the buildDefinitions area. */
  pipelines?: { name: string; path?: string }[];
  /** Policy configurations, for the policies area: the type by display name, a scope entry's repository by name. */
  policies?: {
    type: string;
    scope?: { repo?: string; refName?: string; matchKind?: string }[];
    settings?: Record<string, unknown>;
    isEnabled?: boolean;
    isBlocking?: boolean;
    isEnterpriseManaged?: boolean;
    isDeleted?: boolean;
  }[];
}
export interface MockSeed {
  orgs: Record<string, { projects?: Record<string, ProjectSeed> } & Record<string, unknown>>;
}

export interface LogEntry {
  method: string;
  path: string;
  query: Record<string, string>;
  apiVersion?: string;
  auth: "bearer" | "basic" | "none" | "other";
  area?: string;
  status?: number;
  body?: unknown;
}

export interface NextReply {
  status?: number;
  retryAfter?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Answer with an HTML sign-in page (status 203 unless given). */
  signIn?: boolean;
  /** How many matching requests get this answer. Default 1. */
  count?: number;
  /** Only a request with this method. */
  method?: string;
  /** Only a request whose path contains this. */
  path?: string;
}

export interface MockChange {
  area: string;
  org: string;
  [key: string]: unknown;
}

export interface MockControl {
  reset(seed?: MockSeed): Promise<unknown>;
  seed(seed: MockSeed): Promise<unknown>;
  change(change: MockChange): Promise<unknown>;
  next(reply: NextReply): Promise<unknown>;
  paginate(area: string, pageSize: number): Promise<unknown>;
  log(): Promise<LogEntry[]>;
  clearLog(): Promise<unknown>;
}

export interface RunningMock {
  url: string;
  port: number;
  tokens: { bearer: string; pat: string };
  control: MockControl;
  close(): Promise<void>;
}

export interface MockOptions {
  port?: number;
  seed?: MockSeed;
  tokens?: Partial<{ bearer: string; pat: string }>;
  versions?: Record<string, string>;
  areas?: unknown[];
}

export const MOCK_TOKENS: { bearer: string; pat: string };
export const DEFAULT_SEED: MockSeed;
export function startMock(options?: MockOptions): Promise<RunningMock>;
export function createMock(options?: MockOptions): { handle(req: unknown, res: unknown): Promise<void>; reset(seed?: MockSeed): void; state(): unknown };
