declare const source: string;
export default source;
export function beginEmail(clerk: any, email: string): Promise<{kind: string; attempt: any}>;
export function verifyEmail(flow: {kind: string; attempt: any}, code: string): Promise<any>;
export function resumeParam(search: string): string | null;
export function resumeUrl(value: string | null, issuer: string, client: string): string | null;
export function mountEmailPage(clerk: any, config: {issuer: string; client: string; home: string}, root?: Document): void;

export function ensureOrganization(clerk: any): Promise<string | undefined>;
export function mountExistingSession(clerk: any, config: {issuer: string; client: string; home: string}, root?: Document): void;
