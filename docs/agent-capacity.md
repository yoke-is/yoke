# Available agent room

Settings → Agent capacity measures additional headroom on this Mac and each distinct host in saved projects when the person presses **Estimate available room**. It does not hire, retire, pause or schedule agents.

The host-only `capacity_estimate` command returns `{ agents, complete, hosts: [{ host, agents }] }`. A host with no usable measurement has `agents: null`; `complete: false` means the total covers only measured hosts. Remote measurements use the existing SSH bridge and a 10-second command timeout. No hostnames or shell commands come from the request. Stop refuses new measurements, including remote connections. Hosts are distinct by saved SSH name; aliases for the same physical Mac can overcount, so use one saved name per Mac.

The estimate reserves 20 percentage points of macOS memory headroom and 15 percentage points of CPU idle time, then budgets 2 GiB and one quarter core per additional interactive agent. The smaller memory/CPU result wins and rounds down. CPU idle comes from the second `iostat` sample, not the since-boot sample or load average. This is a heuristic for interactive agents: build jobs still use the separate heavy-job slot gate. It is not a benchmark or a guarantee of total machine capacity.

The allocation UI may use this API as its starting estimate. A person’s allocation override belongs to that UI; refreshing this measurement must not overwrite it.
