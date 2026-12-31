// `gpu webui`: the on-demand human dashboard. Artifacts are agent-written HTML, so
// they only ever run in an opaque origin (sandbox without allow-same-origin).

import { join } from "path";

import { db, getLoad, getProgress, getSession, lastAlerts, listFeedback, listSessions } from "./db";
import { costSoFar, publicSession } from "./lifecycle";
import { localQueue, localRuns } from "./local";
import type { Session } from "./types";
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
  const since = sessionId === "local" ? (unnamedLocalWork()?.since ?? 0) : 0;
  const rows = db()
    .query<Row, [string, number, number]>("SELECT id, ts, payload_json FROM snapshots WHERE session_id = ? AND ts >= ? ORDER BY id DESC LIMIT ?")
    .all(sessionId, since, HISTORY)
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

/** What is left to say about a session that is over. */
export function ended(s: Session) {
  const outcome =
    s.status === "gone" ? "gone"
    : s.status !== "failed" ? "stopped"
    : s.provider === "local" ? "failed"
    : "never_started"; // the provider did not deliver, so there was no session
  return {
    outcome,
    runtime_sec: s.meta.start_unknown ? null : Math.max(0, (s.stopped_at! - s.created_at) / 1000),
    cost_usd: costSoFar({ ...s, status: "stopped" }),
    /** It ended some time before that was noticed, so both numbers are upper bounds. */
    at_most: s.status === "gone",
  };
}

/** A watch on plain `local` that reported this long ago is taken to be over. */
const WATCH_FRESH_MS = 10 * 60_000;

/**
 * Plain `local` is the machine, not a session. It only stands in for one while there is
 * work without a `local:<id>`: a run started by an older gpu-cli, or a watch on a job
 * that was not started with `local run`. All such work shares one id, so `since` tells
 * what belongs to the present one.
 */
function unnamedLocalWork() {
  const head = localQueue()[0];
  if (head && !getSession(`local:${head.id}`)) return { label: head.label, page: true, since: head.created_at };
  const p = getProgress("local");
  const watched = !!p && Date.now() - p.updated_at < WATCH_FRESH_MS && !((lastAlerts("local", 1)[0]?.ts ?? 0) >= p.updated_at);
  // Its page can only be a leftover from an older gpu-cli.
  return watched ? { label: "local job", page: false, since: p.started_at } : null;
}

function overview() {
  const pages = new Map(
    db().query<{ session_id: string; updated_at: number }, []>("SELECT session_id, updated_at FROM artifacts").all().map((a) => [a.session_id, a.updated_at]),
  );
  localRuns(); // marks crashed ones, so that they do not show up as active below
  const queue = localQueue();
  const more = (s: Session) => ({ page_at: pages.get(s.id) ?? null, alerts: lastAlerts(s.id, 5) });

  const all = listSessions().filter((s) => s.id !== "local");
  const active = all.filter((s) => !s.stopped_at).map((s) => ({ ...publicSession(s), ...more(s) }));
  const unnamed = unnamedLocalWork();
  if (unnamed) {
    const s = getSession("local")!;
    const { page_at, alerts } = more(s);
    const shown = publicSession(s);
    const progress = shown.progress && shown.progress.updated_at >= unnamed.since ? shown.progress : null;
    active.unshift({ ...shown, progress, label: unnamed.label, page_at: unnamed.page ? page_at : null, alerts: alerts.filter((a) => a.ts >= unnamed.since) });
  }
  const past = all
    // Local runs are many and mostly small. The ones worth keeping have a page.
    .filter((s) => s.stopped_at && (s.provider !== "local" || pages.has(s.id)))
    .map((s) => ({ id: s.id, provider: s.provider, label: s.label, gpu: s.meta.gpu ?? null, created_at: s.created_at, stopped_at: s.stopped_at, ...ended(s), ...more(s) }));
  return {
    local: { running: queue[0]?.label ?? null, waiting: Math.max(0, queue.length - 1), load: getLoad("local") },
    active,
    past,
    feedback: listFeedback(),
  };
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
      if (url.pathname === "/api/overview") return Response.json(overview());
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
