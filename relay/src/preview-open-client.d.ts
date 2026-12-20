declare const source: string;
export default source;
export function openPreview(
  clerk: { load(): unknown; session: null | { getToken(): unknown } },
  config: { name: string; origin: string; returnTo?: string },
  options?: {
    storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
    location?: Pick<Location, "replace"> & { hash?: string };
    status?: HTMLElement;
    now?: () => number;
    fetch?: typeof fetch;
  },
): Promise<void>;
