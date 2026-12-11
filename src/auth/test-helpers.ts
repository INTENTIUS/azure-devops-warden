/**
 * Test helpers for the client: a recording fetch and a fake clock. Not part
 * of the published surface; only test files import this.
 */

import type { Clock } from "./client.js";

export interface Recorded {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** A fetch that records each call and answers from `handler`; a handler that throws is a network error. */
export function recordingFetch(handler: (rec: Recorded, index: number) => FakeReply) {
  const calls: Recorded[] = [];
  const fn = (async (input: string | URL, init: RequestInit = {}) => {
    const rec: Recorded = {
      url: new URL(String(input)),
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body as string | undefined,
    };
    calls.push(rec);
    const reply = handler(rec, calls.length - 1);
    const status = reply.status ?? 200;
    const text = reply.body === undefined ? null : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(status === 204 ? null : text, { status, headers: reply.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/** A clock whose sleep returns at once and moves time forward, recording each wait. */
export function fakeClock(start = 1_000_000): Clock & { sleeps: number[] } {
  let now = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => now,
    async sleep(ms: number) {
      sleeps.push(ms);
      now += ms;
    },
  };
}
