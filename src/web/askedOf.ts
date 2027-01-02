// On its own, without guest.ts's encryption: the relay's tests load project.ts, which reads this frame too.
import type { GuestView } from '../app';

/** Whom a waiting guest's Admit waits for, from the relay's `waiting` frame. */
export const askedOf = (f: Record<string, unknown>): NonNullable<GuestView['asked']> => ({ name: typeof f.name === 'string' ? f.name.trim().slice(0, 120) : '', here: f.here === true });
