"""Throwaway: why does `hdiutil detach` keep failing? Runs only on a CI Mac."""
import os, subprocess, sys, tempfile, time, shutil, threading
from pathlib import Path
sys.path.insert(0, "scripts")
import dmg_window as d
assert os.environ.get("GITHUB_ACTIONS") == "true"
T0 = time.time()
def say(*a): print(f"[{time.time()-T0:7.2f}]", *a, flush=True)
def sh(*a):
    t = time.time(); r = subprocess.run([str(x) for x in a], capture_output=True, text=True)
    return r.returncode, (r.stdout + r.stderr).strip().replace("\n", " | ")[:300], round(time.time() - t, 2)
def build(tmp, *apps):
    v = Path(tmp, "src"); v.mkdir()
    for a in apps or ("Yoke.app",): (v / a).mkdir()
    (v / "Applications").symlink_to("/Applications")
    dmg = Path(tmp, "Stand-in.dmg")
    subprocess.run(["hdiutil", "create", "-quiet", "-srcfolder", str(v), "-volname", "Stand-in", "-fs", "HFS+", "-format", "UDZO", str(dmg)], check=True)
    return dmg
def mount(tmp, dmg):
    rw, vol = Path(tmp, "rw.dmg"), Path(tmp, "volume"); vol.mkdir()
    subprocess.run(["hdiutil", "convert", str(dmg), "-format", "UDRW", "-o", str(rw)], check=True, stdout=subprocess.DEVNULL)
    out = subprocess.run(["hdiutil", "attach", str(rw), "-readwrite", "-nobrowse", "-noautoopen", "-noverify", "-mountpoint", str(vol)], check=True, capture_output=True, text=True).stdout
    return vol, out.split()[0]
def state(vol, dev): return f"mounted={os.path.ismount(vol)} device={'there' if os.path.exists(dev) else 'gone'}"

def held(name, hold, secs):
    with tempfile.TemporaryDirectory(prefix="dmg.", dir="/tmp") as tmp:
        vol, dev = mount(tmp, build(tmp)); d.arrange(vol)
        say(f"== {name}: {dev}")
        p = hold(vol, dev); time.sleep(0.5); end = time.time() + secs; killed = False
        for i in range(12):
            if not killed and time.time() >= end: p.kill(); p.wait(); killed = True; say("   holder gone")
            c, said, took = sh("hdiutil", "detach", vol)
            say(f"   by path: exit {c} in {took}s: {said} -> {state(vol, dev)}")
            if c == 0: break
            time.sleep(1)
        if not killed: p.kill(); p.wait()
        if os.path.exists(dev): say("   by device:", sh("hdiutil", "detach", dev), state(vol, dev))

def grab(v, dev):
    return subprocess.Popen([sys.executable, "-c", f"import os,time; os.open('{dev}', os.O_RDONLY); time.sleep(60)"])
held("a file open on the volume for 3 s", lambda v, dev: subprocess.Popen(["tail", "-f", str(v / ".DS_Store")], stdout=subprocess.DEVNULL), 3)
held("the raw device open for 3 s", lambda v, dev: grab(v, dev.replace("/dev/disk", "/dev/rdisk")), 3)
held("the block device open for 3 s", grab, 3)

# The real thing, many times under load, with what hdiutil says and who has the volume open.
n = int(os.environ.get("N", "60")); stop = threading.Event()
burn = [subprocess.Popen([sys.executable, "-c", "while True: pass"]) for _ in range(int(os.environ.get("BURN", "6")))]
churn = Path(tempfile.mkdtemp())
def files():
    i = 0
    while not stop.is_set():
        i += 1; p = churn / str(i % 400); p.write_bytes(os.urandom(4096))
threads = [threading.Thread(target=files, daemon=True) for _ in range(3)]
[t.start() for t in threads]
tries = {}
for i in range(n):
    with tempfile.TemporaryDirectory(prefix="dmg.", dir="/tmp") as tmp:
        vol, dev = mount(tmp, build(tmp))
        d.arrange(vol); first = time.time()
        for k in range(1, 41):
            c, said, took = sh("hdiutil", "detach", vol)
            if c == 0: break
            who = sh("diskutil", "unmount", vol)[1] if k >= 4 and os.path.ismount(vol) else "-"
            say(f"   run {i} try {k}: exit {c} in {took}s: {said} -> {state(vol, dev)} diskutil: {who}")
            time.sleep(1)
        tries[k] = tries.get(k, 0) + 1
        if k > 1: say(f"   run {i}: gone after {time.time()-first:.1f}s, {k} tries, last exit {c}, {state(vol, dev)}")
        if os.path.exists(dev): say("   left:", sh("hdiutil", "detach", dev), state(vol, dev))
    if time.time() - T0 > 540: say("time"); break
stop.set(); [p.kill() for p in burn]
say("tries needed -> runs", tries)
