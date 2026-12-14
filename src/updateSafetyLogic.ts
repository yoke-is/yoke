/** A restart only consumes a staged update after an opted-in, quiet, lossless moment. */
export const UPDATE_IDLE_MS = 30_000;
export interface UpdateSafety {
  draft: boolean;
  recording: boolean;
  dialog: boolean;
  replying: boolean;
  editing: boolean;
  focused: boolean;
}
export function safeUpdateMoment(s: UpdateSafety, idleMs: number): boolean {
  return idleMs >= UPDATE_IDLE_MS && s.focused && !s.draft && !s.recording && !s.dialog && !s.replying && !s.editing;
}
