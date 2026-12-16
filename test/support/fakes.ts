/**
 * Test doubles. No test may touch the network: `installFakeDiscord` replaces global fetch with
 * an in-memory Discord REST API and throws on any other URL (NovelAI included). NovelAI is
 * replaced through the Director's injectable `complete`.
 */
import type { Completion } from "../../src/novelai";
import type { CompleteFn, Store } from "../../src/director";

export const API = "https://discord.com/api/v10";
export const GUILD_ID = "100000000000000001";
export const OWNER_ID = "200000000000000002";
export const CONTROL_ID = "300000000000000003";

export interface FakeChannel {
  id: string;
  name: string;
  /** Newest message id (what `?limit=1` returns). */
  latest?: string;
}

export interface Posted {
  channelId: string;
  token: string;
  body: { content: string; allowed_mentions?: unknown; message_reference?: unknown };
}

export interface FakeDiscord {
  channels: FakeChannel[];
  posts: Posted[];
  reactions: Array<{ channelId: string; messageId: string; emoji: string }>;
  requests: string[];
  restore(): void;
}

/** Bot user id for a token: stable and fake. */
export const botIdFor = (token: string) => `9${[...token].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1e15, 7)}`.padEnd(18, "0");

export function installFakeDiscord(channels: FakeChannel[]): FakeDiscord {
  const original = globalThis.fetch;
  const fake: FakeDiscord = { channels, posts: [], reactions: [], requests: [], restore: () => (globalThis.fetch = original) };
  let nextMessageId = 500000000000000000n;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (!url.href.startsWith(API)) throw new Error(`Unexpected network call in a test: ${method} ${url.href}`);
    const path = url.pathname.replace("/api/v10", "");
    const token = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "").replace(/^Bot /, "");
    fake.requests.push(`${method} ${path}${url.search}`);

    if (method === "GET" && path === `/guilds/${GUILD_ID}/channels`) {
      return json(fake.channels.map((c) => ({ id: c.id, name: c.name, type: 0, topic: null })));
    }
    if (method === "GET" && path === `/guilds/${GUILD_ID}/members/${OWNER_ID}`) {
      return json({ nick: null, user: { username: "owner", global_name: "Owner" } });
    }
    if (method === "GET" && path === "/users/@me") return json({ id: botIdFor(token) });
    let m = /^\/channels\/(\d+)\/messages$/.exec(path);
    if (m && method === "GET") {
      const ch = fake.channels.find((c) => c.id === m![1]);
      if (url.searchParams.get("limit") === "1") return json(ch?.latest ? [{ id: ch.latest }] : []);
      return json([]);
    }
    if (m && method === "POST") {
      const id = String(nextMessageId++);
      fake.posts.push({ channelId: m[1], token, body: JSON.parse(String(init?.body)) });
      return json({ id });
    }
    if (/^\/channels\/\d+\/typing$/.test(path) && method === "POST") return new Response(null, { status: 204 });
    m = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(path);
    if (m && method === "PUT") {
      fake.reactions.push({ channelId: m[1], messageId: m[2], emoji: decodeURIComponent(m[3]) });
      return new Response(null, { status: 204 });
    }
    return json({ message: `fake Discord: no route for ${method} ${path}` }, 404);
  };
  return fake;
}

export class MemoryStore implements Store {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : structuredClone(v as T);
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
}

/** Mock NovelAI. Records every call and fails the test if two calls ever overlap. */
export function mockNovelAi(reply: (prompt: string) => string | Promise<string> = () => "sounds good to me.") {
  const calls: Array<{ prompt: string; stop: string[]; maxTokens: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const complete: CompleteFn = async (_token, prompt, stop, maxTokens): Promise<Completion> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      calls.push({ prompt, stop, maxTokens });
      return { text: await reply(prompt), truncated: false };
    } finally {
      inFlight--;
    }
  };
  return { complete, calls, maxInFlight: () => maxInFlight };
}
