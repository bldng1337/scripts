import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const home = mkdtempSync(join(tmpdir(), "gpu-cli-test-"));

// ─── Fake Vast.ai and Colab APIs ───────────────────────────────────────────

const calls: { method: string; path: string; body: any }[] = [];
const live = new Set<number>();
let creates = 0;

const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const body: any = req.method === "GET" ? null : await req.json().catch(() => null);
    calls.push({ method: req.method, path: path + url.search, body });

    if (path === "/vast/users/current/") return Response.json({ credit: 10, balance: 0 });
    if (path === "/vast/bundles/") {
      const offer = { gpu_name: "RTX 3090", gpu_ram: 24576, reliability2: 0.99, disk_space: 100, inet_down: 500, geolocation: "X", duration: 1e6 };
      return Response.json({ offers: [{ ...offer, id: 1, dph_total: 0.5 }, { ...offer, id: 2, dph_total: 4 }] });
    }
    if (path === "/vast/instances/") return Response.json({ instances: [] });
    if (path.startsWith("/vast/asks/")) {
      live.add(77);
      return Response.json({ success: true, new_contract: 77 });
    }
    if (path === "/vast/instances/77/") {
      if (req.method === "DELETE") live.delete(77);
      return Response.json(req.method === "DELETE" ? { success: true } : { instances: { id: 77, actual_status: "exited" } });
    }
    if (path.endsWith("/ssh/")) return Response.json({ success: true });

    if (path === "/colab/subscription") return Response.json({ tier: "SUBSCRIPTION_TIER_PRO" });
    if (path === "/colab/runtimespecs") {
      const key = { variant: "VARIANT_GPU", accelerator: "L4", shape: "SHAPE_HIGHMEM" };
      return Response.json({ runtimeSpecs: [{ key, eligible: true }, { key: { ...key, accelerator: "H100" }, eligible: false }] });
    }
    if (path === "/colab/runtimes" && req.method === "POST") {
      const error = ++creates === 1 ? { code: 4, message: "deadline" } : { code: 9, message: "full", details: [{ reason: "NO_CAPACITY" }] };
      return Response.json({ name: "operations/1", done: true, error });
    }
    return Response.json({});
  },
});

const env = {
  ...process.env,
  GPU_CLI_HOME: home,
  VAST_API_URL: `${api.url}vast`,
  VAST_API_KEY: "k",
  COLAB_API_URL: `${api.url}colab`,
  COLAB_ACCESS_TOKEN: "t",
  COLAB_CLI_BIN: "",
  GPU_SSH_KEY: join(home, "key"),
};

const gpu = (...args: string[]) => gpuIn(process.cwd(), ...args);
async function gpuIn(cwd: string, ...args: string[]) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "gpu.ts"), ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}

beforeAll(() => writeFileSync(join(home, "key.pub"), "ssh-ed25519 AAAA test"));
afterAll(() => {
  api.stop(true);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {} // Windows may still hold the database for a moment
});

// ─── Tests ─────────────────────────────────────────────────────────────────

test("offers merges and ranks providers, with runway from `credit`", async () => {
  const { json, code } = await gpu("offers", "--tier", "balanced", "--estimated-hours", "10", "--json");
  expect(code).toBe(0);
  const { offers, errors } = json();
  expect(errors).toEqual([]);
  // vast:2 costs $4/h, so $10 cannot cover 10 hours and it sorts last.
  expect(offers.map((o: any) => o.id).sort()).toEqual(["colab:gpu-l4-highmem", "vast:1", "vast:2"]);
  expect(offers.at(-1).id).toBe("vast:2");
  expect(offers.find((o: any) => o.id === "vast:1").est_hours).toBe(20);
  expect(offers.find((o: any) => o.provider === "colab")).toMatchObject({ preemptible: true, burn: { unit: "compute_units", estimated: true } });
  const query = calls.find((c) => c.path === "/vast/bundles/")!.body;
  expect(query).toMatchObject({ verified: { eq: true }, rentable: { eq: true }, direct_port_count: { gte: 1 } });
});

test("preemptible offers rank worse the longer the job is", async () => {
  const { rankScore } = await import("./lifecycle");
  const colab = { dph_total: 0.3, preemptible: true, reliability: null, max_hours: 12 };
  const vast = { dph_total: 0.4, preemptible: false, reliability: 0.99, max_hours: null };
  expect(rankScore(colab, 1)!).toBeLessThan(rankScore(vast, 1)!);
  expect(rankScore(colab, 10)!).toBeGreaterThan(rankScore(vast, 10)!);
});

