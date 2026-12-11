// Lending the main composer's mic to another composer (the drag popover) and
// getting it back. Parks and unparks run one after another, each to the end,
// and only the latest borrower can give the mic back, so it never has two holders.

export interface Handover {
  /** The main composer is lent out. */
  readonly parked: boolean;
  /** Lend the mic to `by`; resolves once the main composer has let go of it. */
  park(by: object): Promise<void>;
  /** After `before` (the borrower letting go), give it back, unless someone else borrowed it since. */
  unpark(by: object, before: () => Promise<void>): Promise<void>;
}

export function handover(main: { letGo: () => Promise<void>; takeBack: () => void }): Handover {
  let parked = false;
  let owner: object | null = null;
  let queue: Promise<void> = Promise.resolve();
  const queued = (step: () => Promise<void>) => (queue = queue.then(step).catch((e) => console.error("mic hand-over failed", e)));
  return {
    get parked() {
      return parked;
    },
    park(by) {
      owner = by;
      return queued(async () => {
        if (parked) return;
        parked = true;
        await main.letGo();
      });
    },
    unpark(by, before) {
      return queued(async () => {
        try {
          await before();
        } finally {
          if (owner === by && parked) {
            owner = null;
            parked = false;
            main.takeBack();
          }
        }
      });
    },
  };
}
