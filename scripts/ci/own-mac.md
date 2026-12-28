# Our own CI Mac

GitHub runs five macOS jobs at once for us, so the merge queue waits for Macs. One leg, `build-and-test (voice)` (Rust build, tests and clippy), can run on a self-hosted Mac instead. Everything else stays on GitHub's.

## When a job goes there

`own-mac-leg.sh` decides, in `ci.yml`'s `changes` job. All of these must hold, and any doubt means GitHub's Macs:

- the event is `merge_group`;
- the repository variable `YOKE_OWN_MAC` is `on`;
- the entry is first in the queue, so there is one job at a time and it holds one pull request;
- that pull request comes from a branch of this repository, not a fork.

The leg with the script tests never goes there: it mounts disk images, which must not happen on a person's Mac.

## What keeps other jobs off it

This repository is public, and a pull request runs its own copy of a workflow, so a condition in `ci.yml` protects nothing. Two things do:

- **The Mac refuses.** The runner calls `own-mac-job-started.sh` before every job. It ends any job that isn't this repository's merge queue or a push to its main, before the job's first step.
- **Outside contributors' runs wait for approval.** Settings, Actions, General: "Require approval for all external contributors".

A merge queue job does run the queued pull request's code on that Mac, so what is queued has to be reviewed first. The runner has a standard macOS user of its own, with no sign-ins or keys in it. `own-mac-job-completed.sh` empties the checkout after each job; downloaded crates stay in `~/.cargo`.

## Turn it off

`gh variable delete YOKE_OWN_MAC`. New entries go to GitHub's Macs. An entry already waiting for our Mac keeps waiting: take it out of the queue and put it back. Do this whenever that Mac is off or offline, because there is no fallback.

After a restart, a Mac with FileVault stays offline until someone unlocks it and signs in as the runner's user.

## Set one up

As a standard user made for it, signed in on that Mac (use Fast User Switching, and leave it signed in):

1. Install Rust with rustup, at the version in `.github/actions/rust/action.yml`, and Node 22. Some Rust tests start Node.
2. Copy `own-mac-job-started.sh` and `own-mac-job-completed.sh` to `~/own-mac-hooks`. Copy them again whenever they change here.
3. Unpack the [runner](https://github.com/actions/runner/releases) in `~/actions-runner`. In its `.env`, set `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` to those two files. Do this before it first starts.
4. Run `./config.sh` with the label `yoke-bravo`, with Rust and Node on `PATH`: it saves that `PATH` for jobs.
5. Run `./svc.sh install`. Add `SoftResourceLimits` with `NumberOfFiles` 65536 to the plist it names: macOS gives a service 256 open files, and hundreds of Rust tests then fail. Load it with `launchctl bootstrap gui/$(id -u) PLIST`.

To remove it: delete the variable, `./svc.sh uninstall`, then `./config.sh remove`.
