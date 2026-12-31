// Cross-provider logic: offers, acquire with fallback, session list, quota.

import { colab, colabAcquire, colabLookup, colabRuntimes, colabSession, colabSpecs, colabTier, colabUnits, hardware, specId, USD_PER_UNIT } from "./colab";
import { getLoad, getProgress, getSession, listSessions, markStopped, saveSession } from "./db";
import { asGpuError, GpuError, message, usage } from "./errors";
import { isRunId, local, localGpus, localQueue, localRuns } from "./local";
import type { AcquireOptions, Offer, Provider, ProviderName, Session } from "./types";
import { vast, vastAcquire, vastCredit, vastInstances, vastLookup, vastOffers, vastSession } from "./vast";

export const providers: Record<ProviderName, Provider> = { vast, colab, local };

export function parseId(id: string): { provider: "vast" | "colab"; ref: string } {
  const m = /^(vast):(\d+)$/.exec(id) ?? /^(colab):([a-z0-9-]+)$/.exec(id);
  if (!m) throw usage(`Bad id "${id}"; expected vast:<number> or colab:<name>.`);
  return { provider: m[1] as "vast" | "colab", ref: m[2]! };
}

/** Finds a session, adopting runtimes that were created outside this CLI. */
export async function requireSession(id: string): Promise<Session> {
  if (id === "local" || isRunId(id)) {
    const s = getSession(id);
    if (!s) throw new GpuError("NOT_FOUND", `No local run ${id}. See \`gpu sessions\`.`);
    return s;
  }
  const { provider, ref } = parseId(id);
  const known = getSession(id);
  if (known && known.status === "running") return known;
  const remote = provider === "vast" ? await vastLookup(ref) : await colabLookup(ref);
  const found = remote && !known ? adopted(remote) : remote;
  if (!found) {
    if (known && !known.stopped_at) markStopped(id, "gone");
    throw new GpuError("NOT_FOUND", `No live session ${id}. See \`gpu sessions\`.`);
  }
  if (found.status !== "running") throw new GpuError("UNAVAILABLE", `${id} is not running yet (${found.status}).`);
  const s: Session = { ...found, label: known?.label ?? found.label, meta: { ...known?.meta, ...found.meta }, created_at: known?.created_at ?? found.created_at };
  saveSession(s);
  return s;
}

/** What a session list or a watch script may see: no connection secrets. */
export function publicSession(s: Session) {
  const { conn, meta, ...rest } = s;
  const { request_id, start_unknown, ...shown } = meta;
  return { ...rest, ...(conn.host && { ssh: { host: conn.host, port: conn.port } }), meta: shown, cost_usd: costSoFar(s), progress: getProgress(s.id), load: getLoad(s.id) };
}

/** Rent only: hourly price times lifetime. Null when either is not known. */
export function costSoFar(s: Session, now = Date.now()): number | null {
  if (s.provider === "local") return 0;
  // "gone" sessions ended at some point before `stopped_at`, when it was noticed.
  if (s.meta.dph_total == null || s.meta.start_unknown || s.status === "gone") return null;
  return s.meta.dph_total * Math.max(0, ((s.stopped_at ?? now) - s.created_at) / 3600_000);
}

/** Colab does not say when a runtime started, so one made elsewhere has no known cost. */
const adopted = (s: Session): Session => (s.provider === "colab" ? { ...s, meta: { ...s.meta, start_unknown: true } } : s);

export interface ProviderFailure {
  provider: ProviderName;
  code: string;
  message: string;
}
const failure = (provider: ProviderName, e: unknown): ProviderFailure => ({ provider, code: asGpuError(e).code, message: message(e) });

// ─── Offers ────────────────────────────────────────────────────────────────

const TIERS = {
  // MiB bounds. Cards report a little less than their nominal size; 22.4 GB
  // keeps the L4 and A10 in `balanced` and leaves modded 22 GB cards out.
  budget: [11.5 * 1024, 17 * 1024],
  balanced: [22.4 * 1024, 26 * 1024],
  fast: [39 * 1024, Infinity],
} as const;
export type Tier = keyof typeof TIERS;
export const TIER_NAMES = Object.keys(TIERS) as Tier[];

