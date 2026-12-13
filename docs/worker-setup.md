# Set up a worker Mac

In Swarms, choose **Add a swarm** and enter the other Mac's SSH address and full project folder path. This uses the SSH bridge already configured on your main Mac. Remote Login, an existing running swarm engine, and its tmux session host must already be available. An unreachable Mac, missing folder, unsupported architecture, missing engine, or less than 6 GB free stops setup before installation.

Yoke checks Codex, Rust and Node.js. It installs missing tools in `~/.local/share/yoke-worker` on the worker, with user-local command shims only where no tool already exists. Existing tools and shell profiles are kept. Temporary downloads are removed when installation finishes or fails. **Clean old setup downloads** can remove day-old scratch directories bearing Yoke's ownership marker, and skips links and unmarked folders; project files, credentials and general caches are never cleared to make room.

Sign in to Codex in the one sign-in step shown in Yoke. Device authentication runs on the worker, so no credentials are copied from the main Mac. The code is shown only in that flow. Yoke starts a Codex worker after sign-in, records the connection, and checks the engine's reported worker state before saying it is running. The worker is attached to an existing running swarm; setup does not start a second supervisor.

**Cancel setup** cancels the active setup request. Yoke's global Stop also cancels the SSH process; installers and device sign-in have fixed time limits. **Disconnect worker** stops only the worker created for this connection and removes its project entry only if setup created it. Installed tools and project files stay on the worker, so disconnecting does not uninstall software.

The current bootstrap supports Apple silicon and Intel Macs. Rust installs with the minimal rustup profile; native builds may separately require Apple's developer tools. If the engine or tmux is missing, setup reports that prerequisite rather than claiming success.

## Installer sources

- Node.js uses the official macOS archive for v26.15.0 and checks its SHA-256 against the release's SHASUMS256.txt: https://nodejs.org/en/download
- Rust uses the official rustup-init distribution for the worker's architecture, checks its published SHA-256, and installs without editing shell profiles: https://rust-lang.org/tools/install/
- Codex uses the official `@openai/codex` npm package with lifecycle scripts disabled: https://github.com/openai/codex
- Codex device authentication: https://developers.openai.com/codex/auth/

## Development verification

Use `/dev/mock.html` for the setup/sign-in/start flow; it explicitly labels the worker as a browser preview and contacts no Mac. Rust worker tests use a scripted fake remote and the bridge's fake SSH rig. Do not run development checks against a person's real worker Mac.