test("acquire falls back, destroys what failed, and repeats Colab's request unchanged", async () => {
  const r = await gpu("acquire", "vast:5", "--name", "x", "--fallback", "colab:gpu-l4-highmem", "--wait", "20", "--json");
  expect(r.code).toBe(5);
  const { error } = JSON.parse(r.err.trim().split("\n").at(-1)!);
  expect(error.attempts.map((a: any) => a.offer)).toEqual(["vast:5", "colab:gpu-l4-highmem"]);
  expect(error.attempts[1].message).toContain("NO_CAPACITY");
  expect(live.size).toBe(0);
  const posts = calls.filter((c) => c.method === "POST" && c.path.startsWith("/colab/runtimes?"));
  expect(posts.length).toBe(2);
  expect(posts[1]).toEqual(posts[0]!);
}, 30_000);

test("errors map to exit codes and JSON on stderr", async () => {
  const [bad, missing] = await Promise.all([gpu("offers", "--tier", "huge", "--json"), gpu("exec", "vast:abc", "--cmd", "ls")]);
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.err).error.code).toBe("USAGE");
  expect(missing.code).toBe(2);
});

test("exec local passes output and the exit code through", async () => {
  const r = await gpu("exec", "local", "--cmd", "echo out; echo err >&2; exit 7");
  expect([r.code, r.out.trim(), r.err.trim()]).toEqual([7, "out", "err"]);
});

test("exec local does not alter escapes in the command", async () => {
  const r = await gpu("exec", "local", "--cmd", String.raw`printf '%s|' 'a\\b' 'c\d' "q\"r" \\ '*'`);
  expect(r.out).toBe(String.raw`a\\b|c\d|q"r|\|*|`);
});

test("local run is first come, first served and evicts crashed holders", async () => {
  const { Database } = await import("bun:sqlite");
  await gpu("sessions");
  const d = new Database(join(home, "state.db"));
  d.run("INSERT INTO local_queue (pid, label, created_at) VALUES (999999, 'crashed', 1)");
  const file = join(home, "order.txt").replaceAll("\\", "/");
  const job = (n: number) =>
    gpu("local", "run", "--label", `j${n}`, "--", process.execPath, "-e", `const f=require("fs");f.appendFileSync("${file}","<${n}");await Bun.sleep(300);f.appendFileSync("${file}","${n}>");process.exit(${n})`);
  const results = await Promise.all([job(3), job(4), job(5)]);
  expect(results.map((r) => r.code)).toEqual([3, 4, 5]);
  // Never two at once: every start is directly followed by its own end.
  expect(readFileSync(file, "utf8")).toMatch(/^(<(\d)\2>){3}$/);
  expect(d.query("SELECT * FROM local_queue").all()).toEqual([]);
  d.close();
}, 20_000);

test("watch returns the first alert and --repeat resumes with history", async () => {
  const code = `publish({ n: state.n }); alert(ctx.lastAlerts.length ? "again" : "first", { n: state.n }); publish("late")`;
  const first = await gpu("watch", "local", "--interval", "1s", "--probe", `echo '{"n":3}'`, "--code", code);
  expect(first.code).toBe(0);
  expect(first.json()).toMatchObject({ session: "local", message: "first", data: { n: 3 } });
  const second = await gpu("watch", "local", "--repeat");
  expect(second.json().message).toBe("again");
  const { Database } = await import("bun:sqlite");
  const d = new Database(join(home, "state.db"), { readonly: true });
  expect(d.query("SELECT payload_json FROM snapshots").values()).toEqual([['{"n":3}'], ['{"n":3}']]);
  d.close();
}, 20_000);

test("watch progress shows up in sessions with an ETA, and a new watch clears it", async () => {
  const progress = async () => (await gpu("sessions", "--json")).json().sessions.find((s: any) => s.id === "local").progress;
  // Two ticks: the second sees the first one's progress, then alert() freezes it.
  const code = `const last = ctx.session.progress;
    progress(last ? "20" : 10, 100, last ? undefined : "warming up");
    if (last) { alert("moved", last); progress(99, 100); }`;
  const r = await gpu("watch", "local", "--interval", "1s", "--code", code);
  expect(r.json()).toMatchObject({ message: "moved", data: { done: 10, total: 100, eta_sec: null } });
  const p = await progress();
  expect(p).toMatchObject({ done: 20, total: 100, status: "warming up" });
  expect(p.eta_sec).toBeGreaterThan(0);

  await gpu("watch", "local", "--code", `status("no bar"); alert("x")`);
  expect(await progress()).toMatchObject({ done: null, total: null, status: "no bar", eta_sec: null });

  // A job that never gets to its first step must look stalled, not fresh.
  const stuck = await gpu("watch", "local", "--interval", "1s", "--code", `const p = ctx.session.progress; status("starting"); if (p && ctx.now - p.changed_at > 900) alert("stalled")`);
  expect(stuck.json().message).toBe("stalled");

  const bad = await gpu("watch", "local", "--interval", "1s", "--code", "progress(null, 10)");
  expect(bad.code).toBe(9);
  expect(bad.err).toContain("needs numbers, got [null,10]");
}, 20_000);

