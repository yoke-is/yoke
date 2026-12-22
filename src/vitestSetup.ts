// Runs in every test file, before the file's own code (vite.config.ts `setupFiles`).
import { afterEach } from "vitest";
import { stopPoll } from "./components/previewPoll";
import { STILL } from "./scrollStill";
import { vi } from "vitest";

// Drawing an agent row starts a page-wide poll; a tick after a file's DOM is torn down throws
// 'document is not defined' and fails whichever run it lands in.
afterEach(stopPoll);

// The real module, but mocked: `vi.resetModules()` keeps a mock, so the pause set below outlives it.
vi.mock("./scrollStill", (real) => real());

// A redraw is on the page as soon as it is made; the tests of the pause before it set their own.
STILL.ms = 0;
