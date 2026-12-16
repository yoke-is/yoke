// The shared reply player's activity, separate from input modes and microphone mute.
let playing = false;
const listeners = new Set<(active: boolean) => void>();
export function setSpeechPlaying(active: boolean) {
  if (active === playing) return;
  playing = active;
  for (const fn of [...listeners]) fn(active);
}
export function onSpeechPlaying(fn: (active: boolean) => void): () => void {
  listeners.add(fn);
  fn(playing);
  return () => void listeners.delete(fn);
}