const tierOf = (mib: number): Tier | null => TIER_NAMES.find((t) => mib >= TIERS[t][0] && mib <= TIERS[t][1]) ?? null;

export const OFFER_PROVIDERS = ["vast", "colab"] as const;

export interface OfferQuery {
  /** Ask only this one; all of them without it. */
  provider?: (typeof OFFER_PROVIDERS)[number];
  vram?: number;
  tier?: Tier;
  disk: number;
  minDown?: number;
  maxDph?: number;
  hours?: number;
}

/** 22.5 GB cards are sold as 24 GB, 15 GB as 16 GB. */
const VRAM_SLACK = 0.93;

/**
 * Expected cost per hour, lower is better: price, raised by the chance of losing
 * the machine before the job is done. That risk grows with the job's length.
 */
export function rankScore(o: Pick<Offer, "dph_total" | "preemptible" | "reliability" | "max_hours">, hours = 1): number | null {
  if (o.dph_total === null) return null;
  const risk = (1 - (o.reliability ?? 0.99)) * hours + (o.preemptible ? 0.15 * hours : 0);
  const tooLong = o.max_hours !== null && hours > o.max_hours;
  return o.dph_total * (1 + risk) * (tooLong ? 10 : 1);
}

export async function findOffers(q: OfferQuery): Promise<{ offers: Offer[]; errors: ProviderFailure[] }> {
  const [lo, hi] = q.tier ? TIERS[q.tier] : [0, Infinity];
  const min = Math.max(lo, (q.vram ?? 0) * 1024 * VRAM_SLACK);
  const errors: ProviderFailure[] = [];
  const attempt = (p: ProviderName, f: () => Promise<Offer[]>) =>
    f().catch((e) => {
      errors.push(failure(p, e));
      return [];
    });
  const sources = { vast: fromVast, colab: fromColab };
  const asked = OFFER_PROVIDERS.filter((p) => !q.provider || p === q.provider);
  const offers = (await Promise.all(asked.map((p) => attempt(p, () => sources[p](q, min, hi))))).flat();
  // An empty list because nobody answered is a failure, not "no offers".
  if (errors.length === asked.length) {
    const text = asked.length === 1 ? errors[0]!.message : "No provider answered.";
    throw new GpuError(errors.every((e) => e.code === "AUTH") ? "AUTH" : "PROVIDER", text, { errors });
  }
  for (const o of offers) {
    o.rank_score = rankScore(o, q.hours);
    if (q.hours !== undefined) {
      if (o.dph_total !== null) o.est_cost_usd = o.dph_total * q.hours;
      if (o.max_hours !== null && q.hours > o.max_hours) o.warnings.push(`runtime ends after at most ~${Math.floor(o.max_hours)} h`);
      if (o.est_hours !== null && q.hours > o.est_hours) o.warnings.push("current funds run out before --estimated-hours");
    }
  }
  const unaffordable = (o: Offer) => Number(o.est_hours !== null && o.est_hours < (q.hours ?? 0));
  offers.sort((a, b) => unaffordable(a) - unaffordable(b) || (a.rank_score ?? Infinity) - (b.rank_score ?? Infinity));
  return { offers, errors };
}

async function fromVast(q: OfferQuery, min: number, hi: number): Promise<Offer[]> {
  const [found, credit, instances] = await Promise.all([
    vastOffers(
      {
        gpu_ram: { gte: Math.floor(min), ...(hi !== Infinity && { lte: hi }) },
        ...(q.minDown && { inet_down: { gte: q.minDown } }),
        ...(q.maxDph && { dph_total: { lte: q.maxDph } }),
        ...(q.hours && { duration: { gte: q.hours * 3600 } }),
      },
      q.disk,
    ),
    vastCredit(),
    vastInstances(),
  ]);
  const burning = instances.reduce((sum, i) => sum + (i.dph_total ?? 0), 0);
  return found.map((o) => ({
    id: `vast:${o.id}`,
    provider: "vast",
    gpu: o.gpu_name,
    vram_gb: Math.round(o.gpu_ram / 1024),
    tier: tierOf(o.gpu_ram),
    dph_total: o.dph_total,
    burn: { rate: o.dph_total, unit: "usd", estimated: false },
    est_hours: credit / (o.dph_total + burning),
    est_cost_usd: null,
    preemptible: false,
    max_hours: o.duration ? o.duration / 3600 : null,
    reliability: o.reliability2,
    disk_gb: Math.floor(o.disk_space),
    inet_down_mbps: Math.round(o.inet_down),
    location: o.geolocation,
    warnings: [],
    rank_score: null,
  }));
}

