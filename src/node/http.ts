/**
 * Control routes for the self-hosted Director, bound to 127.0.0.1 only (docs/decisions/0003).
 * These routes need Bearer TRIGGER_SECRET auth:
 *
 *   POST /trigger[?channel=name]   GET /status   POST /pause   POST /resume
 *   POST /reset                    POST /rebaseline
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface ControlRoutes {
  trigger(channel?: string): Promise<string>;
  status(): Promise<Record<string, unknown>>;
  pause(): Promise<string>;
  resume(): Promise<string>;
  reset(): Promise<string>;
  rebaseline(): Promise<string>;
}

export const CONTROL_HOST = "127.0.0.1";

function authorized(req: IncomingMessage, secret: string): boolean {
  if (!secret) return false;
  const given = Buffer.from(req.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${secret}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function createControlServer(routes: ControlRoutes, secret: string): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${CONTROL_HOST}`);
    const route = `${req.method} ${url.pathname}`;
    const handlers: Record<string, () => Promise<[number, string | Record<string, unknown>]>> = {
      "POST /trigger": async () => [202, await routes.trigger(url.searchParams.get("channel") ?? undefined)],
      "GET /status": async () => [200, await routes.status()],
      "POST /pause": async () => [200, await routes.pause()],
      "POST /resume": async () => [200, await routes.resume()],
      "POST /reset": async () => [200, await routes.reset()],
      "POST /rebaseline": async () => [200, await routes.rebaseline()]
    };
    const send = (status: number, body: string | Record<string, unknown>) => {
      const json = typeof body !== "string";
      res.writeHead(status, { "Content-Type": json ? "application/json" : "text/plain; charset=utf-8" });
      res.end(json ? JSON.stringify(body) : `${body}\n`);
    };
    req.resume(); // no request bodies are used; drain them
    const handler = handlers[route];
    if (!handler) return send(200, "groupchat online");
    if (!authorized(req, secret)) return send(401, "Unauthorized");
    handler().then(
      ([status, body]) => send(status, body),
      (err: unknown) => {
        console.error(`${route} failed: ${err instanceof Error ? err.stack : err}`);
        send(500, `Failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    );
  });
}
