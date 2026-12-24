let hear: ((cmd: string, result: unknown) => void) | null = null;

/** `fn` hears of each of the Mac's commands that went through, with what it answered. */
export function onCalled(fn: typeof hear) {
  hear = fn;
}

export function called(cmd: string, result: unknown) {
  hear?.(cmd, result);
}
