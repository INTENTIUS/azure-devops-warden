/**
 * A token held so that it cannot leak by accident. `String(secret)`,
 * `JSON.stringify` and `console.log` all print `[redacted]`; only `reveal()`
 * gives the value, and the client calls it once per request to build the
 * Authorization header.
 */

import { inspect } from "node:util";

const REDACTED = "[redacted]";

export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return REDACTED;
  }
  toJSON(): string {
    return REDACTED;
  }
  [inspect.custom](): string {
    return REDACTED;
  }
}

/** Replace every occurrence of each secret value in `text` with `[redacted]`. Empty values are skipped. */
export function redact(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) {
    if (v.length > 0) out = out.split(v).join(REDACTED);
  }
  return out;
}