test("watch hands GPU readings to the script and never fails without them", async () => {
  const r = await gpu("watch", "local", "--code", `alert("x", gpus)`);
  expect(r.code).toBe(0);
  const data = r.json().data;
  if (Bun.which("nvidia-smi")) {
    expect(data[0]).toMatchObject({ index: 0, name: expect.any(String), vram_total_mb: expect.any(Number) });
    const local = (await gpu("sessions", "--json")).json().sessions[0];
    expect(local).toMatchObject({ cost_usd: 0, load: { gpus: data } });
  } else expect(data).toEqual([]);
}, 20_000);

test("remote GPU readings: several cards, unsupported fields, no driver, broken driver", async () => {
  const { sessionGpus } = await import("./local");
  const read = (code: number, out: string) =>
    sessionGpus({ exec: async (_s: any, _c: string, io: any) => (io.onStdout(Buffer.from(out)), code) } as any, { id: "vast:1" } as any, new AbortController().signal);
  const two = await read(0, "0, RTX 3090, 24576, 1000, 87, 71, 300.5\n1, RTX 3090, 24576, 0, [N/A], 40, [Not Supported]\n");
  expect(two).toMatchObject([{ util_pct: 87, power_w: 300.5 }, { index: 1, util_pct: null, power_w: null }]);
  expect(await read(127, "")).toBeNull();
  expect(read(9, "driver mismatch")).rejects.toThrow("driver mismatch");
});

test("cost is price times lifetime, and unknown rather than wrong", async () => {
  const { costSoFar } = await import("./lifecycle");
  const s: any = { id: "vast:1", status: "running", meta: { dph_total: 0.5 }, created_at: 0, stopped_at: null };
  expect(costSoFar(s, 2 * 3600_000)).toBe(1);
  expect(costSoFar({ ...s, status: "stopped", stopped_at: 3600_000 }, 9e9)).toBe(0.5);
  expect(costSoFar({ ...s, status: "gone", stopped_at: 3600_000 })).toBeNull();
  expect(costSoFar({ ...s, meta: { dph_total: null } })).toBeNull();
  expect(costSoFar({ ...s, meta: { dph_total: 0.5, start_unknown: true } })).toBeNull();
});

test("watch scripts download files once per version and store media", async () => {
  const remote = join(home, "remote").replaceAll("\\", "/");
  const cwd = join(home, "work");
  for (const d of [remote, cwd]) mkdirSync(d);
  writeFileSync(`${remote}/last.pt`, "one");
  writeFileSync(`${remote}/a.png`, "pixels");
  const code = `download("${remote}/last.pt", "out/"); download("${remote}/none.pt", "out/");
    alert("x", [await media("${remote}/a.png"), await media("${remote}/none.png")]); download("${remote}/a.png", "late")`;
  const run = () => gpuIn(cwd, "watch", "local", "--code", code);

  const first = await run();
  const saved = join(cwd, "out", "last.pt");
  expect(first.json().downloads).toEqual([
    { remote: `${remote}/last.pt`, path: saved, bytes: 3 },
    { remote: `${remote}/none.pt`, error: "no such file" },
  ]);
  expect(first.json().data).toEqual([expect.stringMatching(/^\/media\/[0-9a-f]{64}\.png$/), null]);
  expect(readFileSync(join(home, first.json().data[0]), "utf8")).toBe("pixels");
  expect(first.err).toContain("downloaded");
  expect((await run()).err).not.toContain("downloaded");
  writeFileSync(`${remote}/last.pt`, "second");
  expect((await run()).err).toContain("downloaded");
  expect(readFileSync(saved, "utf8")).toBe("second");

  const outside = await gpuIn(cwd, "watch", "local", "--interval", "1s", "--code", `download("${remote}/last.pt", "../evil")`);
  expect(outside.code).toBe(9);
  expect(existsSync(join(home, "evil"))).toBe(false);
}, 30_000);

test("downloads resume after drops and never promote corrupt data", async () => {
  const { download } = await import("./transfer");
  const data = crypto.getRandomValues(new Uint8Array(60_000));
  const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const offsets: number[] = [];
  const provider = (sum: string): any => ({
    stat: async () => ({ path: "/r/file.bin", size: data.length, sha256: sum }),
    async *readRange(_s: unknown, _p: string, offset: number, length: number) {
      offsets.push(offset);
      yield data.subarray(offset, offset + Math.min(length, 25_000));
      if (length > 25_000) throw new Error("dropped");
    },
  });
  const dest = join(home, "file.bin");
  await download(provider(sha256), {} as any, "file.bin", dest, 1);
  expect(offsets).toEqual([0, 25_000, 50_000]);
  expect(Buffer.from(readFileSync(dest)).equals(Buffer.from(data))).toBe(true);
  expect(download(provider("0".repeat(64)), {} as any, "file.bin", join(home, "bad.bin"), 1)).rejects.toThrow("SHA-256");
  expect(await Bun.file(join(home, "bad.bin")).exists()).toBe(false);
}, 20_000);
