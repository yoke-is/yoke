declare const source: string;
export default source;
type ProtectOptions = { container?: Element | null; load?: (url: string) => Promise<any> };
export function passProtectCheck(resource: any, container?: Element | null, load?: (url: string) => Promise<any>): Promise<any>;
export function fitTurnstile<T>(turnstile: T): T;
export function beginEmail(clerk: any, email: string, options?: ProtectOptions): Promise<{kind: string; attempt: any}>;
export function addEmail(clerk: any, attempt: any, email: string, options?: ProtectOptions): Promise<{kind: string; attempt: any}>;
export function verifyEmail(flow: {kind: string; attempt: any}, code: string, options?: ProtectOptions): Promise<any>;
export function usableName(name: string): boolean;
export function errorCode(error: unknown): string;
export function resumeParam(search: string): string | null;
export function resumeUrl(value: string | null, issuer: string, client: string, mac?: string, web?: string): string | null;
export function backFromGithub(): boolean;
export function mountConnectGithub(clerk: any, config: {home: string; back?: string | null}, root?: Document): void;
export function mountEmailPage(clerk: any, config: {issuer: string; client: string; mac?: string; web?: string; homeClient?: string; home: string; back?: string | null}, root?: Document): void;

export function ensureOrganization(clerk: any): Promise<string | undefined>;
export function mountExistingSession(clerk: any, config: {issuer: string; client: string; mac?: string; web?: string; homeClient?: string; home: string}, root?: Document): void;
export function invitedTo(hash: string): string | null;
