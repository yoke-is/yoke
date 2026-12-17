# Running 100 agents on one Mac: what actually uses the machine

Measured on a maintainer's Mac (18 cores, 128 GB RAM, macOS 27.2) on 2026-12-13, 07:56–08:25 Pacific,
while the Yoke kitchen ran 10 agents: 5 Claude Code (sous, improver, ios5, ui3, perf) and 5 Codex.
Every number below comes from a command run during that window. The method and scripts are
at the end.

## The short version

1. **Load average is the wrong gate.** Over 10 minutes the 1-minute load averaged **89** (median 87,
   peak 177). The CPU was **56% busy** at the median (43–74%, with one sample above 95%). On this
   Mac the load average runs at about **9–10× the number of busy cores**, so a gate at
   "load ≈ 24" refuses new agents while about 8 cores are idle.
2. **The agents themselves are almost free.** An agent's own process (the `claude` or `codex` CLI)
   used about **0.02 cores**, whether it was thinking or idle: it mostly waits on the network.
   A Claude CLI takes about 120 MB of physical memory (330 MB RSS), a Codex CLI about 70 MB.
3. **Spotlight is the largest single CPU user, and the kitchen causes it.** `mdworker` used
   **0.8–2.2 cores on average, 5.0 at peak**, across 44 worker processes (section 1 explains the range). Spotlight indexes the
   worktrees under the kitchen's agents folder in full: **1.9 million items**, still growing by about
   62 items a second. A fresh worktree adds about 23,700 files (mostly `node_modules`), and a
   Rust `target/` adds 35,000 or more. Sparkle kept its agent worktrees under
   `~/Library/Application Support/…`, where Spotlight indexed **0** of their files.
4. **The real CPU spikes are test and build bursts, multiplied by the number of agents.** One
   `vitest run` starts 17 worker processes (one per core, minus one). A fresh Rust build costs
   401 CPU-seconds unseeded, or 142 seeded. Nothing on this Mac limits how many of these run
   at once. Sparkle had to add exactly that limit.
5. **Memory is tight, and mostly not because of the kitchen.** Physical memory was 126 of 128 GB
   used, with 29 GB in the compressor and 10.3 of 11.3 GB of swap in use. Desktop Chrome alone
   held **65 GB of physical memory** in 177 processes. The kitchen's agents, test runs, Rust
   builds and dev servers together held under 10 GB. Memory, not CPU, is what will limit
   100 agents (section 5).

## 1. What uses the CPU and memory

### Ten-minute sample (30 snapshots, 20 s apart)

`ps` reports a decaying CPU average, so these figures show the load that persists over
time. They miss very short-lived processes.