async function fromColab(q: OfferQuery, min: number, hi: number): Promise<Offer[]> {
  const [specs, units, tier] = await Promise.all([colabSpecs(), colabUnits(), colabTier()]);
  const maxHours = tier === "pro_plus" ? 24 : 12;
  return specs.flatMap(({ key, eligible }): Offer[] => {
    if (key.variant !== "VARIANT_GPU" || eligible === false) return [];
    const hw = hardware(key);
    // Nominal sizes here, so the slack does not apply; an unknown card cannot be matched.
    if (!hw || hw.vram * 1024 < min || hw.vram * 1024 > hi) return [];
    const dph = hw.units === null ? null : hw.units * USD_PER_UNIT;
    if (q.maxDph !== undefined && (dph === null || dph > q.maxDph)) return [];
    return [
      {
        id: `colab:${specId(key)}`,
        provider: "colab",
        gpu: key.accelerator,
        vram_gb: hw.vram,
        tier: tierOf(hw.vram * 1024),
        dph_total: dph,
        burn: { rate: hw.units, unit: "compute_units", estimated: true },
        est_hours: units && hw.units !== null ? units.balance / (hw.units + units.burn) : null,
        est_cost_usd: null,
        preemptible: true,
        max_hours: maxHours,
        reliability: null,
        disk_gb: null,
        inet_down_mbps: null,
        location: null,
        warnings: [
          "burn rate is an estimate; Colab does not publish it",
          ...(q.minDown ? ["Colab does not report bandwidth, so --min-down was not checked"] : []),
        ],
        rank_score: null,
      },
    ];
  });
}

// ─── Acquire ───────────────────────────────────────────────────────────────

export interface AcquireRequest {
  offers: string[];
  name: string;
  disk: number;
  image?: string;
  waitSec: number;
  signal: AbortSignal;
  log: (msg: string) => void;
}

export async function acquire(r: AcquireRequest) {
  const targets = r.offers.map((id) => ({ id, ...parseId(id) }));
  const attempts: { offer: string; code: string; message: string; leaked?: string }[] = [];
  for (const t of targets) {
    r.log(`acquiring ${t.id}`);
    let created: Session | undefined;
    const opts: AcquireOptions = {
      name: r.name,
      diskGb: r.disk,
      image: r.image,
      deadline: Date.now() + r.waitSec * 1000,
      signal: r.signal,
      log: r.log,
      // Recorded before it is reachable: a killed CLI must not hide a paid machine.
      onCreated: (s) => saveSession((created = s)),
    };
    try {
      const s = await (t.provider === "vast" ? vastAcquire : colabAcquire)(t.ref, opts);
      saveSession(s);
      const warnings = t.provider === "colab" && r.image ? ["--image has no effect on Colab"] : [];
      return { session: publicSession(s), attempts, warnings };
    } catch (e) {
      const attempt: (typeof attempts)[number] = { offer: t.id, code: asGpuError(e).code, message: message(e) };
      if (created) {
        try {
          await providers[created.provider].stop(created);
          markStopped(created.id, "failed");
        } catch (stopError) {
          attempt.leaked = created.id;
          r.log(`WARNING: could not destroy ${created.id} (${message(stopError)}); it may still cost money. Run: gpu stop ${created.id}`);
        }
      }
      attempts.push(attempt);
      if (r.signal.aborted) {
        const text = attempt.leaked ? `Interrupted, but ${attempt.leaked} is still running.` : "Interrupted; nothing was kept.";
        throw new GpuError("FAILED", text, { attempts });
      }
      r.log(`${t.id} failed: ${attempt.message}`);
    }
  }
  const codes = new Set(attempts.map((a) => a.code));
  const code = codes.size === 1 ? asCode([...codes][0]!) : "UNAVAILABLE";
  throw new GpuError(code, attempts.length === 1 ? attempts[0]!.message : `All ${attempts.length} offers failed.`, { attempts });
}

