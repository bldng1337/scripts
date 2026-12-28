// For `gpu watch`. Expects the probe from SKILL.md: { exit, last }, where `last`
// is the newest metrics line, such as { step: 420, loss: 0.31 }.
const TOTAL_STEPS = 1000;
const STALL_MIN = 15; // longer than the slowest normal pause: evals, checkpoints
const BUDGET_USD = 5;
const KEEP = []; // files to copy here whenever they change, such as ["/root/job/last.pt"]
const SAMPLE = ""; // an image the job overwrites with its newest sample
const CHECK_IN_SEC = 0; // 0 = never; otherwise below your background time limit

const { exit, last } = state;
const before = ctx.session.progress;
const moved = !!last && Math.min(last.step, TOTAL_STEPS) !== before?.done;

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

// Once per stall, so that --repeat does not report the same one again.
const movedAt = before ? before.changed_at : ctx.now;
const reported = ctx.lastAlerts.some((a) => a.message === "stalled" && a.ts > movedAt);
if (!moved && !reported && ctx.now - movedAt > STALL_MIN * 60000) alert("stalled", { last, gpus });

if (CHECK_IN_SEC && ctx.elapsedSec > CHECK_IN_SEC) alert("check-in", last);