| Group | Avg cores | Peak cores | Avg RSS GB | Avg processes |
|---|---|---|---|---|
| Everything else (desktop apps and macOS daemons) | 3.01 | 5.14 | 28.2 | 1717 |
| Spotlight (`mdworker`, `mds`) | **2.19** | 4.98 | 3.9 | 44 |
| Desktop Chrome (the person's own browser) | 1.02 | 6.12 | 58.9 | 208 |
| node (vitest, tsc, vite, esbuild) | 0.93 | 4.97 | 3.1 | 20 |
| WindowServer | 0.46 | 0.73 | 0.3 | 1 |
| cargo / rustc | 0.39 | 3.37 | 0.8 | 4 |
| Claude Code CLIs (10 processes, 5 agents plus helpers) | 0.19 | 0.56 | 3.2 | 10 |
| `searchpartyd` (macOS system daemon) | 0.15 | 1.00 | 0.0 | 1 |
| Codex CLIs and app server | 0.09 | 0.18 | 1.1 | 14 |
| bd / dolt | 0.04 | 0.56 | 0.1 | 1 |
| git | 0.03 | 0.37 | 0.1 | 13 |
| tmux | 0.03 | 0.05 | 0.0 | 2 |
| kitchen supervisor | 0.02 | 0.09 | 0.0 | 1 |
| headless Chrome (agents' screenshots) | 0.01 | 0.30 | 0.7 | 5 |
| roborev | 0.01 | 0.17 | 0.1 | 1 |

In "everything else", one item stands out: `mediaanalysisd`, a macOS daemon, used **1.6 cores**
over a 167-second CPU-time window. `lsof` showed it reading the person's photo library, not
the agents' files.

### CPU time per agent

Over 167 seconds, measured from the CPU time each process had used: each Claude agent's own
process tree used 3–4 CPU-seconds (about 0.02 cores). The sous used 13 (0.07 cores). Each
Codex agent used about 3 (0.02 cores). Over the same window Spotlight used 137 CPU-seconds,
desktop Chrome 109 and `mediaanalysisd` 275.

This misses CPU used by processes that started and ended between the two readings: an
agent's short-lived children, such as a test run, and most `mdworker` processes, which live
for seconds. So Spotlight's 137 CPU-seconds (0.8 cores) is a lower bound. The 2.2 cores in
the table above comes from `ps`'s decayed `%cpu`, which is approximate. The real figure lies
between the two. The cost of an agent's heavy steps is measured directly in the next table.

### Cost of one agent's heavy steps (measured in a fresh worktree, under the load above)

| Step | Wall | CPU | Processes / memory |
|---|---|---|---|
| `npm ci` (warm npm cache) | 2.2 s | 6 CPU-s | adds 23,670 files that Spotlight then indexes |
| `vitest run`, default pool (5 runs) | median 12.1 s (11.8–13.2) | median 43 CPU-s (36–52) | **20 processes** (17 workers), up to 540 MB each |
| `vitest run --maxWorkers=4` (4 runs) | median 14.5 s (14.1–14.9) | median 30 CPU-s (29–31) | 4 workers |
| `tsc --noEmit` | 2.0 s | 4 CPU-s | 600 MB |
| Rust build + test build + clippy, fresh worktree | 70–135 s | 142 CPU-s seeded, 401 unseeded | rustc peaks at about 2.3 GB per process |
| vite dev server left running | stays up | ~0 | about 240 MB each; 5 were running, 4 to 14 minutes old |

The Rust figures come from the build-cache work on 2026-12-12 (the per-checkout `build-dir` in
`.cargo/config.toml` and the `seed` script). This task changed only docs, so it ran no Rust
build.

### Memory

- `top`: 126 GB used, 10 GB wired, **29 GB compressor**, 0.5 GB unused. The compressor grew
  from 24 GB to 29 GB during the 10 minutes. Swap used: 10.3 GB of 11.3 GB. The swap-out
  counter (`vm_stat` Swapouts) did not move during the window. `kern.memorystatus_level` read
  69, which macOS counts as no pressure: much of the "used" memory is file cache and
  compressible pages. I did not measure how much of it could be reclaimed.
- Physical memory by owner (`top` MEM column): desktop Chrome **64.7 GB**,
  WindowServer 4.3 GB, WebKit 2.0 GB, a text editor 1.7 GB, esbuild (vite) 1.2 GB,
  the Yoke app 1.2 GB, Claude CLIs about 0.12 GB each, Codex CLIs about 0.07 GB each.

## 2. Is load average the right gate? No.

In 20 `top` samples, 20 seconds apart:

| | min | median | max |
|---|---|---|---|
| 1-minute load | 47 | 87 | 177 |
| CPU busy | 43% | 56% | 100% (once) |

The load was 9–10 times the number of busy cores: 10.4 in the `ps` samples, and 87 ÷ (0.56 × 18)
≈ 8.6 in the `top` samples. Load on macOS counts *runnable threads*, and the processes running
here have many threads that wake in bursts. Single snapshots caught **155 desktop Chrome
processes runnable at once**, and 10–13 Spotlight workers. Those bursts raise the 1-minute load
without keeping cores busy. An agent waiting on the model API adds nothing to load. A
`vitest run` adds 17 runnable threads for 12 seconds. The load average therefore mixes
"18 cores fully busy" with "200 threads woke for a moment". It cannot tell how many more agents
fit.

Sparkle reached the same conclusion. It allowed load to refuse new agents only at a high
multiple of the core count, and even then only to hold the fleet at its current size. The
decision it actually acted on was memory, plus a separate limit on heavy builds (section 4).

### The gate to use instead

Admit agents on **memory**, limit **heavy work** separately, and use **busy CPU** only as a
brake:

1. **Admit a new agent** when all of these hold:
   - memory: `kern.memorystatus_level` ≥ 25, and the `vm_stat` Swapouts counter rose by fewer
     than 1,000 pages over the last 5 minutes. (Swap *size* is useless here: it already sat at
     10.3 of 11.3 GB. The swap-out *rate* was zero.) These thresholds are a starting point:
     they have not been tested on this Mac under load;
   - CPU: the median busy CPU over the last 2 minutes is under 85%. Take 24 readings, 5 s apart,
     of `100 − idle` (each from `top -l 2 -n 0 -s 5`'s second sample, or the difference between
     two `host_processor_info` readings). Do not use `vm.loadavg`.
2. **Do not cap the agent count by CPU.** An agent's own process costs about 0.02 cores;
   100 of them cost about 2 cores. The CPU check above only pauses new admissions while the
   machine is genuinely busy.
3. **Gate heavy steps with a machine-wide slot limit** (fix 1 below): cargo, `vitest run`,
   `tsc`, `vite build`, `npm ci` and headless Chrome screenshots. Agents beyond the slot count
   wait in the queue for a slot. They don't add CPU load.
4. If a load number must stay for display, show it as load ÷ cores and never refuse on it.

## 3. Work each agent repeats

At 08:05 under the kitchen's agents folder:

| What | Count | Size |
|---|---|---|
| Folders (worktrees and clones) | 121 | |
| `node_modules` copies | 79 | **23.3 GB**, about 23,700 files each (≈1.8 M files in total) |
| per-worktree `src-tauri/target/` (from before the shared build-dir) | 53 | **101 GB** |
| `.build-cache/cargo/*` build-dirs | 61 | **332 GB** |
| Spotlight-indexed items under this folder | **1.9 M** | |
| Worktrees whose git index changed in the last 6 h | 21 | |

- **Spotlight.** It indexes worktree folders in full: `yoke-core/src-tauri/target` had
  35,505 indexed items and `yoke-core/node_modules` 6,576. `.build-cache` (a hidden folder)
  has **0** indexed items, out of about 14,700 files per build-dir. My own new worktree went from
  0 to 25,426 indexed items in about 16 minutes (08:01 to 08:17). That is more than its 23,670
  files because the count also includes folders. Over 2 minutes Spotlight indexed about 62 items
  a second while `mdworker` used about 2.2 cores, which works out to 28–77 items per
  CPU-second (using 2.2 or 0.8 cores, the two ends of the Spotlight range in section 1). At
  that rate a fresh worktree's 25,400 items cost about **330–910 CPU-seconds of indexing**,
  compared with 142 for a seeded Rust build. This is a rough estimate: it combines a 2-minute
  indexing rate with a CPU range from a different window, and assumes all `mdworker` CPU went
  to these files. It is not a direct measurement of one worktree.
- **`node_modules` per worktree.** `npm ci` is cheap (2 s with a warm cache). What costs is the
  23,700 new files Spotlight indexes afterwards.
- **Rust builds.** Each checkout has its own build-dir, seeded copy-on-write from a warm main
  build. That brought a fresh build from 401 to 142 CPU-seconds. The 101 GB of old
  per-worktree `target/` folders are leftovers: not rebuilt, but indexed.
- **Test runs.** `vitest` sizes its pool to the core count on every run. Five agents testing at
  the same time start 85 workers; 100 agents start 1,700.
- **Dev servers and file watchers.** 5 `vite` dev servers (with esbuild and a file watcher each)
  were left running after UI checks, 4–14 minutes old.
- **MCP servers.** There are none per agent. The only MCP server in the kitchen is the sous's
  `plow mcp`. Agents start no node MCP children.
- **Stuck git probes.** 36 `git … for-each-ref` processes (12 groups of three), up to 34 hours
  old, belong to Claude agents. They are asleep: they use no CPU and a little memory each.
- **roborev.** 4 workers; 1,021 reviews in the last 24 h, about 24 s each, 1 s average queue
  wait: about 7% busy. At 100 agents, expect about 70% busy and queues at peaks.

## 4. How Sparkle ran 100 agents

Read from the local Sparkle checkout (read-only). In summary:

- **A machine-wide limit on heavy builds.** A small shell semaphore allowed about cores ÷ 3
  heavy builds at once (6 on this Mac). It let work through whenever the limiter itself
  failed, and reclaimed slots whose holder had died. It used `mkdir` as the lock, because macOS
  has no `flock` command. Its notes record why it was added: at about 20 agents, concurrent
  builds drove load into the hundreds and the machine into swap.
- **One slot per test run.** Every `vitest run` took a slot from the same pool, after
  Sparkle counted 25 concurrent `vitest` runs during a load spike.
- **A cap on workers per run.** Sparkle measured 13 concurrent runs × 17 workers, about 221 node
  processes, pushing the machine to about 99 GiB and jetsam (macOS killing processes for
  memory), and capped vitest workers per run.
- **Admission on memory first.** New agents were admitted on memory first, budgeting about
  1.5 GB per agent and keeping swap headroom. The CPU run queue could only hold the fleet at
  its current size. Every path that started agents had to draw on this one budget.
- **Worktrees Spotlight ignores.** Agent worktrees lived under
  `~/Library/Application Support/ai.sparkle.desktop/worktrees/` (196 of them), plus a
  pre-warmed worktree pool. `mdfind` finds **0** items in a full Sparkle agent worktree. The
  main clone's `apps/` folder, in an ordinary folder in the home directory, has 39,494.
- **A shared Rust compile cache** (sccache), so worktrees did not each rebuild the Rust target
  from cold. Yoke's seeded build-dir does the same job.

So Sparkle did not run 100 agents by having a stronger machine. It ran them because almost
all of an agent's time is a network wait, and it limited the parts that are not: builds, test
runs and indexing.

## 5. Fixes, ranked

| # | Fix | Expected saving | Effort | Risk |
|---|---|---|---|---|
| 1 | **Machine-wide heavy-work slots**: about 6 slots shared by cargo, vitest, tsc, vite build, npm ci and headless Chrome. When the limiter fails, it lets the work through. Write it fresh for Yoke from the idea above: porting Sparkle's files would need a person's approval and Apache-2.0 attribution (`NOTICE-sparkle`). | Caps bursts at about 6 heavy jobs and stops 100 × 17-worker test runs. This is what makes the other fixes safe | M: one script, a vitest `globalSetup`, and a house rule to wrap cargo | Low–medium: a queued build waits longer, so it must let work through rather than hang |
| 2 | **Replace the load-average gate** with the memory + busy-CPU gate in section 2. **Only together with fix 1**: without slots, admitting more agents admits more concurrent builds. | Agents stop being refused while about 8 cores sit idle. The agent count is then limited by memory | S: a sous rule or kitchen setting | Medium without fix 1, low with it |
| 3 | **Keep Spotlight out of worktrees.** The Mac's owner adds the agents' folder to System Settings → Spotlight → Privacy (a click only they can make), or the house rule creates worktrees under a hidden parent such as `<agents folder>/.wt/<bead>-<ticket>`. Tested here with four probe folders of 5 files each: a plain folder got 5 indexed, a folder holding a `.metadata_never_index` file also got 5 (macOS ignores that marker), and both a `x.noindex` folder and a `.hidden` folder got 0. `.build-cache` (roughly 900,000 files) also has 0 indexed. The plain folder was indexed at 08:17 while the `.noindex` and hidden folders, made at the same moment, still had 0. Only probe folders were tested: confirm with one real worktree (with `node_modules`) under `.wt/` or `wt.noindex/` before changing the rule. | 0.8–2.2 cores on average and up to 5 at peak, and about 330–910 CPU-s per new worktree (an estimate, see section 3). Also stops re-indexing 1.9 M items | S | Low: you can no longer find code with Spotlight. `rg` and `git grep` still work |
| 4 | **Cap vitest workers per run** (`test.maxWorkers: 4` in `vite.config.ts` when `CI` is unset) | Per run: median CPU 43 → 30 CPU-s (about −30%) and 17 → 4 worker processes (up to about 7 GB less peak memory: 13 workers × up to 540 MB); median wall time 12.1 → 14.5 s | S | Low. CI keeps full speed |
| 5 | **Delete stale build output**: the 53 old per-worktree `src-tauri/target/` folders (101 GB), and the `node_modules` of worktrees idle for more than 2 days. Remove worktrees when their PR merges. | Disk (100+ GB), and 1 M or more fewer items for Spotlight to keep indexed | S: a cleanup script run by the sous. Never delete a live agent's worktree | Medium if it touches a worktree in use. Check that no agent's process has it as its working folder |
| 6 | **Stop dev servers after UI checks** (kill the `vite` started for the dev mock once the screenshot is taken) | About 240 MB and a file watcher per server (5 were left running) | S: a house rule, or a helper that runs vite only for the check | Low |
| 7 | **Raise roborev workers to 8** when the kitchen passes about 40 agents | Keeps review queue wait near today's 1 s | S: `max_workers` (the owner's config: theirs to change) | Low; reviews are network-bound |
| 8 | **Outside the kitchen:** desktop Chrome (65 GB physical memory), `mediaanalysisd` (1.6 cores) and `searchpartyd` (up to 1 core) | Chrome's 65 GB is the largest block of memory that 100 agents could use | the owner's choice | n/a |
| 9 | **Stuck `git for-each-ref` probes** (36 processes, up to 34 h old) | Small (memory and process count only) | Report upstream; reaping them is the owning agent's job | Low |

### Memory budget for 100 agents (estimate)

- Agent processes: measured 0.12 GB (Claude) and 0.07 GB (Codex) per agent, mostly while
  waiting. Allow for children (shells, git, a dev server or headless Chrome) and for a working
  agent's larger context: **assume** 0.5 GB per agent, which is 50 GB for 100. This is an
  assumption, not a measurement: replace it with what the step-wise test below shows.
  Sparkle budgeted 1.5 GB per agent, which would be 150 GB, more than the Mac has.
- Heavy slots: 6 at once, up to about 14 GB (6 × 2.3 GB rustc in the worst case).
- Today the desktop apps hold at least 74 GB of physical memory: Chrome 64.7, WindowServer 4.3,
  WebKit 2.0, a text editor 1.7 and the Yoke app 1.2.

So, under that assumption, 100 agents fit only if about 65 GB (50 + 14) is free for the kitchen. That means closing most of
desktop Chrome's tabs, or running fewer agents. With Chrome as it is today, the memory gate
will stop admitting well before 100. The gate is designed to do exactly that. Check this by
raising the cook count in steps of 20, watching the memory level, swap-out rate, busy CPU and
the slot queue at each step.

## Method

- Every 20 s for 10 min (30 snapshots), with this script:

  ```bash
  out=$1; mkdir -p "$out"
  for i in $(seq 1 30); do
    ts=$(date +%s)
    sysctl -n vm.loadavg > "$out/load.$ts"
    ps -axo pid=,ppid=,pcpu=,rss=,state=,comm= > "$out/ps.$ts"
    vm_stat > "$out/vm.$ts"
    sleep 20
  done
  ```

  Each process went to the first group whose regex matched its path or name, in this order:
  Spotlight `mdworker|/mds($|_)|mds_stores|spotlightknowledge|corespotlight`; Claude
  `(^|/)claude$`; Codex `codex`; Rust `rustc|cargo|clippy|rust-analyzer|build-script|/ld$|ld64|cc1|clang`;
  node `(^|/)node$|vitest|tsc|esbuild|vite`; headless Chrome `Chrome for Testing`; desktop
  Chrome `Chrome|chrome`; roborev `roborev`; tmux `tmux`; git `(^|/)git(-|$)`; bd `dolt|(^|/)bd$`;
  shells; the kitchen `kitchen`; everything else. Per group, `pcpu` was summed and divided by 100
  to give cores (an approximation: macOS's `%cpu` is a decayed average), and `rss` was summed.
- `top -l 30 -s 20 -n 0` for busy CPU, physical memory and the compressor.
- `ps -axS -o pid,ppid,time,args` at two moments, 167 s apart, for CPU-seconds per agent
  process tree. Trees were rooted at each `claude --name <agent>` and `codex resume` process.
- `top -l 1 -o mem -stats pid,command,mem` for physical memory (not RSS) per group.
- `lsof -p <mdworker pid>` to see which files Spotlight was reading: a fresh worktree's
  `node_modules/mermaid`, `es-toolkit` and `happy-dom`.
- `mdfind -count -onlyin <dir> 'kMDItemContentTypeTree == "public.item"'` for indexed items,
  taken twice 129 s apart to get the indexing rate.
- `/usr/bin/time -l` around `npm ci`, `vitest run` (5 default runs, 4 with `--maxWorkers=4`) and
  `tsc --noEmit` in a fresh worktree of `origin/main`.
- `sqlite3 -readonly ~/.roborev/reviews.db` for review durations over the last 24 h.
- Sparkle: its build-slot script, vitest pool and slot setup, its memory watcher and its
  progress notes, read in the local checkout; `mdfind` on its worktrees.
- No other agent's process was stopped or changed.
