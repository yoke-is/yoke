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
const tmp = file + '.yoke-' + process.pid;
try {
  fs.writeFileSync(tmp, JSON.stringify(config), {mode: 0o600, flag: 'wx'});
  fs.renameSync(tmp, file);
} finally {
  try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
NODE
