set -eu
[ ! -L "$root" ] && [ ! -L "$CLAUDE_CONFIG_DIR" ] || exit 22
mkdir -p "$CLAUDE_CONFIG_DIR"
node - "$folder" <<'NODE'
const fs = require('fs');
const path = require('path');
const home = fs.realpathSync(process.env.HOME);
const folder = fs.realpathSync(process.argv[2]);
// Trust only the selected project, never all of the person's home or filesystem.
if (folder === '/' || folder === home || home.startsWith(folder + '/')) process.exit(22);
const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) process.exit(22);
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (!config || Array.isArray(config) || typeof config !== 'object') process.exit(22);
config.hasCompletedOnboarding = true;
if (!Object.prototype.hasOwnProperty.call(config, "projects")) config.projects = {};
if (!config.projects || Array.isArray(config.projects) || typeof config.projects !== 'object') process.exit(22);
if (!Object.prototype.hasOwnProperty.call(config.projects, folder)) config.projects[folder] = {};
config.projects[folder].hasTrustDialogAccepted = true;
// A .mcp.json above the project (a leftover ~/.mcp.json) makes Claude Code stop at an
// approval popup no one sees. The supervisor declines those servers in its own profile only;
// the project's own .mcp.json is the project's choice and stays as it is.
const leftover = new Set();
for (let dir = path.dirname(folder); ; dir = path.dirname(dir)) {
  try {
    const servers = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers;
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) Object.keys(servers).forEach(name => leftover.add(name));
  } catch (error) { /* No readable .mcp.json here. */ }
  if (dir === path.dirname(dir)) break;
}
const write = (target, value) => {
  const tmp = target + '.yoke-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), {mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, target);
  } finally {
    try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
};
const decline = list => [...new Set([...(Array.isArray(list) ? list.filter(n => typeof n === 'string') : []), ...leftover])];
// Both files are checked before either is written, so a bad one changes nothing.
const settingsFile = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
let settings = null;
if (leftover.size) {
  if (fs.existsSync(settingsFile) && fs.lstatSync(settingsFile).isSymbolicLink()) process.exit(22);
  try { settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {}; } catch (error) { process.exit(22); }
  if (!settings || Array.isArray(settings) || typeof settings !== 'object') process.exit(22);
  settings.disabledMcpjsonServers = decline(settings.disabledMcpjsonServers);
  config.projects[folder].disabledMcpjsonServers = decline(config.projects[folder].disabledMcpjsonServers);
}
write(file, config);
if (settings) write(settingsFile, settings);
NODE
