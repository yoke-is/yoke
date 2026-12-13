# Running 100 agents on one Mac: what actually uses the machine

Measured on DROdio's Mac (18 cores, 128 GB RAM, macOS 27.2) on 2026-12-13, 07:56–08:15 Pacific,
while the Yoke kitchen ran 10 agents: 5 Claude Code (sous, improver, ios5, ui3, perf) and 5 Codex.
Every number below comes from a command run during that window. The method is described
at the end.

## The short version

1. **Load average is the wrong gate.** Over 10 minutes the 1-minute load averaged **89** (median 87,
   peak 177). The CPU was **56% busy** at the median (43–74%, with one sample above 95%). On this
   Mac the load average runs about **10× the number of busy cores**, so a gate at "load ≈ 24"
   refuses new agents while about 8 cores are idle.
2. **The agents themselves are almost free.** An agent's own process (the `claude` or `codex` CLI)
   used about **0.02 cores**, whether it was thinking or idle: it mostly waits on the network.
   A Claude CLI takes about 120 MB of physical memory (330 MB RSS), a Codex CLI about 70 MB.
   100 agents of that kind cost about 2 cores and 12 GB.
3. **Spotlight is the largest single CPU user, and the kitchen causes it.** `mdworker` used
   **2.2 cores on average, 5.0 at peak**, across 44 worker processes. Spotlight indexes every
   file in every worktree under `~/Plow/agents/yoke`: **1.9 million items**, still growing by
   about 62 items a second. A fresh worktree adds about 23,700 files (mostly `node_modules`), and
   a Rust `target/` adds 35,000 or more. Sparkle kept its agent worktrees under
   `~/Library/Application Support/…`, where Spotlight indexed **0** of their files.
4. **The real CPU spikes are test and build bursts, multiplied by the number of agents.** One
   `vitest run` starts 17 worker processes (one per core, minus one). A cold Rust build costs 142–401
   CPU-seconds. Nothing on this Mac limits how many of these run at once. Sparkle had to
   add exactly that limit.
5. **Memory belongs mostly to the desktop apps, not the kitchen.** Physical memory was 126 GB
   used, with 29 GB in the compressor and 10 GB in swap. Desktop Chrome alone held **65 GB of
   physical memory** in 177 processes. The kitchen's agents, test runs, Rust builds and dev
   servers together held under 10 GB.

## 1. What uses the CPU and memory

### Ten-minute sample (30 snapshots, 20 s apart)

`ps` reports a decaying CPU average, so these figures show the load that persists over
time. They miss very short-lived processes.

