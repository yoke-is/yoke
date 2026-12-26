#!/bin/bash
# Runs on our own build Mac before each job, from the runner's ACTIONS_RUNNER_HOOK_JOB_STARTED. Lets
# a job start only if it is yoke-is/yoke's own: a pull request from a branch of that repository, or a
# push, a schedule or a run started by hand there. Everything else is refused, a fork's pull request
# above all. So is a merge queue group: it can hold a fork's commits, and its event doesn't say.
#
# A refusal ends the runner's process for this job. Exiting non-zero isn't enough: the runner then
# still runs an action's setup step and any step marked `if: always()` (actions/runner#2811). The
# runner itself stays up, and GitHub shows the job as failed.
#
# A job can't reach this script through its workflow's `env:` (BASH_ENV, say): the runner gives a hook
# its own environment and the GITHUB_* and RUNNER_* values, and adds `env:` only to a job's steps
# (JobHookProvider.cs and ActionRunner.cs in actions/runner 2.339.1).
#
# Anything unexpected refuses too. The file name has to end in .sh, or the runner won't run it.
trap '' HUP INT TERM # A job cancelled meanwhile is refused all the same.
PATH=/usr/bin:/bin
allowed=
finish() {
  [ -z "$allowed" ] || exit 0
  echo "Refused: this Mac runs only yoke-is/yoke's own jobs, never a fork's."
  sleep 2 # For the runner to send that line to GitHub.
  kill -KILL "$PPID"
  exit 1
}
trap finish EXIT

why=$(env -i /usr/bin/perl -MJSON::PP -e '
  use strict; use warnings;
  my ($repo, $event, $file) = @ARGV;
  my $ours = "yoke-is/yoke";
  open(my $in, "<", $file) or die "no event file\n";
  local $/;
  my $e = decode_json(<$in>);
  die "another repository\n" unless $repo eq $ours && $e->{repository}{full_name} eq $ours;
  if ($event eq "pull_request") {
    my $head = $e->{pull_request}{head}{repo} or die "the fork is gone\n";
    die "a fork\n" unless $head->{full_name} eq $ours && $head->{id} == $e->{repository}{id};
  } elsif ($event !~ /\A(?:push|schedule|workflow_dispatch)\z/) {
    die "an event that is not allowed\n";
  }
  print "ok";
' "$GITHUB_REPOSITORY" "$GITHUB_EVENT_NAME" "$GITHUB_EVENT_PATH" 2>&1) || true
if [ "$why" = ok ]; then allowed=1; else echo "Why: $why"; fi
