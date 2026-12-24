import { listen } from "@tauri-apps/api/event";
import { call, state } from "./app";
import { phoneInboxEntries } from "./components/inboxView";
import { phoneInbox, type PhoneInboxAction } from "./phoneInboxLogic";
import { rememberPhoneInbox, restorePhoneInbox, forgetPhoneInbox, releasePhoneInbox } from "./phoneInboxActions";

/** The host keeps the Inbox authoritative even while another page is open. */
let started: Promise<void> | null = null;
export function startPhoneInbox(): Promise<void> {
  return started ??= start();
}

async function start() {
  const inbox = phoneInbox(phoneInboxEntries, { remember: rememberPhoneInbox, restore: restorePhoneInbox, forget: forgetPhoneInbox, release: releasePhoneInbox });
  let publishing = Promise.resolve();
  let last = "";
  const publish = () => publishing = publishing.catch(() => {}).then(async () => {
    if (state.role !== "host") return;
    const items = inbox.items();
    const signature = JSON.stringify(items);
    if (last === signature) return;
    await call("phone_inbox_publish", { items });
    last = signature;
  });
  await listen<({ kind: "action"; id: string } & PhoneInboxAction) | { kind: "refresh" } | { kind: "reset" } | { kind: "renew"; item: string; view: string }>("phone-inbox-action", (event) => {
    const request = event.payload;
    if (request.kind === "reset") { inbox.clear(); last = ""; void publish().catch(() => {}); return; }
    if (request.kind === "refresh") { void publish().catch(() => {}); return; }
    if (request.kind === "renew") {
      if (state.role !== "host") return;
      void inbox.act({ item: request.item, view: request.view, revision: "", action: "keep" })
        .catch(() => {}).then(publish).catch(() => {});
      return;
    }
    void (async () => {
      let error: string | null = null;
      try {
        if (state.role !== "host") throw new Error("This window is no longer the Mac's owner view.");
        await inbox.act(request);
      } catch (e) { error = e instanceof Error ? e.message : "The Mac couldn't confirm this action. Check the item before trying again."; }
      try { await publish(); }
      catch { error ??= "The action finished, but the Inbox couldn't be refreshed. Check the item on the Mac before trying again."; }
      await call("phone_inbox_result", { id: request.id, error });
    })().catch(() => {});
  });
}
