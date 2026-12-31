export type ProviderName = "vast" | "colab" | "local";

export interface VastConn {
  host: string;
  port: number;
}
export interface ColabConn {
  url: string;
  token: string;
  /** Epoch ms at which `token` stops working. */
  expires_at: number;
}

export interface Session {
  id: string;
  provider: ProviderName;
  label: string | null;
  status: string;
  conn: any;
  meta: Record<string, any>;
  created_at: number;
  stopped_at: number | null;
}

/** One nvidia-smi reading. Fields the card does not report are null. */
export interface GpuStat {
  index: number;
  name: string;
  vram_total_mb: number | null;
  vram_used_mb: number | null;
  util_pct: number | null;
  temp_c: number | null;
  power_w: number | null;
}

export interface Offer {
  id: string;
  provider: ProviderName;
  gpu: string;
  vram_gb: number;
  tier: "budget" | "balanced" | "fast" | null;
  /** Hourly burn in USD. For Colab this is converted from compute units. */
  dph_total: number | null;
  /** Hourly burn in the unit the provider really charges. */
  burn: { rate: number | null; unit: "usd" | "compute_units"; estimated: boolean };
  /** Hours the current funds last at this burn on top of what already runs. */
  est_hours: number | null;
  est_cost_usd: number | null;
  preemptible: boolean;
  /** Longest the provider lets this runtime live. */
  max_hours: number | null;
  reliability: number | null;
  disk_gb: number | null;
  inet_down_mbps: number | null;
  location: string | null;
  warnings: string[];
  rank_score: number | null;
}

export interface ExecOptions {
  /** Kills the command (remotely too) after this long. */
  timeoutSec?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: Uint8Array) => void;
  onStderr?: (chunk: Uint8Array) => void;
}

export interface DetachedJob {
  job_id: string;
  log: string;
  /** Appears when the job ends and holds its exit code. */
  exit_file: string | null;
}

export interface RemoteFile {
  /** Absolute path on the session. */
  path: string;
  size: number;
  sha256: string;
}

export interface Provider {
  exec(s: Session, cmd: string, opts?: ExecOptions): Promise<number>;
  execDetached(s: Session, cmd: string): Promise<DetachedJob>;
  stat(s: Session, remote: string): Promise<RemoteFile>;
  /** Streams bytes [offset, offset + length) of an absolute remote path. */
  readRange(s: Session, path: string, offset: number, length: number): AsyncIterable<Uint8Array>;
  /** Optional fast path for a whole file into `dest`; may leave a partial file when it fails. */
  fetchWhole?(s: Session, path: string, dest: string): Promise<void>;
  /** Uploads and verifies; returns the final absolute remote path. */
  upload(s: Session, local: string, remote: string, sha256: string): Promise<string>;
  /** Optional: keeps a connection open until the signal aborts, where that is what keeps a machine. Never rejects. */
  stayConnected?(s: Session, signal: AbortSignal, log: (m: string) => void): Promise<void>;
  /** Destroys the runtime. Resolves when it is gone, including when it already was. */
  stop(s: Session): Promise<void>;
}

export interface AcquireOptions {
  name: string;
  diskGb: number;
  image?: string;
  /** Epoch ms after which this offer is given up. */
  deadline: number;
  signal: AbortSignal;
  /** Called as soon as something billable may exist, before it is reachable. */
  onCreated: (s: Session) => void;
  log: (msg: string) => void;
}
