---
name: gpu
description: Rent, use and monitor GPUs (Vast.ai, Google Colab, local GPU). Use when a task needs a GPU, such as training, fine-tuning, batch inference or rendering, or when asked about running GPU sessions, their cost, or their progress.
---

# gpu

`gpu` is a command-line tool that never prompts. `gpu <command> --help` has the details that this page leaves out. File paths starting with `assets/` are relative to this skill's folder.

## Rules

1. **Renting costs the user's money.** Rent only when the user asked for it or agreed. Tell them the machine and its hourly price.
2. **Always `gpu stop` what you rented**, also when the job failed or you give up. It deletes everything on the machine, so download the results first. Then check `gpu sessions`.
3. **Leave other sessions alone.** Any you did not create belong to the user or another agent.
4. **Estimated over 30 minutes, or detached on Colab: start a watch.** See [Watch](#watch).
5. **Something worth seeing: set up a page.** Training runs always qualify. See [Dashboard](#dashboard).

## Pick a machine

- **Local**: free, so prefer it when the job fits. Agents share it through a queue: always use `gpu local run --label "<name>" -- <cmd...>`, never start GPU work directly. It blocks until the job ends, so run it in the background. Each run is a session of its own, such as `local:12`: it prints that id on stderr when it starts, and `gpu sessions` lists it. Use the id with `gpu watch` and `gpu ui set`.
- **Rented**: compare with `gpu offers --vram 24 --estimated-hours 3 --json`. Give the hours, because Colab can take its machines back at any time and long jobs should weigh that. `--provider vast` or `--provider colab` asks only one.

```bash
gpu quota                 # funds, and what is already running
gpu acquire vast:123 --fallback vast:456,colab:gpu-t4-standard --name llama-lora --json
```

Offers go stale within minutes, so pass a few fallbacks. The session id is `.session.id`. `--disk` (default 40 GB) and `--image` only affect Vast.
On Colab, prefer the `L4`, because the A100 is often unavailable. The plan may allow only one runtime at a time: `TOO_MANY_ACTIVE_RUNTIMES` means that another session holds it.
**On Colab a detached job needs `gpu watch` running from the start, however short the job.** The watch stays connected to the runtime. Without that connection Colab deletes it after about 22 minutes, with all its files, even at full GPU load. The watch must run the whole time, so this computer has to stay on. After an alert, resume it with `--repeat` within 15 minutes.

## Run the job

```bash
tar czf job.tgz train.py data
gpu upload $S job.tgz /root/job/
gpu exec $S --cmd 'cd /root/job && tar xzf job.tgz && pip install -q -r requirements.txt'
gpu exec $S --cmd 'cd /root/job && python -u train.py' --detach --json   # { job_id, log, exit_file }
gpu exec $S --script run.sh --detach --json                              # the same, from a local file
```

- **Quotes inside the command: use `--script <file>`** instead of `--cmd`. It sends a local shell script (16 KB at most) that no local shell can mangle. Windows PowerShell splits a `--cmd` at its inner quotes, even in `'...'`.
- Anything longer than a few minutes gets `--detach`. It then survives your shell and your turn. Keep `log` and `exit_file`: the latter appears when the job ends and holds its exit code.
- Use absolute paths. The starting folder differs between providers.
- Try a few steps first. That catches crashes cheaply and gives you a real estimate of the total time.
- Have the job append one JSON object per report to a file, such as `{"step": 420, "loss": 0.31}`, and flush it. The watch and the charts read that. `NaN` is not valid JSON: write `null`. A tick only sees the newest line, so repeat rare values such as the last eval score in every line.
- Save checkpoints. A rented machine can disappear, above all on Colab, so have the watch copy them to this computer as the job runs. Write each to a temporary name and rename it when complete, so that no half-written file is copied.

## Watch

`gpu watch` blocks until its script calls `alert()`, then prints the alert as JSON. So run it **in the background** and carry on or end your turn: its exit is your signal. Do not poll with `exec` in a loop.

Required if you expect the job to take over 30 minutes, and for every detached job on Colab. Otherwise it is optional.

Copy [assets/watch.js](assets/watch.js) to your working folder, set the constants at its top, and start it with this probe (fill in the two paths, `EXIT_FILE` and `METRICS.jsonl`):

```bash
gpu watch $S --interval 60s --script watch.js --probe 'printf "{\"exit\":%s,\"last\":%s}" "$(cat EXIT_FILE 2>/dev/null || echo null)" "$(tail -n1 METRICS.jsonl 2>/dev/null | grep . || echo null)"'
```

In Windows PowerShell the quotes in that probe break. Put the `printf` line in a file, `gpu upload` it, and pass `--probe 'bash /root/job/probe.sh'`.

It shows progress and time left in the dashboard, and alerts when the job ends, stalls, diverges, slows down, leaves the GPU idle or passes its budget. Writing your own? Cover at least the job **ending, failing and stalling**, or a crash leaves you waiting on a machine that still costs money.

- List checkpoints and results in `KEEP`. The watch then copies them into the folder it runs in whenever they change, without a tool call. An alert waits for these copies and lists them under `downloads`, with an `error` for any that failed.
- `gpu idle`: the job runs and has reported metrics, but every GPU was under 5% load and 200 MB for `IDLE_MIN` (4) minutes. It crashed on the GPU, hangs, or fell back to the CPU: read the log. On a `local` GPU that also drives the desktop, raise `IDLE_VRAM_MB` above what the desktop uses, or this never fires.
- `too slow`: three reports in a row took over `SLOWDOWN` (4) times the baseline, which is the median of the first five, or over `MAX_SEC_PER_STEP`. **Set `MAX_SEC_PER_STEP`** to about 3 times what your trial run took: without it, a job that is slow from the start looks normal. The alert has the new time left, so decide whether the job is still worth its cost.
- **Windows, `local`**: `gpu watch local` skips nvidia-smi polling by default, because polling beside a WDDM job can crash it with a raw `cudaErrorMemoryAllocation` even with VRAM to spare. `gpus` stays empty, so `gpu idle` never fires there; the end, stall and slow-step alerts still work. Pass `--gpu` only when nothing heavy runs locally. `gpu quota` likewise skips local readings while a local job runs.
- GPU load and memory, cost and time left are recorded without any code. The script also gets them, as `gpus` and `ctx.session`.
- After an alert the job is still running and nobody is watching. Handle it, then continue with `gpu watch $S --repeat` from the same folder.
- If your background commands have a time limit, set `CHECK_IN_SEC` below it and use `--repeat` after each check-in.
- Exit code 9 means that three ticks in a row failed. Look at stderr: either the machine is gone or the probe is wrong.
- `local run` has no log or exit file of its own. Redirect them: `gpu local run --label x -- bash -c 'python -u train.py > run.log 2>&1; echo $? > run.exit'`, then watch its id, such as `local:12`. Plain `local` works only while a single run is live.

## Dashboard

The user has a dashboard with every session's status, GPU load, cost, progress and alerts. They open it when they want to look: **never start `gpu webui` yourself**. Your part is to fill it. The watch already does that for everything above, so make no page just for a progress bar.

Add a page when there is more to see: loss curves, eval scores, sample images, a table of results. A local run gets its page at the start, with `gpu local run --label x --ui page.html -- ...`, or later with `gpu ui set local:12 page.html`. Pages are never shared between runs, and the dashboard keeps an ended local run only if it has one.

- **Metrics over time**: use [assets/charts.html](assets/charts.html) as it is. It draws one chart for each number in what the watch passes to `publish()`, with `step` as the x-axis, and shows stored images below: `gpu ui set $S <skill folder>/assets/charts.html`
- **Sample images**: have the job overwrite one file, such as `/root/job/sample.png`, and set `SAMPLE` in the watch script to it. In a script of your own, `await media("/root/job/sample.png")` fetches the file and returns a URL to `publish()`. Audio and video work too, but need your own page.
- **Anything else**: write your own page. `gpu ui set --help` describes the data it receives.

## Finish

```bash
gpu download $S /root/job/model.safetensors ./model.safetensors --parallel 4   # unless the watch already did
gpu stop $S
gpu sessions
```

Tell the user the result, where the files are, what it cost (`cost_usd` in `gpu sessions --json`, read it before stopping) and that the machine is gone.

## When something fails

Branch on the exit code:

| Code | Meaning | Do |
|---|---|---|
| 3 | not logged in | tell the user which login is missing |
| 4 | session or file not found | check `gpu sessions`; the machine may be gone |
| 5 | offer or runtime unavailable | take the next offer |
| 6 | timed out | failed offers are already destroyed; try another |
| 8 | transfer broke off | repeat the same command, downloads resume |

`exec` and `local run` instead return the command's own code. On Vast, 255 is a failed SSH connection.

If `acquire` reports `leaked`, that machine is still being billed: run `gpu stop` on it.

If the tool itself was in the way, record it: `gpu feedback --kind <bug|workaround|missing> --msg "..."`.