| Group | Avg cores | Peak cores | Avg RSS GB | Avg processes |
|---|---|---|---|---|
| Everything else (desktop apps and macOS daemons) | 3.01 | 5.14 | 28.2 | 1717 |
| Spotlight (`mdworker`, `mds`) | **2.19** | 4.98 | 3.9 | 44 |
| Desktop Chrome (DROdio's browser) | 1.02 | 6.12 | 58.9 | 208 |
| node (vitest, tsc, vite, esbuild) | 0.93 | 4.97 | 3.1 | 20 |
| WindowServer | 0.46 | 0.73 | 0.3 | 1 |
| cargo / rustc | 0.39 | 3.37 | 0.8 | 4 |
| Claude Code CLIs (10 processes, 5 agents plus helpers) | 0.19 | 0.56 | 3.2 | 10 |
| searchpartyd (Find My) | 0.15 | 1.00 | 0.0 | 1 |
| Codex CLIs and app server | 0.09 | 0.18 | 1.1 | 14 |
| bd / dolt | 0.04 | 0.56 | 0.1 | 1 |
| git | 0.03 | 0.37 | 0.1 | 13 |
| tmux | 0.03 | 0.05 | 0.0 | 2 |
| kitchen supervisor | 0.02 | 0.09 | 0.0 | 1 |
| headless Chrome (agents' screenshots) | 0.01 | 0.30 | 0.7 | 5 |
| roborev | 0.01 | 0.17 | 0.1 | 1 |

In "everything else", one item stands out: `mediaanalysisd` (Photos analysing
`~/Pictures/Photos`) used **1.6 cores** over a 167-second CPU-time window.

### CPU time per agent

Over 167 seconds, measured from the CPU time each process had used: each Claude agent's own
process tree used 3–4 CPU-seconds (about 0.02 cores). The sous used 13 (0.07 cores). Each
Codex agent used about 3 (0.02 cores). Over the same window Spotlight used 137 CPU-seconds,
desktop Chrome 109 and mediaanalysisd 275.

### Cost of one agent's heavy steps (measured in a fresh worktree, under the load above)

| Step | Wall | CPU | Processes / memory |
|---|---|---|---|
| `npm ci` (warm npm cache) | 2.2 s | 6 CPU-s | adds 23,670 files that Spotlight then indexes |
| `vitest run`, default pool | 12–13 s | 47–52 CPU-s | **20 processes** (17 workers), up to 540 MB each |
| `vitest run --maxWorkers=4` | 14.9 s | 30 CPU-s | 4 workers |
| `vitest run --maxWorkers=2` | 31.9 s | 38 CPU-s | 2 workers |
| `tsc --noEmit` | 2.0 s | 4 CPU-s | 600 MB |
| Rust build + test build + clippy, fresh worktree | 70–135 s | 142 CPU-s seeded, 401 unseeded | rustc peaks about 2.3 GB per process (Sparkle's measurement) |
| vite dev server left running | stays up | ~0 | about 240 MB each; 5 were running, 4 to 14 minutes old |

Each vitest figure comes from a single run on a busy machine, so treat it as indicative.
The Rust figures come from the build-cache work earlier on 2026-12-12 (`.cargo/config.toml`
`build-dir`, the `seed` script). This task changed only docs, so it ran no Rust build.

### Memory

- `top`: 126 GB used, 10 GB wired, **29 GB compressor**, 0.5 GB unused. The compressor grew
  from 24 GB to 29 GB during the 10 minutes. Swap used: 10.3 GB of 11.3 GB. No new swap-outs
  happened during the window. `kern.memorystatus_level` read 69 (macOS counts this as no
  memory pressure).
- Physical memory by owner (`top` MEM column): desktop Chrome **64.7 GB**,
  WindowServer 4.3 GB, WebKit 2.0 GB, Sublime Text 1.7 GB, esbuild (vite) 1.2 GB,
  the Yoke app 1.2 GB, Claude CLIs about 0.12 GB each, Codex CLIs about 0.07 GB each.

## 2. Is load average the right gate? No.

In 20 `top` samples, 20 seconds apart:

| | min | median | max |
|---|---|---|---|
| 1-minute load | 47 | 87 | 177 |
| CPU busy | 43% | 56% | 100% (once) |

In the `ps` samples the ratio of load to busy cores was **10.4**. Load on macOS counts
*runnable threads*, and the processes running here have many threads that wake in bursts.
Single snapshots caught **155 desktop Chrome processes runnable at once**, and 10–13
Spotlight workers. Those bursts raise the 1-minute load without keeping cores busy. An
agent waiting on the model API adds nothing to load. A `vitest run` adds 17 runnable threads
for 12 seconds. The load average therefore mixes "18 cores fully busy" with "200 threads
woke for a moment". It cannot tell how many more agents fit.

Sparkle reached the same conclusion the hard way. Its first admission gate refused on load
at `2.0 × cores` (36 on this Mac), and a hard stop at `12 × cores`
(`apps/desktop/src-tauri/src/memwatch.rs`, `LOAD_REFUSE_PER_CORE`, `LOAD_HARD_STOP_PER_CORE`).
Even so, it treated load only as "hold at what is running": the decision it actually acted on was
memory, plus a separate limit on heavy builds (section 4).

### The gate to use instead

Admit agents on **memory**, limit **heavy work** separately, and use **busy CPU** only as a
brake:

1. **Admit a new agent** when all of these hold:
   - memory: `kern.memorystatus_level` ≥ 25, and swap use grew by less than 1 GB in the last
     5 minutes;
   - CPU: busy CPU, averaged over 2 minutes, is under 85%. Read it as `100 − idle` from
     `top -l 2 -n 0 -s 5`, or from `host_processor_info`. Do not use `vm.loadavg`.
2. **Do not gate the agent count on CPU.** An agent's own process costs about 0.02 cores.
   100 of them cost about 2 cores.
3. **Gate heavy steps with a machine-wide slot limit** (fix 2 below): cargo, `vitest run`,
   `tsc`, `vite build`, `npm ci` and headless Chrome screenshots. Agents beyond the slot count
   wait in the queue for a slot. They don't add CPU load.
4. If a load number must stay for display, show it as load ÷ cores and never refuse on it.

## 3. Work each agent repeats

At 08:05 under `~/Plow/agents/yoke`:

| What | Count | Size |
|---|---|---|
| Folders (worktrees and clones) | 121 | |
| `node_modules` copies | 79 | **23.3 GB**, about 23,700 files each (≈1.8 M files in total) |
| per-worktree `src-tauri/target/` (from before the shared build-dir) | 53 | **101 GB** |
| `.build-cache/cargo/*` build-dirs | 61 | **332 GB** |
| Spotlight-indexed items under this folder | **1.9 M** | |
| Worktrees whose git index changed in the last 6 h | 21 | |

- **Spotlight.** It indexes everything outside hidden folders: `yoke-core/src-tauri/target` had
  35,505 indexed items and `yoke-core/node_modules` 6,576. `.build-cache` (a hidden folder)
  has **0** indexed items, out of about 14,700 files per build-dir. My own new worktree went from
  0 to 18,147 indexed items in about 13 minutes. Over 2 minutes Spotlight indexed about 62 items
  a second while `mdworker` used about 2.2 cores, which works out to roughly **28 items per
  CPU-second**. A fresh worktree's 23,700 files then cost about **850 CPU-seconds of
  indexing**, more than a seeded Rust build (142). This is an estimate from those two rates,
  not a direct measurement of one worktree.
- **`node_modules` per worktree.** `npm ci` is cheap (2 s with a warm cache). What costs is the
  23,700 new files Spotlight indexes afterwards.
- **Rust builds.** Since yoke-aoy6, each checkout has its own build-dir, seeded copy-on-write
  from a warm main build. That brought a fresh build from 401 to 142 CPU-seconds. The 101 GB of
  old per-worktree `target/` folders are leftovers: not rebuilt, but indexed.
- **Test runs.** `vitest` sizes its pool to the core count on every run. Five agents testing at
  the same time start 85 workers; at 100 agents, the same rule starts more than 1,700.
- **Dev servers and file watchers.** 5 `vite` dev servers (with esbuild and a file watcher each)
  were left running after UI checks, 4–14 minutes old.
- **MCP servers.** There are none per agent. The only MCP server in the kitchen is the sous's
  `plow mcp`. Agents start no node MCP children.
- **Stuck git probes.** 36 `git … for-each-ref` processes (12 groups of three), up to 34 hours
  old, belong to Claude agents. They are asleep: they use no CPU and a little memory each.
- **roborev.** 4 workers; 1,021 reviews in the last 24 h, about 24 s each, 1 s average queue
  wait: about 7% busy. At 100 agents, expect about 70% busy and queues at peaks.

## 4. How Sparkle ran 100 agents

Read from `/Users/drodio/Projects/sparkle` (read-only):

- **A machine-wide build slot limit.** `scripts/lib/build-slot.sh` is a `mkdir`-based limit
  (macOS has no `flock`) on concurrent heavy builds. It allows cores ÷ 3 at once (6 on this
  Mac), lets anyone through when it cannot work properly, and reclaims slots whose holder
  has died. Its header records why: "load ~700 on 18 cores at only ~20 agents, dominated by memory
  thrashing from concurrent builds".
- **One slot per test run.** `vitest.build-slot.mjs` makes every `vitest run` take one of the
  same slots. They had measured 25 concurrent `vitest` runs under a load spike.
- **A cap on workers per run.** `vitest.pool.mjs` caps vitest workers per run. They measured
  "13 concurrent runs × 17 workers ≈ 221 node processes" pushing the machine to about 99 GiB and
  jetsam (macOS killing processes for memory).
- **Admission on memory first.** `memwatch.rs` admits new agents on memory first, using about
  1.5 GB per agent and swap headroom. The CPU run queue only says "hold at what is running"
  (`PRD/sparkle/cpu-load-admission.md`, `PRD/admission-gate-cpu-run-queue.md`). Every path that
  starts agents had to use this one budget (`PRD/fix-fleet-oversubscription.md`).
- **Worktrees Spotlight ignores.** Agent worktrees lived under
  `~/Library/Application Support/ai.sparkle.desktop/worktrees/` (196 of them), plus a
  pre-warmed `worktree-pool/`. `mdfind` finds **0** items in a full Sparkle agent worktree. The
  canonical clone's `apps/` folder in `~/Projects` has 39,494.
- **A shared Rust compile cache.** `scripts/setup-sccache.sh` set up a shared compile cache
  ("every agent worktree otherwise rebuilds the same 50 GB Rust target from cold"). Yoke's
  seeded build-dir does the same job.

So Sparkle did not run 100 agents by having a stronger machine. It ran them because almost
all of an agent's time is a network wait, and it limited the parts that are not: builds, test
runs and indexing.

## 5. Fixes, ranked

| # | Fix | Expected saving | Effort | Risk |
|---|---|---|---|---|
| 1 | **Replace the load-average gate** with the memory + busy-CPU gate in section 2. Agents stop being refused while 8 cores are idle. | At today's measurements, the room goes from about 9 agents to however many the memory allows (each agent about 0.1 GB) | S: sous rule or kitchen setting | Low. The slot limit (fix 2) covers what load was standing in for |
| 2 | **Machine-wide heavy-work slots** (port Sparkle's `build-slot.sh` and `vitest.build-slot.mjs`): about 6 slots for cargo, vitest, tsc, vite build, npm ci and headless Chrome. Let work through if the limiter fails. | Caps bursts at about 6 heavy jobs. Stops 100 × 17-worker test runs. This is what makes 100 agents safe | M: one script plus a vitest `globalSetup`, and a house rule to wrap cargo | Low–medium: a queued build waits longer; it must let work through, never hang |
| 3 | **Keep Spotlight out of worktrees**: create worktrees under a hidden parent, for example `~/Plow/agents/yoke/.wt/<bead>-<ticket>`. A hidden folder is measured to work: `.build-cache` has 0 items indexed. A `.noindex` suffix is Apple's documented marker, but this Mac's Spotlight queue was too far behind to confirm it during the window. Alternatively, DROdio adds `~/Plow` to System Settings → Spotlight → Privacy (a click only DROdio can make). | **About 2.2 cores on average, 5 at peak**, and about 850 CPU-s per new worktree. Also stops re-indexing 1.9 M items | S: change the worktree path rule, plus one Privacy click | Low: you can no longer find code with Spotlight. `rg` and `git grep` still work |
| 4 | **Cap vitest workers per run** (`test.maxWorkers: 4` in `vite.config.ts` when `CI` is unset) | −42% CPU per run (52 → 30 CPU-s); wall time 12 → 15 s | S | Low. CI keeps full speed |
| 5 | **Delete stale build output**: the 53 old per-worktree `src-tauri/target/` folders (101 GB) and the `node_modules` of worktrees idle for more than 2 days. Remove worktrees when their PR merges. | Disk (100+ GB), and 1 M or more fewer items for Spotlight to keep indexed | S: a cleanup script run by the sous. Never delete a live agent's worktree | Medium if it touches a worktree in use. Check that no agent's process has it as its working folder |
| 6 | **Stop dev servers after UI checks** (kill the `vite` started for the dev mock when the screenshot is taken) | About 240 MB and a file watcher per server (5 were left running) | S: house rule, or a helper that runs vite only for the check | Low |
| 7 | **Raise roborev workers to 8** when the kitchen passes about 40 agents | Keeps review queue wait near today's 1 s | S: `max_workers` (DROdio's config: theirs to change) | Low; reviews are network-bound |
| 8 | **Outside the kitchen:** desktop Chrome (65 GB physical memory), `mediaanalysisd` (1.6 cores analysing the Photos library), `searchpartyd` (up to 1 core) | Memory headroom for 100 agents with fixes 2 and 4 in place: about 30 GB | DROdio's choice | n/a |
| 9 | **Stuck `git for-each-ref` probes** (36 processes, up to 34 h old) | Small (memory and process count only) | Report upstream; reaping them is the owning agent's job | Low |

With fixes 1–4, a rough budget for 100 agents on this Mac: agent processes about 2 cores and
12 GB; 6 heavy jobs at once, about 6–12 cores and up to about 14 GB (6 × 2.3 GB rustc in the worst
case); headless Chrome and vite inside those slots. That fits in 18 cores and the
memory the desktop apps leave free (about 50–60 GB today). This is an estimate. Check it by
raising the cook count in steps of 20, watching busy CPU, the memory level and the slot queue.

## Method

- `ps -axo pid,ppid,pcpu,rss,state,comm` every 20 s for 10 min (30 snapshots), plus `sysctl
  vm.loadavg` and `vm_stat`. Processes were grouped by name. The script is listed below.
- `top -l 30 -s 20 -n 0` for busy CPU, physical memory and the compressor.
- `ps -axS -o time` at two moments, 167 s apart, for CPU-seconds per agent process tree.
  Process trees were rooted at each `claude --name <agent>` and `codex resume` process.
- `top -o mem -stats command,mem` for physical memory (not RSS) per group.
- `lsof -p <mdworker pid>` to see which files Spotlight was reading: a fresh worktree's
  `node_modules/mermaid`, `es-toolkit` and `happy-dom`.
- `mdfind -count -onlyin <dir> 'kMDItemContentTypeTree == "public.item"'` for indexed items,
  taken twice to get the indexing rate.
- `/usr/bin/time -l` around `npm ci`, `vitest run` (default, `--maxWorkers=4`, `--maxWorkers=2`)
  and `tsc --noEmit` in a fresh worktree of `origin/main`.
- `sqlite3 -readonly ~/.roborev/reviews.db` for review durations over the last 24 h.
- Sparkle: `scripts/lib/build-slot.sh`, `vitest.build-slot.mjs`, `vitest.pool.mjs`,
  `apps/desktop/src-tauri/src/memwatch.rs`, and its `PRD/` notes; `mdfind` on its worktrees.
- No other agent's process was stopped or changed.

Grouping rules (regex on the process name): Spotlight `mdworker|mds|spotlightknowledge`;
Claude `claude`; Codex `codex`; Rust `rustc|cargo|clippy|ld`; node `node|vitest|tsc|esbuild|vite`;
headless Chrome `Chrome for Testing`; desktop Chrome `Chrome`; `roborev`, `tmux`, `git`,
`dolt|bd`, `kitchen`.
