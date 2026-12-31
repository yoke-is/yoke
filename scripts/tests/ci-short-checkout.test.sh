#!/bin/bash
# Every ci.yml job with a limit of 5 minutes or less tries its checkout twice. A checkout can hang on
# GitHub's side: one took a format job's whole 5 minutes, and that failed a merge group whose other
# checks all passed.
set -uo pipefail
cd "$(dirname "$0")/../.."
python3 -I - "${1:-.github/workflows/ci.yml}" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
jobs = re.split(r"(?m)^  (?=[\w-]+:\s*$)", text[re.search(r"(?m)^jobs:\s*$", text).end():])[1:]
want = """      - uses: actions/checkout@v4
        id: checkout
        timeout-minutes: 1
        continue-on-error: true
      - name: Check out again if the first try hung or failed
        if: steps.checkout.outcome != 'success'
        uses: actions/checkout@v4
"""
short = bad = 0
for job in jobs:
    name = job.split(":", 1)[0]
    limit = re.search(r"(?m)^    timeout-minutes: (\d+)", job)
    if not limit or int(limit[1]) > 5 or "actions/checkout@" not in job:
        continue
    short += 1
    ok = want in job and job.count("actions/checkout@") == 2
    bad += not ok
    print("ok  " if ok else "FAIL", name, "tries its checkout twice")
if not short:
    print("FAIL found no job with a limit of 5 minutes or less")
sys.exit(1 if bad or not short else 0)
PY
