export interface SignInsRow { day: string; instance: unknown; sign_ins: unknown }
export function signInsTable(rows: SignInsRow[], days: number, today: Date, dataset?: string): { lines: string[] } | { error: string };
export function dayStart(today: Date, back: number): Date;
