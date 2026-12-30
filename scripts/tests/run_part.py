"""Run one part of a slow unittest file, so its parts can run side by side.

    python3 -B scripts/tests/run_part.py FOLDER FILE PART PARTS SECONDS

Part 0 of 4 is every fourth test from the first. Past SECONDS it stops, and names the test that was running and those that never started.
"""
import os
import signal
import sys
import threading
import unittest


def tests(suite):
    for one in suite:
        yield from tests(one) if isinstance(one, unittest.TestSuite) else [one]


def main(folder, name, part, parts, seconds):
    mine = list(tests(unittest.defaultTestLoader.discover(folder, name)))[int(part)::int(parts)]
    if not mine:
        sys.exit(f"no tests in part {part} of {name}")
    left = [test.id() for test in mine]
    running = []

    class Result(unittest.TextTestResult):
        def startTest(self, test):
            left.remove(test.id())
            running[:] = [test.id()]
            super().startTest(test)

        def stopTest(self, test):
            super().stopTest(test)
            running.clear()

    def stop():
        try:
            # A test may have replaced sys.stderr.
            print(f"\nSTOPPED after {seconds} s. Running: {', '.join(running) or 'none'}. Not started ({len(left)}): {', '.join(left) or 'none'}",
                  file=sys.__stderr__, flush=True)
        finally:
            # The whole group: a command a test left running would hold the caller's pipes open, and this report with them.
            os.killpg(0, signal.SIGKILL)

    if os.getpgrp() != os.getpid():  # a session's first process leads its group already, and may not ask again
        os.setpgrp()
    limit = threading.Timer(float(seconds), stop)
    limit.daemon = True
    limit.start()
    ran = unittest.TextTestRunner(resultclass=Result, verbosity=2).run(unittest.TestSuite(mine))
    limit.cancel()
    sys.exit(not ran.wasSuccessful())


if __name__ == "__main__":
    main(*sys.argv[1:])