const asCode = (c: string) => (c === "NOT_FOUND" ? "UNAVAILABLE" : c) as GpuError["code"];

export async function stopSession(id: string) {
  if (id === "local" || isRunId(id)) return local.stop(await requireSession(id));
  const { provider } = parseId(id);
  const s = getSession(id) ?? { id, provider, label: null, status: "unknown", conn: {}, meta: {}, created_at: Date.now(), stopped_at: null };
  await providers[provider].stop(s);
  markStopped(id);
}

// ─── Sessions ──────────────────────────────────────────────────────────────

/** Live sessions, reconciled with what the providers really run. */
export async function sessions() {
  const errors: ProviderFailure[] = [];
  const known = listSessions().filter((s) => !s.stopped_at && s.provider !== "local");
  const live: (ReturnType<typeof publicSession> & { tracked: boolean; verified: boolean })[] = [];

  await Promise.all(
    (["vast", "colab"] as const).map(async (provider) => {
      const mine = known.filter((s) => s.provider === provider);
      try {
        const remote = provider === "vast" ? (await vastInstances()).map(vastSession) : (await colabRuntimes()).map(colabSession);
        for (const r of remote) {
          const k = mine.find((s) => s.id === r.id);
          live.push({
            ...publicSession(k ? { ...k, status: provider === "vast" ? r.status : k.status, meta: { ...k.meta, ...r.meta } } : adopted(r)),
            tracked: !!k,
            verified: true,
          });
        }
        for (const s of mine) {
          if (remote.some((r) => r.id === s.id)) continue;
          // Still being acquired by another process; the provider may not list it yet.
          if (s.status === "provisioning" && Date.now() - s.created_at < 3600_000) live.push({ ...publicSession(s), tracked: true, verified: false });
          else markStopped(s.id, "gone");
        }
      } catch (e) {
        // Not logged in and nothing recorded: that provider is simply not in use.
        if (mine.length || asGpuError(e).code !== "AUTH") errors.push(failure(provider, e));
        live.push(...mine.map((s) => ({ ...publicSession(s), tracked: true, verified: false })));
      }
    }),
  );
  const localSession = { ...publicSession(getSession("local")!), queue: localQueue(), tracked: true, verified: true };
  const runs = localRuns().map((s) => ({ ...publicSession(s), tracked: true, verified: true }));
  return { sessions: [localSession, ...runs, ...live], errors };
}

// ─── Quota ─────────────────────────────────────────────────────────────────

const orError = async <T extends object>(provider: ProviderName, f: () => Promise<T>) =>
  f().catch((e) => ({ error: failure(provider, e) }));

export async function quota() {
  const runway = (funds: number, burn: number) => (burn > 0 ? funds / burn : null);
  const [v, c, l] = await Promise.all([
    orError("vast", async () => {
      const [credit, instances] = await Promise.all([vastCredit(), vastInstances()]);
      const burn = instances.reduce((sum, i) => sum + (i.dph_total ?? 0), 0);
      return { credit_usd: credit, burn_usd_per_hour: burn, runway_hours: runway(credit, burn), instances: instances.length };
    }),
    orError("colab", async () => {
      // The balance does not need the API login, so report it even without one.
      const [units, rest] = await Promise.all([
        colabUnits(),
        orError("colab", async () => {
          const [tier, specs, runtimes] = await Promise.all([colabTier(), colabSpecs(), colabRuntimes()]);
          return { tier, eligible_specs: specs.filter((s) => s.eligible !== false).map((s) => specId(s.key)), runtimes: runtimes.length };
        }),
      ]);
      return {
        compute_units: units?.balance ?? null,
        burn_units_per_hour: units?.burn ?? null,
        runway_hours: units && runway(units.balance, units.burn),
        ...rest,
      };
    }),
    orError("local", async () => {
      const queue = localQueue();
      // On Windows WDDM, opening the GPU here while a job runs can fail the job's
      // own allocations (a raw cudaErrorMemoryAllocation far below capacity).
      const busy = process.platform === "win32" && queue.length > 0;
      return {
        gpus: busy ? [] : await localGpus(),
        queue_length: queue.length,
        burn_usd_per_hour: 0,
        ...(busy && { gpus_skipped: "local job is running" }),
      };
    }),
  ]);
  return { vast: v, colab: c, local: l };
}
