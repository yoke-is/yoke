/** The relay's redeem error codes, and the text the core shows for each (`RelayRedeem` in
 *  src-tauri/src/guest.rs). `?joinerror=CODE` makes the mock's Join fail with it. */
const USED = "This invite was already used, or isn't valid. Ask the owner for a new link.";
export const JOIN_ERRORS: Record<string, string> = {
  bad_name: "That name can't be used. Use 1–40 characters, on one line, without brackets.",
  unauthorized: "Yoke's server didn't accept your sign-in. Sign out and log in again.",
  not_member: "This link can't let your Yoke account in. Ask the owner to share the project again and send you the new link.",
  name_needed: "Add your name to your account before you join: people in the project see it.",
  is_host: "This is your own project: open it from your projects instead.",
  identity_unavailable: "Yoke's sign-in service can't be reached right now. Try again in a minute.",
  invite_used_or_unknown: USED,
  invite_expired: "This invite has expired. Ask the owner for a new link.",
  no_room: "This project is no longer shared. Ask the owner for a new link.",
};
