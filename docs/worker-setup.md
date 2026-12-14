# Set up a worker Mac

In Swarms, choose **Add a swarm** and enter the other Mac's SSH address and full project folder path. This uses the SSH bridge already configured on your main Mac. Remote Login must already be available. An unreachable Mac, missing folder, unsupported architecture, or less than 6 GB free stops setup before installation.

Yoke checks Codex, Rust, Node.js 18 or newer, Claude Code, the swarm engine and tmux. The engine comes from its signed release; the bundled universal tmux is checked for the worker’s architecture and transferred over SSH. Transfer checksums and atomic placement protect existing executables. It installs missing tools in `~/.local/share/yoke-worker` on the worker, with user-local command shims only where no tool already exists. Existing tools and shell profiles are kept. Temporary downloads are removed when installation finishes or fails. **Clean old setup downloads** can remove day-old scratch directories bearing Yoke's ownership marker, and skips links and unmarked folders; project files, credentials and general caches are never cleared to make room.

The sign-in stage asks for Claude for the swarm supervisor, then Codex for workers. When a swarm engine is already running for the selected folder, Yoke reuses it and skips the supervisor's Claude sign-in; if that engine stops before Start, Yoke asks for the Claude sign-in instead of starting a new supervisor without it. Open Claude’s sign-in page and paste its one-use browser code into Yoke; Codex uses device authentication. Both CLIs run on the worker, so credentials stay there. Claude uses a private setup profile under `~/.local/share/yoke-worker/claude`; existing account profiles are kept. After sign-in, Yoke reuses the running engine in the selected folder or starts its supervisor there, records the connection, and checks the engine’s reported Codex worker state before saying it is running. A stopped pre-existing swarm is kept stopped and asks to be resumed first.

**Cancel setup** requests cancellation of the active setup request; check the Mac again to confirm it stopped. Cancel also ends a Claude sign-in still waiting on the worker, and a new sign-in replaces an earlier one left running, so signing in again starts at once. Yoke's global Stop also cancels the SSH process; installers and device sign-in have fixed time limits. **Disconnect worker** stops the worker created for this connection and removes its project entry only if setup created it. A supervisor created by setup is suspended with its work saved when no unrelated workers have joined; pre-existing swarms are kept. A failed start also suspends its newly created supervisor. Supervisor ownership is retained for future explicit setup attempts, including a Stop before the project connection was saved. Retrying resumes only a supervisor recorded as setup’s own; disconnect also works after that supervisor has stopped. If supervisor cleanup cannot be confirmed, setup shows a blocked warning with **Retry setup** and **Disconnect worker** actions, including after relaunch. Installed tools and project files stay on the worker, so disconnecting does not uninstall software.

The current bootstrap supports Apple silicon and Intel Macs. Rust installs with the minimal rustup profile; native builds may separately require Apple's developer tools. A build whose bundled tmux lacks the worker’s architecture reports that an updated Yoke build is needed; it never sends a binary for the wrong Mac.

## Installer sources

- Node.js uses the official macOS archive for v26.15.0 and checks its SHA-256 against the release's SHASUMS256.txt: https://nodejs.org/en/download
- Rust uses the official rustup-init distribution for the worker's architecture, checks its published SHA-256, and installs without editing shell profiles: https://rust-lang.org/tools/install/
- Codex uses the official `@openai/codex` npm package with lifecycle scripts disabled: https://github.com/openai/codex
- Kitchen uses its minisign-authenticated release manifest: https://github.com/plow-pbc/kitchen/releases
- tmux and libevent are built for both Mac architectures from the pinned, SHA-256-checked sources in `scripts/build-tmux.sh`.
- Claude Code uses the official `@anthropic-ai/claude-code` npm package with its native postinstall step, then verifies `claude --version`; browser authentication: https://code.claude.com/docs/en/authentication
- Codex device authentication: https://developers.openai.com/codex/auth/

## Development verification

Use `/dev/mock.html` for the setup/sign-in/start flow; it explicitly labels the worker as a browser preview and contacts no Mac. Rust worker tests use a scripted fake remote and the bridge's fake SSH rig. Do not run development checks against a person's real worker Mac.
