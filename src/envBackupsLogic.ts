// Settings > 1Password, per project: what each `.env` row says, which rows can be backed up, and
// what a backup did, from the core's `env_list` and `env_backup`.

export type EnvState = "backed_up" | "changed" | "never_backed_up" | "only_in_vault" | "tracked_by_git" | "unknown" | "two_backups";
export type GitState = "repo" | "not_repo" | "missing";

export interface EnvRow {
  path: string;
  state: EnvState;
  /** An ignore rule covers the file; null when there's no file or git can't tell. */
  ignored: boolean | null;
  updated_at: string | null;
}

export interface EnvList {
  git: GitState;
  rows: EnvRow[];
}

export type Outcome =
  | { kind: "created"; item: string; version: number }
  | { kind: "updated" }
  | { kind: "unfinished"; new_item: boolean; item: string | null }
  | { kind: "failed"; message: string };

export interface BackedUp {
  path: string;
  outcome: Outcome;
}

const STATE_TEXT: Record<EnvState, string> = {
  backed_up: "Backed up",
  changed: "Changed since the last backup",
  never_backed_up: "Never backed up",
  only_in_vault: "Only in 1Password",
  tracked_by_git: "Tracked by git: not backed up",
  unknown: "Backed up, but Yoke can't tell whether it changed since",
  two_backups: "Two backups in 1Password: keep one there",
};

/** What a row says: its state, then anything that would let git commit the file. */
export function rowText(row: EnvRow, git: GitState): string {
  const parts = [STATE_TEXT[row.state]];
  const onDisk = row.state !== "only_in_vault";
  if (onDisk && row.state !== "tracked_by_git") {
    if (git === "missing") parts.push("git isn't installed, so Yoke can't tell whether git would commit it");
    else if (git === "not_repo" || row.ignored === false) parts.push("not protected by an ignore rule");
  }
  return parts.join("; ") + ".";
}

/** Rows a Back up button is offered on: a file on this Mac that isn't tracked or doubled. */
export function canBackUp(row: EnvRow): boolean {
  return row.state === "never_backed_up" || row.state === "changed" || row.state === "unknown";
}

/** What one backup did, as the person reads it. */
export function outcomeText(b: BackedUp): string {
  const o = b.outcome;
  switch (o.kind) {
    case "created":
      return `Backed up ${b.path}.`;
    case "updated":
      return `Backed up ${b.path}. 1Password keeps the earlier version: open the item there to go back to it.`;
    case "unfinished":
      return o.new_item
        ? `${b.path} reached 1Password, but Yoke couldn't finish: remove it in 1Password if you don't want it.`
        : `${b.path} reached 1Password, but Yoke couldn't record it, so it shows as changed.`;
    case "failed":
      return `${b.path} wasn't backed up: ${o.message}`;
  }
}

export type RestoreOutcome =
  | { kind: "restored"; sha256: string; replaced: boolean; excluded: string[] }
  | { kind: "same" }
  | { kind: "differs" }
  | { kind: "failed"; message: string };

export interface Restored {
  path: string;
  outcome: RestoreOutcome;
}

/** Rows a Restore button is offered on: a backup there is one of, on this Mac or not. */
export function canRestore(row: EnvRow): boolean {
  return row.state === "only_in_vault" || row.state === "changed" || row.state === "unknown";
}

/** Restoring this row would replace a file here, so it asks first. */
export function restoreReplaces(row: EnvRow): boolean {
  return row.state !== "only_in_vault";
}

/** What one restore did, as the person reads it. */
export function restoreText(r: Restored): string {
  const o = r.outcome;
  switch (o.kind) {
    case "restored": {
      const kept = o.replaced ? ` The file it replaced is kept as ${r.path}.yoke-replaced.` : "";
      const rule = o.excluded.length ? " Yoke added an ignore rule for it in the repository's info/exclude." : "";
      return `Restored ${r.path} from 1Password.${kept}${rule}`;
    }
    case "same":
      return `${r.path} already matches its backup.`;
    case "differs":
      return `${r.path} here differs from its backup.`;
    case "failed":
      return `${r.path} wasn't restored: ${o.message}`;
  }
}
