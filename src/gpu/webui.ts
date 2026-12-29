// `gpu webui`: the on-demand human dashboard. Artifacts are agent-written HTML, so
// they only ever run in an opaque origin (sandbox without allow-same-origin).

import { join } from "path";

import { db, getSession, lastAlerts, listSessions } from "./db";
import { publicSession } from "./lifecycle";
import { localState } from "./local";
import { MEDIA_DIR, MEDIA_TYPES } from "./watch-files";
import page from "./webui.html" with { type: "text" };

const HISTORY = 500;
const POLL_MS = 1000;

interface Row {
  id: number;
  ts: number;
  payload_json: string;
}

function snapshots(sessionId: string) {
  const rows = db()
    .query<Row, [string, number]>("SELECT id, ts, payload_json FROM snapshots WHERE session_id = ? ORDER BY id DESC LIMIT ?")
    .all(sessionId, HISTORY)
    .reverse();
  const history = rows.map((r) => ({ ts: r.ts, payload: JSON.parse(r.payload_json) }));
  return { lastId: rows.at(-1)?.id ?? 0, event: { type: "snapshot", latest: history.at(-1) ?? null, history } };
}

function stream(sessionId: string): Response {
  let timer: Timer;
  const body = new ReadableStream<string>({
    start(controller) {
      let sent = -1;
      let idle = 0;
      const push = () => {
        const newest =
          db().query<{ id: number | null }, [string]>("SELECT MAX(id) AS id FROM snapshots WHERE session_id = ?").get(sessionId)?.id ?? 0;
        if (newest !== sent) {
          const s = snapshots(sessionId);
          sent = s.lastId;
          idle = 0;
          controller.enqueue(`data: ${JSON.stringify(s.event)}\n\n`);
        } else if (++idle % 15 === 0) {
          controller.enqueue(": keep-alive\n\n");
        }
      };
      push();
      timer = setInterval(push, POLL_MS);
    },
    cancel: () => clearInterval(timer),
  });
  return new Response(body as any, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

function overview() {
  const updated = new Map(
    db().query<{ session_id: string; updated_at: number }, []>("SELECT session_id, updated_at FROM artifacts").all().map((a) => [a.session_id, a.updated_at]),
  );
  return listSessions()
    .map((s) => ({ ...publicSession(s), ...(s.id === "local" && { status: localState() }), artifact_at: updated.get(s.id) ?? null, alerts: lastAlerts(s.id, 5) }))
    .sort((a, b) => Number(!!a.stopped_at) - Number(!!b.stopped_at) || b.created_at - a.created_at);
}

function artifact(sessionId: string): Response {
  const row = db().query<{ html: string }, [string]>("SELECT html FROM artifacts WHERE session_id = ?").get(sessionId);
  if (!row) return new Response("No artifact", { status: 404 });
  return new Response(row.html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Also confines the page when it is opened directly rather than framed.
      "content-security-policy": "sandbox allow-scripts",
    },
  });
}

/** Files that watch scripts stored with media(). Named by content, so they never change. */
async function media(name: string): Promise<Response> {
  const type = MEDIA_TYPES[name.split(".")[1]!];
  const file = Bun.file(join(MEDIA_DIR, name));
  if (!type || !(await file.exists())) return new Response("Not found", { status: 404 });
  return new Response(file, {
    headers: { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "max-age=31536000, immutable" },
  });
}

export function serve(port: number) {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    // SSE connections are long and mostly quiet.
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      // A foreign name here means DNS rebinding: some website is reaching in.
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return new Response("Forbidden", { status: 403 });
      if (url.pathname === "/") return new Response(page as unknown as string, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/api/sessions") return Response.json(overview());
      const stored = /^\/media\/([0-9a-f]{64}\.[a-z0-9]+)$/.exec(url.pathname);
      if (stored) return media(stored[1]!);
      const m = /^\/api\/sessions\/([^/]+)\/(stream|artifact)$/.exec(url.pathname);
      if (!m) return new Response("Not found", { status: 404 });
      const id = decodeURIComponent(m[1]!);
      if (!getSession(id)) return new Response("No such session", { status: 404 });
      return m[2] === "stream" ? stream(id) : artifact(id);
    },
  });
}
