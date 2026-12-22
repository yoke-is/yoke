# Available agent room

Settings → Your Macs shows each Mac's room for more agents. That room is the headroom estimate below, capped by the Mac's capacity minus the agents it already runs, so a Mac never reads more room than it has places left. Nothing here hires, retires, pauses or schedules agents.

The Owner-only `capacity_estimate` command measures this Mac and each distinct host in saved projects. It returns `{ agents, capacity, complete, hosts: [{ host, agents, capacity }] }`: `agents` is the uncapped headroom estimate and `capacity` is how many agents the Mac can run at once. A host with no usable measurement has `null` for both; `complete: false` means the totals cover only measured hosts. Remote measurements use the existing SSH bridge and a 10-second command timeout. No hostnames or shell commands come from the request. Stop refuses new measurements, including remote connections. Hosts are distinct by saved SSH name; aliases for the same physical Mac can overcount, so use one saved name per Mac.

The headroom estimate reserves 20 percentage points of macOS memory headroom and 15 percentage points of CPU idle time, then budgets 2 GiB and one quarter core per additional interactive agent. The smaller memory/CPU result wins and rounds down. CPU idle comes from the second `iostat` sample, not the since-boot sample or load average. This is a heuristic for interactive agents: build jobs still use the separate heavy-job slot gate. It is not a benchmark or a guarantee of total machine capacity.

The Split agents across projects dialog reads `capacity` from this command as its total. A person's allocation override belongs to that dialog; refreshing the measurement must not overwrite it.
