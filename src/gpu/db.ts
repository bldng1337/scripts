// All persistent state: ~/.local/share/gpu-cli/{state.db,feedback.jsonl}.

import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";

import type { GpuStat, Session } from "./types";

/** GPU_CLI_HOME relocates the state directory (used by the tests). */
export const STATE_DIR = process.env.GPU_CLI_HOME || join(homedir(), ".local", "share", "gpu-cli");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, provider TEXT, label TEXT, status TEXT, conn_json TEXT, meta_json TEXT, created_at INTEGER, stopped_at INTEGER);
CREATE TABLE IF NOT EXISTS watch_configs (session_id TEXT PRIMARY KEY, interval_ms INTEGER, probe_cmd TEXT, script_source TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS watch_memory (session_id TEXT PRIMARY KEY, json TEXT);
CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts INTEGER, message TEXT, data_json TEXT);
CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts INTEGER, payload_json TEXT);
CREATE TABLE IF NOT EXISTS progress (session_id TEXT PRIMARY KEY, done REAL, total REAL, status TEXT, start_done REAL, started_at INTEGER, changed_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS gpu_load (session_id TEXT PRIMARY KEY, ts INTEGER, gpus_json TEXT);
CREATE TABLE IF NOT EXISTS downloads (session_id TEXT, remote TEXT, local TEXT, path TEXT, version TEXT, PRIMARY KEY (session_id, remote, local));
CREATE TABLE IF NOT EXISTS artifacts (session_id TEXT PRIMARY KEY, html TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS local_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, label TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, kind TEXT, session_id TEXT, cmd TEXT, message TEXT);
CREATE INDEX IF NOT EXISTS snapshots_session ON snapshots (session_id, id);
CREATE INDEX IF NOT EXISTS alerts_session ON alerts (session_id, id);
`;

let instance: Database | undefined;

export function db(): Database {
  if (instance) return instance;
  // conn_json holds short-lived runtime tokens, so keep the directory private.
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const path = join(STATE_DIR, "state.db");
  const d = new Database(path, { create: true, strict: true });
  // busy_timeout first: switching to WAL itself takes a lock.
  d.exec("PRAGMA busy_timeout = 10000");
  d.exec("PRAGMA journal_mode = WAL");
  d.exec(SCHEMA);
  d.query(
    "INSERT OR IGNORE INTO sessions VALUES ('local', 'local', 'local GPU', 'running', '{}', '{}', ?, NULL)",
  ).run(Date.now());
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return (instance = d);
}

interface SessionRow {
  id: string;
  provider: Session["provider"];
  label: string | null;
  status: string;
  conn_json: string;
  meta_json: string;
  created_at: number;
  stopped_at: number | null;
}

const toSession = ({ conn_json, meta_json, ...r }: SessionRow): Session => ({
  ...r,
  conn: JSON.parse(conn_json || "{}"),
  meta: JSON.parse(meta_json || "{}"),
});

export function getSession(id: string): Session | null {
  const row = db().query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
  return row && toSession(row);
}

export function listSessions(): Session[] {
  return db().query<SessionRow, []>("SELECT * FROM sessions ORDER BY created_at DESC").all().map(toSession);
}

export function saveSession(s: Session) {
  db()
    .query("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(s.id, s.provider, s.label, s.status, JSON.stringify(s.conn), JSON.stringify(s.meta), s.created_at, s.stopped_at);
}

export function markStopped(id: string, status = "stopped") {
  db()
    .query("UPDATE sessions SET status = ?, stopped_at = COALESCE(stopped_at, ?), conn_json = '{}' WHERE id = ?")
    .run(status, Date.now(), id);
}

/** The HTML page the web UI shows for a session. */
export function savePage(sessionId: string, html: string) {
  db().query("INSERT OR REPLACE INTO artifacts VALUES (?, ?, ?)").run(sessionId, html, Date.now());
}

export interface Feedback {
  id: number;
  ts: number;
  kind: string;
  session_id: string | null;
  cmd: string | null;
  message: string;
}

/** Most recent first. */
export function listFeedback(limit = 200): Feedback[] {
  return db().query<Feedback, [number]>("SELECT * FROM feedback ORDER BY id DESC LIMIT ?").all(limit);
}

/** What a watch script keeps from one tick to the next, also across --repeat. */
export function setMemory(sessionId: string, value: unknown) {
  db().query("INSERT OR REPLACE INTO watch_memory VALUES (?, ?)").run(sessionId, JSON.stringify(value ?? {}));
}

export function getMemory(sessionId: string): unknown {
  const row = db().query<{ json: string }, [string]>("SELECT json FROM watch_memory WHERE session_id = ?").get(sessionId);
  return row ? JSON.parse(row.json) : {};
}

export function clearMemory(sessionId: string) {
  db().query("DELETE FROM watch_memory WHERE session_id = ?").run(sessionId);
}

export interface Alert {
  ts: number;
  message: string;
  data: unknown;
}

/** Most recent first. */
export function lastAlerts(sessionId: string, limit = 20): Alert[] {
  return db()
    .query<{ ts: number; message: string; data_json: string | null }, [string, number]>(
      "SELECT ts, message, data_json FROM alerts WHERE session_id = ? ORDER BY id DESC LIMIT ?",
    )
    .all(sessionId, limit)
    .map((a) => ({ ts: a.ts, message: a.message, data: a.data_json ? JSON.parse(a.data_json) : null }));
}

interface ProgressRow {
  done: number | null;
  total: number | null;
  status: string | null;
  /** Where and when the current run was first seen: the baseline for the ETA. */
  start_done: number | null;
  started_at: number;
  /** When `done` last moved, as opposed to when it was last reported. */
  changed_at: number;
  updated_at: number;
}

const progressRow = (id: string) => db().query<ProgressRow, [string]>("SELECT * FROM progress WHERE session_id = ?").get(id);

/** Fields left out keep their value. */
export function setProgress(sessionId: string, set: { done?: number; total?: number; status?: string }) {
  const now = Date.now();
  const old = progressRow(sessionId);
  const done = set.done ?? old?.done ?? null;
  const total = set.total ?? old?.total ?? null;
  // A new total or a step backwards means another run or phase has begun.
  const same = !!old && old.total === total && (done ?? 0) >= (old.done ?? 0);
  db()
    .query("INSERT OR REPLACE INTO progress VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      sessionId,
      done,
      total,
      set.status ?? old?.status ?? null,
      same ? old.start_done : done,
      same ? old.started_at : now,
      same && old.done === done ? old.changed_at : now,
      now,
    );
}

export function clearProgress(sessionId: string) {
  db().query("DELETE FROM progress WHERE session_id = ?").run(sessionId);
}

export function getProgress(sessionId: string) {
  const p = progressRow(sessionId);
  if (!p) return null;
  let eta_sec: number | null = null;
  if (p.done !== null && p.total !== null && p.done < p.total && p.done > p.start_done!) {
    const msPerUnit = (p.changed_at - p.started_at) / (p.done - p.start_done!);
    const left = (p.total - p.done) * msPerUnit - (Date.now() - p.changed_at);
    // Overdue means the run has stalled or slowed down: better no ETA than a wrong one.
    if (left > 0) eta_sec = Math.round(left / 1000);
  }
  return { done: p.done, total: p.total, status: p.status, eta_sec, started_at: p.started_at, changed_at: p.changed_at, updated_at: p.updated_at };
}

export function setLoad(sessionId: string, gpus: GpuStat[]) {
  db().query("INSERT OR REPLACE INTO gpu_load VALUES (?, ?, ?)").run(sessionId, Date.now(), JSON.stringify(gpus));
}

/** The latest reading a watch took, with its age left to the reader to judge. */
export function getLoad(sessionId: string): { ts: number; gpus: GpuStat[] } | null {
  const row = db().query<{ ts: number; gpus_json: string }, [string]>("SELECT ts, gpus_json FROM gpu_load WHERE session_id = ?").get(sessionId);
  return row && { ts: row.ts, gpus: JSON.parse(row.gpus_json) };
}
