import os
from pathlib import Path
import re
import subprocess

root = Path.cwd()
source = root / "src-tauri/src/hands.rs"
original = source.read_text()
arms = [
    '        BridgeError::MaybeMade(_) => "may have been made",\n',
    '        BridgeError::ScreenDenied => "screen recording denied",\n',
]
broken = original
for arm in arms:
    assert broken.count(arm) == 1
    broken = broken.replace(arm, "")
source.write_text(broken)
try:
    result = subprocess.run(["cargo", "check", "--locked", "--lib", "--features", "dev-tools,update-e2e"], cwd=root / "src-tauri", text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    (Path(os.environ["RUNNER_TEMP"]) / "inbox-unfixed-check.log").write_text(result.stdout)
    print(result.stdout, flush=True)
    plain = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", result.stdout)
    codes = set(re.findall(r"error\[(E[0-9]+)\]", plain))
    if result.returncode != 101 or codes != {"E0004"} or not all(name in plain for name in ("MaybeMade", "ScreenDenied")):
        raise SystemExit(f"Expected only the missing BridgeError arms compile regression, got exit={result.returncode}, codes={codes}")
    print("RED CONFIRMED: the merged tree without the two arms fails E0004 for both new variants", flush=True)
finally:
    source.write_text(original)
subprocess.run(["git", "diff", "--exit-code", "5ea95cbf7cea232ca12c790761d67140df80232c", "--", "src-tauri"], check=True)
