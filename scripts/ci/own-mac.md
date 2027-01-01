# Our own CI Mac

GitHub runs five macOS jobs at once for us, so the merge queue waits for Macs. One leg, `build-and-test (voice)` (Rust build, the tests only that build has, a share of the rest, and clippy), can run on a self-hosted Mac instead. Everything else stays on GitHub's.

## When a job goes there

`own-mac-leg.sh` decides, in `ci.yml`'s `changes` job. All of these must hold, and any doubt means GitHub's Macs:

- the event is `merge_group`;
- the repository variable `YOKE_OWN_MAC` is `on`, or `on` and a time;
- no job there ran out of time in the last 100 cancelled queue runs, counting only those since that time if there is one;
- the entry is first in the queue, so there is one job at a time and it holds one pull request;
- that pull request comes from a branch of this repository, not a fork;
- it changes nothing that could alter what the `speech_render` test finds, which only this leg runs and our Mac can't: the speech code or that test, `voice-tests.sh`, a Cargo file, `build.rs`, `.cargo/`, a `rust-toolchain` file or `.github/`.

The leg with the script tests never goes there: it mounts disk images, which must not happen on a person's Mac.

## What keeps other jobs off it

This repository is public, and a pull request runs its own copy of a workflow, so a condition in `ci.yml` protects nothing. Two things do:

- **The Mac refuses.** The runner calls `own-mac-job-started.sh` before every job. It ends any job that isn't this repository's merge queue or a push to its main, before the job's first step.
- **Outside contributors' runs wait for approval.** Settings, Actions, General: "Require approval for all external contributors".

## What keeps one job from the next

A merge queue job runs the queued pull request's code on that Mac, so what is queued has to be reviewed first. Jobs share one macOS user, so each gets an environment of its own: `own-mac-worker.py` stands in for the runner's `Runner.Worker`, which the runner starts once per job.

- **Copied for the job, deleted after it:** the runner, the checkout, the home folder, the temporary folder, and Rust, Node and the downloaded crates. No cache carries over: what a job downloads or changes goes with it.
- **A sandbox lets it write nowhere else** but macOS's two shared temporary folders, which some tools use whatever `TMPDIR` says. What it adds there is deleted with the rest, and what was there it can't change. One kind stays: macOS closes every `TemporaryItems` in a folder of the user's temporary folder to what launchd starts, the runner included, and its services make them in their own folders there at any time. A job can neither read nor write in those. It also can't have macOS start something later or outside it, change settings, use the keychain or signal the runner, and it can't read the runner's sign-in. The runner's own worker program does reach the macOS security service behind the keychain, because its connection to GitHub needs it. A job that sets out to could put its own program in that one's place and make macOS ask for a password on that Mac's screen, but it still can't read that user's keychain files or the Mac's own, which hold its Wi-Fi passwords.
- **Every process it started is ended,** including ones that cut themselves loose.

A few Rust tests can't run in a sandbox: they start a sandbox of their own, `top`, or an app. `own-mac-skip.txt` lists them. All but `speech_render` are in both builds, so the "default features" leg runs them on GitHub's Macs and the voice leg doesn't (`voice-tests.sh`): `voice-leg-share.txt`, its share of the rest, names none of their modules. `speech_render` is on the list because macOS's speech engine doesn't work in a sandbox, so `voice-tests.sh` leaves it out on our Mac and `ci-gate`'s log says so. It never leaves out a library test: one that only the voice build has would run nowhere. Entries that could change its result stay on GitHub's Macs (above).

A job doesn't start when its environment can't be made or the last one can't be cleared. GitHub shows it as failed within a minute, and `~/actions-runner/_diag/Runner_*.log` has the reason. What stays shared is the Mac itself: its network, what a job can read outside its own folder, which must hold no secrets, and macOS's own services for that user, of which the sandbox closes the ones known to start or keep things.

## Turn it off

`gh variable delete YOKE_OWN_MAC`. New entries go to GitHub's Macs. An entry already waiting for our Mac keeps waiting: take it out of the queue and put it back. Do this whenever that Mac is off or offline, because there is no fallback.

A job there gets 30 minutes; a healthy one took about 9 before it also ran the modules in `voice-leg-share.txt`. Measure it again when that Mac is next turned on, and raise the limit here, in `ci.yml` and in `own-mac-leg.sh` if it comes near 28. After one runs out of time, new entries go to GitHub's Macs by themselves, until 100 later queue runs have been cancelled (hours, on a busy day). So turn it off or fix the Mac before then. GitHub shows that job as cancelled. Once the Mac is fixed, turn it on again with the time, so the old job no longer counts: `gh variable set YOKE_OWN_MAC --body "on $(date -u +%Y-%m-%dT%H:%MZ)"`.

After a restart, a Mac with FileVault stays offline until someone unlocks it and signs in as the runner's user.

## Set one up

As a standard user made for it, signed in on that Mac (use Fast User Switching, and leave it signed in):

1. Make `~/own-mac` and copy `own-mac-worker.py` and `own-mac-job-started.sh` there. Copy them again whenever they change here.
2. Install Rust with rustup, at the version in `.github/actions/rust/action.yml`, and Node 22, then move them to `~/own-mac/home` as `.cargo`, `.rustup` and `node22`. Some Rust tests start Node. Run `cargo fetch` once with `CARGO_HOME` there, so jobs don't download every crate.
3. Unpack the [runner](https://github.com/actions/runner/releases) in `~/actions-runner`. In its `.env`, set `ACTIONS_RUNNER_HOOK_JOB_STARTED` to `~/own-mac/own-mac-job-started.sh`, with the full path. Do this before it first starts.
4. Run `./config.sh` with the label `yoke-bravo` and `--disableupdate`: an update would put the runner's own worker back, and every job would then be refused.
5. Copy `bin`, `externals` and `.runner` from there to `~/own-mac/runner`, and nothing else: `.credentials` and `.credentials_rsaparams` are the sign-in. Then replace `~/actions-runner/bin/Runner.Worker` with a link to `~/own-mac/own-mac-worker.py`.
6. Run `./svc.sh install`. Add `SoftResourceLimits` with `NumberOfFiles` 65536 to the plist it names: macOS gives a service 256 open files, and hundreds of Rust tests then fail. Load it with `launchctl bootstrap gui/$(id -u) PLIST`.

GitHub stops sending jobs to a runner more than 30 days behind its newest version. To update, stop the service, unpack the new version over `~/actions-runner`, and do step 5 again.

To remove it: delete the variable, `./svc.sh uninstall`, then `./config.sh remove`.
