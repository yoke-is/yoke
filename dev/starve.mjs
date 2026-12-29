// Gives one process little of the CPU, as a Mac swamped by other work does, and leaves the rest of
// the Mac alone: it is stopped and let run again (SIGSTOP, SIGCONT) for random spells. A process of
// its own does that, and always leaves it running: when told to stop, and when whoever asked is
// gone, even killed, since the pipe between them then closes.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Pause process `pid` for up to `paused` ms at a time, with up to `running` ms between. The
 *  answer ends it: once that settles, the process runs again, and it says how often it was paused
 *  and for how many ms in all. */
export function starve(pid, { paused = 160, running = 40 } = {}) {
  // 0 and below name whole groups of processes, and 1 is the system's own.
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`Not a process to pause: ${pid}`);
  // Detached: what ends the check's group must not end this one mid-pause.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), pid, paused, running], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (text) => { said += text; });
  // It is gone already when the process it paused is.
  child.stdin.on('error', () => {});
  const ended = new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', (code, signal) => { if (code !== 0) fail(new Error(`Pausing process ${pid} failed (${signal ?? code}), which may be left paused`)); else done(JSON.parse(said)); });
  });
  ended.catch(() => {});
  return () => { child.stdin.end(); return ended; };
}

function run(pid, paused, running) {
  let pauses = 0, ms = 0, since = 0, over = false;
  const signal = (name) => {
    try { process.kill(pid, name); return true; } catch (e) { if (e.code !== 'ESRCH') throw e; return false; }
  };
  const resume = () => {
    if (!since) return true;
    ms += performance.now() - since;
    since = 0;
    return signal('SIGCONT');
  };
  const end = () => {
    if (over) return;
    over = true;
    resume();
    process.stdout.write(JSON.stringify({ pauses, ms: Math.round(ms) }), () => process.exit(0));
  };
  process.on('exit', resume);
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, end);
  process.stdin.on('end', end).on('error', end).resume();
  const pause = () => {
    if (over) return;
    if (!signal('SIGSTOP')) return end();
    since = performance.now();
    pauses++;
    setTimeout(() => {
      if (over) return;
      if (!resume()) return end();
      setTimeout(pause, Math.random() * running);
    }, Math.random() * paused);
  };
  pause();
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) run(...process.argv.slice(2).map(Number));
