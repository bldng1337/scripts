// For `gpu watch`. Expects the probe from SKILL.md: { exit, last }, where `last`
// is the newest metrics line, such as { step: 420, loss: 0.31 }.
const TOTAL_STEPS = 1000;
const STALL_MIN = 15; // longer than the slowest normal pause: evals, checkpoints
const BUDGET_USD = 5;
const MAX_SEC_PER_STEP = 0; // 0 = no ceiling; otherwise about 3x what your trial run took
const SLOWDOWN = 4; // how many times slower than at the start is too slow
const IDLE_MIN = 4; // how long every GPU may sit empty while the job is running
const IDLE_VRAM_MB = 200; // raise it on a machine whose desktop uses the GPU too
const KEEP = []; // files to copy here whenever they change, such as ["/root/job/last.pt"]
const SAMPLE = ""; // an image the job overwrites with its newest sample
const CHECK_IN_SEC = 0; // 0 = never; otherwise below your background time limit

const { exit, last } = state;
const before = ctx.session.progress;
const step = last ? Math.min(last.step, TOTAL_STEPS) : null;
const moved = !!last && step !== before?.done;
// Once per incident, so that --repeat does not report the same one again.
const reported = (message, since) => ctx.lastAlerts.some((a) => a.message === message && a.ts > since);

// Speed since the last report. The median of the first five is the baseline: warm-up does
// not distort it, and a run that gets slower bit by bit cannot drag it along.
let { idleSince = null, speeds = [], slow = 0, slowSince = null } = ctx.memory;
let secPerStep = null;
if (moved && before && before.done !== null) {
  if (step < before.done) {
    [speeds, slow, slowSince] = [[], 0, null]; // the job was restarted
  } else {
    secPerStep = (ctx.now - before.changed_at) / 1000 / (step - before.done);
    if (speeds.length < 5) speeds = [...speeds, secPerStep];
  }
}
const baseline = speeds.length < 5 ? null : [...speeds].sort((a, b) => a - b)[2];
if (secPerStep !== null) {
  const tooSlow = (baseline !== null && secPerStep > SLOWDOWN * baseline) || (MAX_SEC_PER_STEP > 0 && secPerStep > MAX_SEC_PER_STEP);
  slow = tooSlow ? slow + 1 : 0;
  slowSince = tooSlow ? (slowSince ?? ctx.now) : null;
}

// No readings (gpus is []) says nothing either way, so it changes nothing.
const idle = !!last && gpus.length > 0 && gpus.every((g) => (g.util_pct ?? 0) < 5 && (g.vram_used_mb ?? Infinity) < IDLE_VRAM_MB);
if (idle) idleSince = idleSince ?? ctx.now;
else if (gpus.length > 0) idleSince = null;

remember({ idleSince, speeds, slow, slowSince }); // before any alert(), which ends the script

if (last) {
  if (moved) publish(SAMPLE ? { ...last, sample: await media(SAMPLE) } : last);
  progress(last.step, TOTAL_STEPS, last.loss == null ? "" : `loss ${last.loss.toFixed(4)}`);
} else {
  status("starting");
}

for (const file of KEEP) download(file, "./"); // before any alert(), which waits for them

if (exit !== null) alert(exit === 0 ? "finished" : `failed with exit code ${exit}`, last);
if (last && last.loss === null) alert("loss is not a finite number", last);
if (ctx.session.cost_usd > BUDGET_USD) alert("over budget", { cost_usd: ctx.session.cost_usd });

// The job crashed on the GPU, hangs, or fell back to the CPU. Only time that this watch saw
// counts: the GPU may have been busy between the last alert and --repeat.
const idleSec = idle ? Math.min((ctx.now - idleSince) / 1000, ctx.elapsedSec) : 0;
if (idleSec >= IDLE_MIN * 60 && !reported("gpu idle", idleSince)) alert("gpu idle", { idle_min: Math.round(idleSec / 60), last, gpus });

// Three reports in a row, because an eval or a checkpoint makes a single one slow.
if (slow >= 3 && secPerStep !== null && !reported("too slow", slowSince)) {
  alert("too slow", { sec_per_step: secPerStep, baseline, eta_hours: ((TOTAL_STEPS - step) * secPerStep) / 3600, last, gpus });
}

const movedAt = before ? before.changed_at : ctx.now;
if (!moved && !reported("stalled", movedAt) && ctx.now - movedAt > STALL_MIN * 60000) alert("stalled", { last, gpus });

if (CHECK_IN_SEC && ctx.elapsedSec > CHECK_IN_SEC) alert("check-in", last);
