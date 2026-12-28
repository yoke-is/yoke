#!/bin/bash
# Runs on our own CI Mac before each job, from the runner's ACTIONS_RUNNER_HOOK_JOB_STARTED. Lets a job
# start only for the merge queue or a push to main in yoke-is/yoke. Everything else is refused, every
# pull request above all: this repository is public, and a pull request runs its own copy of a
# workflow, so a condition in ci.yml can't keep one off this Mac. The queue also sends a push for its
# gh-readonly-queue/ branch, which is refused too.
#
# A refusal ends the runner's process for this job. Exiting non-zero isn't enough: the runner then
# still runs an action's setup step and any step marked `if: always()` (actions/runner#2811). The
# runner itself stays up, and GitHub shows the job as failed.
#
# A job can't reach this script through its workflow's `env:` (BASH_ENV, say): the runner gives a hook
# its own environment and the GITHUB_* and RUNNER_* values, and adds `env:` only to a job's steps
# (JobHookProvider.cs and ActionRunner.cs in actions/runner 2.339.1).
#
# It also refuses a job that own-mac-worker.py didn't start, as after an update of the runner put its own
# worker back: that job would have no environment of its own.
#
# Anything unexpected refuses too. The file name has to end in .sh, or the runner won't run it. The Mac
# uses its own copy, outside the checkout: after a change here, copy it there again.
trap '' HUP INT TERM # A job cancelled meanwhile is refused all the same.
PATH=/usr/bin:/bin
allowed=
finish() {
  [ -z "$allowed" ] || exit 0
  echo "Refused: this Mac runs only yoke-is/yoke's merge queue and pushes to its main."
  sleep 2 # For the runner to send that line to GitHub.
  kill -KILL "$PPID"
  exit 1
}
trap finish EXIT

why=$(env -i /usr/bin/perl -MJSON::PP -e '
  use strict; use warnings;
  my ($repo, $event, $file, $own) = @ARGV;
  my $ours = "yoke-is/yoke";
  open(my $in, "<", $file) or die "no event file\n";
  local $/;
  my $e = decode_json(<$in>);
  die "no environment of its own\n" unless $own eq "1";
  die "another repository\n" unless $repo eq $ours && $e->{repository}{full_name} eq $ours;
  if ($event eq "merge_group") {
    my $group = $e->{merge_group};
    die "not a queue for main\n" unless $group->{base_ref} eq "refs/heads/main"
      && $group->{head_ref} =~ m{\Arefs/heads/gh-readonly-queue/main/pr-[0-9]+-[0-9a-f]{40}\z};
  } elsif ($event eq "push") {
    die "not a push to main\n" unless $e->{ref} eq "refs/heads/main";
  } else {
    die "not the merge queue or a push\n";
  }
  print "ok";
' "$GITHUB_REPOSITORY" "$GITHUB_EVENT_NAME" "$GITHUB_EVENT_PATH" "${OWN_MAC_JOB:-}" 2>&1) || true
if [ "$why" = ok ]; then allowed=1; else echo "Why: $why"; fi
