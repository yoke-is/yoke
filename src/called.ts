let hear: ((cmd: string, result: unknown) => void) | null = null;
let hearUsed: ((feature: string) => void) | null = null;
let hearFailed: ((kind: Problem) => void) | null = null;

/** What can go wrong that is counted (src-tauri/src/usage.rs): the kind alone, never why. */
export type Problem = "update_failed" | "sign_in_failed" | "deploy_failed";

/** `fn` hears of each of the Mac's commands that went through, with what it answered. */
export function onCalled(fn: typeof hear) {
  hear = fn;
}

/** The person did what `feature` names (src-tauri/src/usage.rs), where one act takes several of the
 *  Mac's commands, or the same command is also Yoke's own. */
export function used(feature: string) {
  hearUsed?.(feature);
}

export const onUsed = (fn: typeof hearUsed) => {
  hearUsed = fn;
};

/** Something the person asked for failed. */
export function failed(kind: Problem) {
  hearFailed?.(kind);
}

export const onFailed = (fn: typeof hearFailed) => {
  hearFailed = fn;
};

/** Counts a search each time the person starts typing in an empty `input`. */
export function countSearches(input: HTMLInputElement) {
  let had = false;
  // Yoke empties a box itself too, which no event tells: what it holds is read just before a change.
  input.addEventListener("beforeinput", () => { had = !!input.value.trim(); });
  input.addEventListener("input", () => {
    const has = !!input.value.trim();
    if (has && !had) used("search");
    had = has;
  });
}

export function called(cmd: string, result: unknown) {
  hear?.(cmd, result);
}
