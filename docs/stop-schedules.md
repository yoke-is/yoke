# Schedule silence while a swarm is suspended

Yoke delegates suspension to the swarm runtime. It does not own a second scheduler.
The regression `suspend_keeps_stub_schedules_silent_until_resume_with_a_fake_clock`
in `src-tauri/src/stop.rs` drives the real `Stop` and `KitchenBridge` paths against
an executable contract double in a temporary directory. No real swarm, agent,
socket, or supervisor is opened, suspended or resumed.

The control fires a scheduled job before Stop. Stop must send
`suspend --kitchen-id i1`; five virtual one-minute deadlines then pass without
another firing. Resume must send
`open --kitchen-id i1 --resume --detach --no-wait`; exactly one overdue job fires,
not a burst of missed jobs, and normal cadence continues. A captured suspended-state response checks
that the retired “Schedules may still run” disclaimer field is absent from core state.

The double verifies Yoke's integration with the suspension contract, not the runtime's
scheduler implementation. The implementation evidence is swarm runtime revision
`a3ee9e603e255f729c3a68f4292916bd529014ed`:

- [Suspend handling](https://github.com/drodio/kitchen-plow/blob/a3ee9e603e255f729c3a68f4292916bd529014ed/src/supervisor.rs#L1164)
  clears running scheduled commands, then persists `suspended = true` and
  `closing = true` at lines 1241–1243.
- [The supervisor loop](https://github.com/drodio/kitchen-plow/blob/a3ee9e603e255f729c3a68f4292916bd529014ed/src/supervisor.rs#L2073)
  calls `tick()` only while neither closing nor suspended. Schedule firing is
  reached from that tick, so an exited/suspended supervisor cannot start a due job.
- [Command-run ownership](https://github.com/drodio/kitchen-plow/blob/a3ee9e603e255f729c3a68f4292916bd529014ed/src/schedule.rs#L287)
  kills and reaps the owned process group when an unfinished run is dropped.
- [The reopen regression](https://github.com/drodio/kitchen-plow/blob/a3ee9e603e255f729c3a68f4292916bd529014ed/src/supervisor/tests/schedules.rs#L291)
  resumes a persisted suspended state after five virtual hours and checks exactly
  one firing, then the next normal deadline. The preceding due-schedule test
  verifies that saved ticket/deadline state prevents duplicate dispatch.

The blanket disclaimer can therefore be removed for confirmed suspension. Failed
or unreachable swarms remain explicit in the stop state and bar; they are not
reported as successfully stopped. Terminals still run and remain named separately.
This is source-backed, stubbed verification, not a five-minute live lifecycle test.
