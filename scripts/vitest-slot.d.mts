/** Types for vitest-slot.mjs, which vite.config.ts, relay/vitest.config.ts and its tests import. */
export declare const BASE_TIMEOUT_MS: number;
export declare function loadedTimeout(load: number, cores: number): number;
export declare function timeoutNote(timeout: number | undefined, cores: number): string | null;
export declare function loadNote(loads: number[], cores: number): string | null;
declare function holdSlot(project: unknown): Promise<() => void>;
export default holdSlot;
