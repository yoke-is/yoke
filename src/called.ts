let hear: ((cmd: string, result: unknown) => void) | null = null;
let hearUsed: ((feature: string) => void) | null = null;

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

export function called(cmd: string, result: unknown) {
  hear?.(cmd, result);
}
