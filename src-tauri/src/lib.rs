pub mod log_link;
pub mod usage;

pub mod account_launch;
pub mod account_signin;
pub mod accountable;
pub mod accounts;
mod activity;
pub mod adapters;
mod addressed;
pub mod agent_autonomy;
pub mod agent_mac;
pub mod agent_models;
mod agent_restart;
pub mod agent_sessions;
pub mod agent_transport;
pub mod agents;
pub mod agents_start;
pub mod ai;
mod app_release;
pub mod applog;
pub mod arci_lists;
pub mod asks;
pub mod attention;
pub mod audit;
pub mod auth;
pub mod autonomy_policy;
mod autoscale;
mod awake;
pub mod bd_mirror;
pub mod beads;
mod block_starts;
mod blog_share;
pub mod bots;
pub mod bridge;
pub mod build_cleanup;
pub mod builder_index;
pub mod builder_index_report;
pub mod builder_index_usage;
pub mod calendar;
pub mod calls;
pub mod canvas;
pub mod canvas_room;
pub mod capacity;
pub mod capture;
pub mod channels;
pub mod chat;
pub mod claude_pointer;
pub mod codex_hooks;
mod codex_update;
pub mod commit_sessions;
mod concierge_brief;
pub mod concierge_model;
pub mod control;
pub mod deploy;
pub mod desktop;
pub mod device;
pub mod devserver;
pub mod dm;
pub mod document;
pub mod domains;
pub mod drops;
pub mod envbackup;
pub mod envfiles;
pub mod envrestore;
pub mod epic_deploy;
pub mod exec;
pub mod first_contact;
pub mod fleet;
pub mod front_facts;
pub mod guest;
pub mod hands;
mod help_tickets;
pub mod hired_on;
pub mod ideas;
pub mod imessage_inbound;
pub mod instant;
pub mod instruction_updates;
pub mod instructions;
mod item_share_ids;
mod item_share_mentions;
mod item_share_preview;
mod item_share_snapshots;
mod item_shares;
pub mod jobs;
pub mod keep_busy;
pub mod keychain;
pub mod keywrap;
mod kitchen_builds;
pub mod kitchen_revive;
pub mod kitchens;
pub mod knightwatch;
pub mod knightwatch_reviews;
pub mod knightwatch_runner;
pub mod knightwatch_setup;
mod lead_audit;
pub mod library;
pub mod library_room;
pub mod limit_move;
pub mod links;
mod local_web;
pub mod log_copy;
pub mod machines;
mod memory_credits;
pub mod memory_store;
mod mention;
mod message_timing;
pub mod moment_noise;
pub mod nearby;
pub mod node_local;
pub mod node_server;
pub mod onepassword;
mod outbox_loop;
pub mod owners;
#[cfg(target_os = "macos")]
mod page_crash;
pub mod page_preview;
pub mod page_publish;
pub mod photo;
pub mod pinned;
pub mod preamble;
pub mod presence;
mod presence_media;
mod preview_cleanup;
pub mod private_image;
pub mod product_links;
pub mod products;
pub mod progress_pictures;
pub mod project_channels;
pub mod project_chat;
mod project_forget;
pub mod project_links;
pub mod project_tasks;
mod prompt_route;
pub mod pull_requests;
pub mod question_count;
pub mod quote;
mod readings;
pub mod redact;
pub mod registry;
pub mod relay;
mod remote_limits;
mod remote_recovery;
#[cfg(test)]
mod remote_recovery_tests;
pub mod remote_signin;
pub mod repair_context;
pub mod repair_tools;
pub mod replacements;
mod reply_pictures;
pub mod reply_review;
pub mod report;
pub mod request_cap;
mod reserved;
mod retire_finished;
pub mod risk;
pub mod room;
pub mod rooms;
#[cfg(any(test, feature = "dev-tools"))]
pub mod roundtrip;
pub mod rule_check;
pub mod said;
mod saved_last;
mod screen_video;
pub mod seal;
mod secrets;
mod selection_image;
mod session_inbox;
pub mod session_members;
pub mod setup;
mod share_hint;
mod share_image;
#[cfg(any(target_os = "macos", test))]
mod share_paste;
pub mod share_privacy;
mod shared_item_link;
mod shipped_asks;
mod short_clip;
pub mod shortcuts;
pub mod site_deploy;
pub mod sketch;
pub mod sketch_history;
pub mod sparkle;
pub mod sparkle_live;
#[cfg(feature = "voice")]
pub mod speech;
#[cfg(feature = "voice")]
mod speech_meter;
pub mod spend;
mod standing;
pub mod starter_ci;
pub mod stop;
mod storage;
pub mod store;
mod streams;
pub mod support_api;
pub mod support_dm;
mod task_budget;
pub mod task_changes;
mod task_informed;
pub mod team;
pub mod terminal;
#[cfg(test)]
mod test_git;
mod tracker_upkeep;
mod transcripts;
pub mod unblock_replacement;
pub mod unblocker;
pub mod updater;
pub mod urgent;
#[cfg(feature = "voice")]
pub mod voice;
pub mod voices;
pub mod waiting;
pub mod whatsnew;
pub mod worker;
pub mod worker_deploy;
pub mod worker_keys;
pub mod yoke_account;
pub mod yoked;

mod merge_queue;

use bridge::{BridgeError, KitchenBridge, KitchenInfo};
use chat::{Event, Polled, Threads};
use serde::Serialize;
use std::sync::Arc;
use store::{Project, Store};
use tauri::State;

type Bridge = Arc<KitchenBridge>;
type PresenceState<'a> = State<'a, Arc<presence::Presence>>;
type GuestState<'a> = State<'a, Arc<guest::Guest>>;

/// Commands that act with the host's own tools, sign-ins or projects (spec D9).
/// A guest's window never offers them. Test-only: listing a command here protects nothing,
/// since a guest may run exactly what GUEST_SAFE lists.
#[cfg(test)]
const HOST_ONLY: &[&str] = &[
    "agent_sessions",
    "agents_can_start",
    "autoscale_kept",
    "autoscale_set",
    "autoscale_state",
    "autoscale_undo",
    "bd_mirror_now",
    "bd_mirror_seen",
    "bead_field_changes",
    "build_cleanup_state",
    "capacity_estimate",
    "channel_add",
    "channel_agents",
    "channel_people",
    "channel_remove",
    "channels_latest",
    "channels_list",
    "deploy_inspect",
    "deploy_merged_count",
    "deploy_note_read",
    "deploy_note_save",
    "dropped_paths",
    "fleet_read",
    "hand_out_work",
    "hands_list",
    "hands_refresh",
    "hands_set_done",
    "help_tickets",
    "idea_create",
    "idea_reopen",
    "idea_set_aside",
    "idea_undo",
    "ideas_list",
    "install_knightwatch",
    "knightwatch_pulls",
    "knightwatch_review",
    "knightwatch_settings",
    "knightwatch_setup",
    "message_timing_read",
    "nearby_macs",
    "node_agent_start",
    "node_agent_stop",
    "node_agents",
    "node_macs",
    "node_pair",
    "node_revoke",
    "node_unpair",
    "orphan_previews",
    "orphan_take_down",
    "page_preview_share",
    "presence_configure",
    "presence_destinations",
    "presence_retry",
    "presence_set",
    "presence_state",
    "product_link_close",
    "product_link_email",
    "product_link_make",
    "product_link_person_remove",
    "product_link_remove",
    "product_links",
    "product_thumbnail",
    "products",
    "project_accountable",
    "project_accountable_set",
    "pull_request",
    "pull_request_stage",
    "repair_answer",
    "repair_asks",
    "set_agent_sessions",
    "set_autonomy_instructions",
    "set_backlog_sweep",
    "set_commit_sessions",
    "set_knightwatch_mode",
    "set_lead_audit",
    "set_risk_levels",
    "ship_board",
    "site_access_set",
    "site_deploy",
    "site_deploy_state",
    "site_preview_open",
    "site_product_plan",
    "site_roll_back",
    "site_take_down",
    "start_agents",
    "starter_ci_close",
    "starter_ci_open",
    "starter_ci_state",
    // A project's live streams: the host's own.
    "stream_create",
    "stream_dismiss_ended",
    "stream_ended",
    "stream_set_live",
    "stream_set_visibility",
    "stream_state",
    "stream_stop",
    "thread_move",
    "thread_rename",
    "worker_authorize",
    "worker_contact",
    "worker_contact_undo",
    "worker_default_folder",
    "worker_folders",
    "worker_key_remove",
    "worker_key_set",
    "worker_keys",
    "worker_setup",
    "worker_trust",
    // The host's own project kitchens.
    "stop_retry_reopen",
    "stop_suspended_kitchens",
    // The host's window keeps the room's canvases and their files.
    "room_canvas_cursor",
    "room_canvas_refuse",
    "room_canvas_send",
    "room_canvas_send_for",
    "room_canvas_take",
    // Reads the host's files.
    "chat_record",
    "document_read",
    "pdf_pages",
    "reveal_file",
    "short_clip_record",
    "sketch_scene",
    // Reactions are recorded in the host's thread file; a room doesn't carry them yet.
    "chat_react",
    // The host posts into the agent thread as themself; a guest reads it only.
    "agent_thread_post",
    "chat_agent_action",
    // The terminal is the person's own shell on this Mac.
    "account_accept",
    "account_add",
    "account_keep_duplicate",
    "account_meter_on",
    "account_pending_done",
    "account_remove",
    "account_rename",
    "account_sign_in_again",
    "account_stop_token",
    "account_trust",
    "accountable_history",
    "accountable_list",
    "accounts_list",
    "add_project",
    "agent_answer",
    "agent_attach_command",
    "agent_autonomy",
    "agent_autonomy_set",
    "agent_autonomy_undo",
    "agent_brief",
    "agent_hire",
    "agent_instructions",
    "agent_instructions_reset",
    "agent_instructions_set",
    "agent_keep_paused",
    "agent_last_move",
    "agent_models",
    "agent_move_back",
    "agent_move_paused",
    "agent_move_plan",
    "agent_owner_assumed",
    "agent_owner_claim",
    "agent_paste_image",
    "agent_peek",
    "agent_press",
    "agent_prompts",
    "agent_restart",
    "agent_retire",
    "agent_retire_finished",
    "agent_type",
    "arci_list_set",
    "arci_lists",
    "audit_download",
    "audit_log",
    "audit_message",
    "audit_page",
    "bd_init",
    "bead_activity",
    "bead_blocked_comments",
    "bead_comments",
    "bead_create",
    "bead_set_priority",
    "bead_show",
    "bead_write",
    "bot_poll",
    "bot_send",
    "canvas_load",
    "canvas_picture",
    "canvas_save",
    "canvas_send",
    "canvas_stamp",
    "change_memory_provider",
    "change_task_tracker",
    "chat_ask_again",
    "chat_interrupt",
    "claude_pointer_offer",
    "codex_accounts",
    "codex_limits",
    "concierge_model",
    "dismiss_project_action",
    "ensure_project_swarms",
    "epic_deploy_target_set",
    "epic_deploy_targets",
    "front_desks",
    "give_own_team",
    "host_name",
    "instruction_update_accept",
    "instruction_update_skip",
    "instruction_update_undo",
    "instruction_updates",
    "item_share_create",
    "item_share_get",
    "item_share_members_apart",
    "item_share_revoke",
    "item_share_update",
    "item_share_visibility",
    "item_shares_followed",
    "item_shares_made_before",
    "jobs_accept",
    "jobs_start_over",
    "kitchens_overview",
    "last_project_action",
    "list_kitchens",
    "list_plow_chats",
    "machine_pair",
    "machine_state",
    "machine_unpair",
    "machine_update",
    "open_local_web",
    "phone_devices",
    "phone_pair",
    "phone_unpair",
    "point_claude_md",
    "progress_pictures",
    "project_links_set",
    "reading_answer",
    "reading_retry",
    "reading_undo",
    "readings_list",
    "remove_bot_alias",
    "remove_project",
    "rename_bot_alias",
    "rename_project",
    "request_cap",
    "request_cap_set",
    "request_cap_undo",
    "room_act",
    "room_create",
    "room_delete",
    "room_domain_add",
    "room_domain_remove",
    "room_domains",
    "room_invite",
    "room_invite_email",
    "room_invites",
    "room_join_request",
    "room_link",
    "room_link_lasts",
    "room_link_revoke",
    "room_links_revoke_all",
    "room_move",
    "room_old_link_revoke",
    "room_old_links",
    "room_owned",
    "room_view",
    "session_connect",
    "session_disconnect",
    "session_launch",
    "session_members",
    "set_agent_alias",
    "set_bot_alias",
    "set_chief",
    "set_concierge_model",
    "set_default_instructions",
    "set_front_desk",
    "set_improving",
    "set_plow_home",
    "set_tool_path",
    "setup_install",
    "setup_open",
    "setup_status",
    "start_plow_chat",
    "sync_project_tasks",
    "team_offer",
    "team_shared_choice",
    "terminal_close",
    "terminal_open",
    "terminal_resize",
    "terminal_write",
    "undo_project_action",
    // Opening or downloading a Library file acts on the host's Mac.
    "library_open",
    "library_preview",
    // Reads a file the host attached, on the host's Mac.
    "library_add_attachment",
    "library_add_sketch",
    "library_download",
    // Whether this Mac's token use goes to the Builder Index is the host's choice.
    "forget_builder_index",
    "set_builder_index",
    "set_builder_index_account",
    // Sending chat or Library content to Sparkle is the host's choice.
    "ai_status",
    "allow_memory_agents",
    "library_make_memories",
    "library_memory_available",
    "memories_last",
    "memories_list",
    "memory_feedback",
    "memory_forget",
    "memory_noise",
    "memory_others",
    "memory_read",
    "memory_restore",
    "memory_save",
    "memory_trash_others",
    "set_ai_enabled",
    "set_sparkle",
    "set_sparkle_key",
    // Read-aloud spends the signed-in person's credits.
    "tts_charge",
    "tts_natural",
    "tts_natural_preference",
    "tts_preview",
    "tts_speak",
    "tts_voices",
    // Read-aloud voices are chosen in the host's agent menus.
    "voices_get",
    "voices_set",
    // Opens the host Mac's own System Settings.
    "open_spoken_content",
    "open_storage",
    // Claude logins on the person's other Macs.
    "remote_login_remove",
    "remote_logins",
    "remote_signin_cancel",
    "remote_signin_code",
    "remote_signin_poll",
    "remote_signin_start",
    // 1Password is the host's own account and vaults.
    "op_choose",
    "op_status",
    "op_vaults",
    // A host's own project files and vault.
    "account_signin_cancel",
    "account_signin_code",
    "account_signin_name",
    "account_signin_poll",
    "account_signin_start",
    "env_backup",
    "env_delete_replaced",
    "env_list",
    "env_restore",
    "env_undo_backup",
    "env_undo_restore",
    "urgent_keep",
    "urgent_look",
    "urgent_lower",
    "urgent_undo",
];

/// What a guest's window, or a first launch that hasn't chosen, may run. Anything not
/// listed is refused, so a new command is host-only until it is classified here.
const GUEST_SAFE: &[&str] = &[
    // An Owner's own agents, on this Mac's node and their own login: `work_in` checks their role.
    "guest_own_agent_start",
    "guest_own_agent_stop",
    "guest_own_agents",
    "own_agents_here",
    // Whether this Mac's own node keeps a pairing, read from its file, for Sign out to say so.
    "node_paired",
    // A picture, screenshot or sketch from this Mac's own files and screen: a guest's travels
    // inside their message, and the host's app checks their role when it comes.
    "chat_attach",
    "drawing_save",
    "screenshot_access",
    "screenshot_open_settings",
    "screenshot_request_access",
    "screenshot_take",
    "sketch_draft",
    // Kept and attached sketches: this Mac's own copies, in its app folder, as a draft is.
    "sketch_history",
    "sketch_history_keep",
    "sketch_history_remove",
    "sketch_history_removed",
    "sketch_history_restore",
    "sketch_history_scene",
    // A person's own blogs and their keys are on this Mac, whatever their role in a project.
    "blog_connect",
    "blog_disconnect",
    "blog_draft",
    "blog_list",
    "blog_undo",
    // Direct messages: each Mac's own copy, and a send its Rust side checks.
    "dm_conversation",
    "dm_conversations",
    "dm_forget",
    "dm_read",
    "dm_resend",
    "dm_send",
    "dm_unforget",
    // A person's notes to themselves: a file on this Mac.
    "self_dm_add",
    "self_dm_delete",
    "self_dm_list",
    "self_dm_undelete",
    // Messages with Yoke's customer success group: the person's own account, in no project.
    "support_dm_block",
    "support_dm_list",
    "support_dm_send",
    "support_dm_team",
    "support_ticket_updates",
    // A guest's branch reads the host's snapshot or asks the host's app, which checks their role.
    "accountable_set",
    "check_in",
    "check_ins",
    "jobs_list",
    "jobs_set",
    "jobs_status",
    "room_accountable",
    "room_memory",
    // For a project someone else shares, these ask its own Mac, which checks the role.
    "merge_queue",
    "merge_queue_jump",
    "merge_queue_undo",
    "room_pictures",
    "room_task_changes",
    // The global stop: a guest's Mac stops its own connection too.
    "resume_all",
    "stop_all",
    "stop_state",
    // Signing in, the relay and the room the guest joined.
    "auth_available",
    "auth_cancel_sign_in",
    "auth_delete_account",
    "auth_person",
    "auth_photo",
    "auth_project_read",
    "auth_projects",
    "auth_remove_mac",
    "auth_remove_photo",
    "auth_save_export",
    "auth_set_name",
    "auth_set_photo",
    "auth_sign_in",
    "auth_sign_out",
    "relay_up",
    // Clerk's image host only: the photos of the room's host, and of the people an Owner guest's
    // list names.
    "app_mode",
    "choose_host",
    "guest_dismiss",
    "guest_join",
    "guest_leave",
    "guest_view",
    "person_photo",
    // An Owner guest asks the host's app; the host's app checks the role and does it.
    "guest_canvas_ask",
    "guest_canvas_cursor",
    "guest_canvas_send",
    "guest_canvas_take",
    "guest_channel_join",
    "guest_hire",
    "guest_invite",
    "guest_link",
    "guest_link_revoke",
    "guest_links",
    "guest_members",
    // An Owner guest's own agents, offered to the host's project from this Mac.
    "guest_answer_agent_ask",
    "guest_offer_agent",
    "guest_withdraw_agent",
    "owner_agent_ask",
    // Writes a file the person picked on their own Mac.
    "canvas_export",
    // Saves pictures a message shows to the person's own Downloads.
    "picture_download",
    // Reads pixels already visible in the person's own Yoke window.
    "screen_video_prepare",
    "screen_video_recording",
    "screen_video_reveal",
    "screen_video_start",
    "screen_video_stop",
    "selection_capture",
    "share_hint",
    "share_image",
    "take_join_link",
    "take_shared_item_link",
    // A guest's Library asks go to the host's app, which checks the guest's role.
    "library_add",
    "library_content",
    "library_edit",
    "library_list",
    "library_remove",
    "library_restore",
    // These answer a guest from the joined room, not from the host's tools.
    "agent_aliases",
    "beads_list",
    // An Owner's or Collaborator's own message: the host's app checks both.
    "chat_cancel",
    "chat_history",
    "chat_image",
    "chat_outbox",
    "chat_poll",
    "chat_send",
    "has_beads",
    "kitchen_status",
    "list_projects",
    // This Mac's own window, settings, logs, updates and dictation.
    "app_version",
    "get_settings",
    "log_copy_text",
    "log_link_delete",
    "log_link_make",
    "log_links",
    "log_ui",
    "notify",
    "open_in_app",
    "open_url",
    // Opens an event in this person's own calendar app, whatever their role.
    "calendar_open",
    "page_preview_open",
    "report_preview",
    "report_send",
    "set_auto_update",
    "set_badge",
    "set_guidelines",
    "set_move_paused",
    "set_replacements",
    "set_switch_at",
    "set_theme",
    "set_title",
    "update_check",
    "update_restart",
    "update_schedule",
    "usage_count",
    "usage_day",
    "usage_noted",
    "usage_sent_show",
    "usage_set",
    "usage_view",
    "voice_enroll",
    "voice_forget",
    "voice_log",
    "voice_open_settings",
    "voice_prepare",
    "voice_start",
    "voice_status",
    "voice_stop",
    "voice_talk_key",
    "voice_voiceprint",
    "whats_new",
    "whats_new_seen",
    // Help's support tickets and the customer success group, on yoke.is with this Mac's own sign-in.
    "support_team",
    "support_ticket_create",
    "support_ticket_read",
    "support_ticket_send",
    "support_tickets_mine",
    // Each checks that this Mac hosts the project: a joined one shows no links, and can't be linked.
    "project_link_add",
    "project_link_remove",
    "project_links",
    // Silencing speech is always allowed; a guest can't start it.
    "tts_stop",
];

fn guest_may(cmd: &str) -> bool {
    GUEST_SAFE.contains(&cmd)
}

/// Why this window can't run `cmd`, if it can't: what GUEST_SAFE doesn't list runs only on a Mac
/// that hosts, and there only for its own projects, never when `args` name the one it joined. So a
/// host-only command takes its project's id as an argument; one that found its project some other
/// way would have to ask `Guest::hosts` itself.
fn host_only_refusal(
    g: &guest::Guest,
    cmd: &str,
    args: &tauri::ipc::InvokeBody,
) -> Option<UiError> {
    let theirs = || match args {
        tauri::ipc::InvokeBody::Json(v) => g.names_joined(v),
        // Without a project in the request, a host with a joined room can't identify the target.
        tauri::ipc::InvokeBody::Raw(_) => !g.hosts(""),
    };
    mode_refusal(g.mode(), cmd, theirs)
}

fn mode_refusal(mode: guest::Mode, cmd: &str, theirs: impl FnOnce() -> bool) -> Option<UiError> {
    (!guest_may(cmd) && (mode != guest::Mode::Host || theirs())).then(|| UiError {
        kind: "host_only".into(),
        message: "Only the owner's Mac can do that.".into(),
    })
}

/// Errors that mean the saved session no longer works: the window shows the Sign in step for them.
const SIGN_IN_AGAIN: [&str; 4] = [
    auth::SIGNED_OUT,
    relay::SIGN_IN_REFUSED,
    guest::REDEEM_SIGN_IN_REFUSED,
    rooms::SIGN_IN_FIRST,
];

fn sharing_error_kind(message: &str) -> &'static str {
    if message == relay::SHARING_THROTTLED {
        "sharing_throttled"
    } else if message == guest::NAME_NEEDED {
        // The window asks for a name and tries the link again.
        "name_needed"
    } else if SIGN_IN_AGAIN.contains(&message) {
        "auth"
    } else if [rooms::INVITE_NOT_EMAILED, rooms::REQUESTER_NOT_EMAILED].contains(&message) {
        "invite_not_emailed"
    } else if [guest::TASKS_NOT_SENT, guest::TASKS_LEFT_OUT].contains(&message) {
        // The Board says they are loading.
        "not_ready"
    } else {
        "failed"
    }
}

/// A guest's answers come from the joined room, never from tools.
fn from_room<T>(r: Result<T, String>) -> R<T> {
    r.map_err(|message| UiError {
        kind: sharing_error_kind(&message).into(),
        message,
    })
}

/// What the window is told of the agents the host sent. None running (`AppSous::agents`) is said by
/// its own kind, since the window reads an empty list as every agent having left the project.
/// Owners' own agents run on their Macs, so they still go with it.
fn shared_status(sent: serde_json::Value) -> serde_json::Value {
    if sent["closed"] == true {
        return serde_json::json!({
            "kind": "agents_closed",
            "message": "This project's agents aren't running right now.",
            "owner_agents": sent["owner_agents"].as_array().cloned().unwrap_or_default(),
        });
    }
    sent
}

/// Error shape the UI receives: a kind it can branch on plus readable text.
#[derive(Debug, Serialize)]
pub struct UiError {
    pub(crate) kind: String,
    pub(crate) message: String,
}

impl From<BridgeError> for UiError {
    fn from(e: BridgeError) -> Self {
        let kind = serde_json::to_value(&e)
            .ok()
            .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(str::to_string))
            .unwrap_or_else(|| "failed".into());
        UiError {
            kind,
            message: e.to_string(),
        }
    }
}

impl From<std::io::Error> for UiError {
    fn from(e: std::io::Error) -> Self {
        BridgeError::from(e).into()
    }
}

type R<T> = Result<T, UiError>;

/// Run blocking bridge work off the UI thread.
async fn blocking<T: Send + 'static>(
    b: &State<'_, Bridge>,
    f: impl FnOnce(&KitchenBridge) -> R<T> + Send + 'static,
) -> R<T> {
    let b = Arc::clone(b.inner());
    // one-shot: one kitchen call for the window
    tauri::async_runtime::spawn_blocking(move || f(&b))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
}

#[derive(Serialize)]
struct ListedProject {
    #[serde(flatten)]
    project: Project,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_tracker: Option<storage::Tasks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    storage: Option<storage::Plan>,
}

#[tauri::command]
async fn list_projects(b: State<'_, Bridge>, g: GuestState<'_>) -> R<Vec<ListedProject>> {
    let mut all = if g.mode() == guest::Mode::Host {
        blocking(&b, |b| {
            let projects = b.ensure_seeded()?;
            let plans = b.store().storage_plans()?;
            Ok(projects
                .into_iter()
                .map(|project| ListedProject {
                    task_tracker: Some(plans.get(&project.id).copied().unwrap_or_default().tasks),
                    storage: Some(plans.get(&project.id).copied().unwrap_or_default()),
                    project,
                })
                .collect::<Vec<_>>())
        })
        .await?
    } else {
        vec![]
    };
    all.extend(g.projects().into_iter().map(|project| ListedProject {
        project,
        task_tracker: None,
        storage: None,
    }));
    Ok(all)
}

#[tauri::command]
async fn change_memory_provider(
    b: State<'_, Bridge>,
    id: String,
    provider: storage::Memories,
    choice: storage::MemoryChoice,
) -> R<()> {
    blocking(&b, move |b| {
        Ok(b.store().with_memory(&id, provider, || {
            storage::change_memory(b.store(), &id, choice)
        })?)
    })
    .await
}

#[tauri::command]
async fn open_local_web(b: State<'_, Bridge>, id: String, plow: bool) -> R<()> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(local_web::open(plow)?)
    })
    .await
}

#[tauri::command]
async fn sync_project_tasks(
    b: State<'_, Bridge>,
    id: String,
    tracker: storage::Tasks,
) -> R<beads::SyncOutcome> {
    blocking(&b, move |b| Ok(beads::sync_project(b, &id, tracker)?)).await
}

#[tauri::command]
async fn change_task_tracker(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        let _guard = b.swarm_lock();
        Ok(storage::switch_to_beads(b.store(), &id)?)
    })
    .await
}

#[tauri::command]
async fn ensure_project_swarms(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: Option<String>,
) -> R<team::SwarmReport> {
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let report = team::prepare_host_swarms(b, &|| !s.is_stopped(), host.as_deref())?;
        // A pass cut short by Stop left the rest unchecked, not failed.
        match stopped_refusal(s.is_stopped(), "ensure_project_swarms") {
            Some(stopped) => Err(stopped),
            None => Ok(report),
        }
    })
    .await
}

/// What this copy of Yoke is, and the rooms it joined.
#[derive(Serialize)]
struct AppMode {
    mode: guest::Mode,
    rooms: Vec<guest::GuestView>,
}

/// ⌃⌥⌘. from anywhere, and Stop Everything in the app menu. Both only stop: pressing either
/// while stopped changes nothing. A key macOS refuses is noted for Settings; the menu item and ⌘.
/// in the window still work.
fn stop_key_and_menu(app: &tauri::App, stop: &Arc<stop::Stop>) {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    use tauri::{Emitter, Manager};
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let s = Arc::clone(stop);
    let key = app
        .global_shortcut()
        .on_shortcut(stop::GLOBAL_KEY, move |_, _, e| {
            if e.state == ShortcutState::Pressed {
                s.stop("key");
            }
        });
    if let Err(e) = &key {
        eprintln!("stop: macOS refused ⌃⌥⌘. ({e}); the menu item and ⌘. in the window still work");
    }
    stop.set_global_key(key.is_ok());
    let menu = (|| {
        let menu = Menu::default(app.handle())?;
        let item = MenuItem::with_id(
            app,
            stop::MENU_ID,
            "Stop Everything",
            true,
            // The same key as the global one; muda reads this string as the plugin does.
            Some(stop::GLOBAL_KEY),
        )?;
        let settings = MenuItem::with_id(
            app,
            "settings",
            "Settings…",
            true,
            shortcuts::accel("settings").as_deref(),
        )?;
        // Keep Settings after About, followed by Stop and the standard Services group.
        if let Some(MenuItemKind::Submenu(first)) = menu.items()?.into_iter().next() {
            first.insert(&settings, 2)?;
            first.insert(&PredefinedMenuItem::separator(app)?, 3)?;
            first.insert(&item, 4)?;
            first.insert(&PredefinedMenuItem::separator(app)?, 5)?;
        }
        // Emergency Stop… (asks first) goes right after Stop Everything. A failure here leaves
        // the menu without shortcuts but keeps Settings… and Stop Everything.
        if let Err(e) = shortcuts::add_to_menu(app, &menu, 5) {
            eprintln!("couldn't add keyboard shortcuts to the menu: {e}");
        }
        app.set_menu(menu)?;
        tauri::Result::Ok(())
    })();
    if let Err(e) = menu {
        eprintln!("stop: couldn't add Stop Everything to the menu: {e}");
    }
    let s = Arc::clone(stop);
    app.on_menu_event(move |app, e| {
        if e.id() == "settings" {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Err(error) = app.emit("open-settings", ()) {
                eprintln!("couldn't open Settings from the menu: {error}");
            }
        } else if let Some(id) = shortcuts::from_menu_id(e.id().as_ref()) {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if let Err(error) = app.emit(shortcuts::EVENT, id) {
                eprintln!("couldn't run the {id} shortcut from the menu: {error}");
            }
        } else if e.id() == stop::MENU_ID {
            s.stop("menu");
        }
    });
}

fn bring_forward<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn bring_main_forward<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        bring_forward(&window);
    }
}

/// ⌘⇧2 from any app: the window takes a screenshot into the message box on screen. While
/// stopped, or without Screen Recording, Yoke comes forward to say why it can't. A key macOS
/// refuses (another app holds it) leaves the composer's own screenshot button.
fn capture_anywhere_key(app: &tauri::App, stop: &Arc<stop::Stop>) {
    use tauri::{Emitter, Manager};
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let s = Arc::clone(stop);
    let key = app
        .global_shortcut()
        .on_shortcut(capture::ANYWHERE_KEY, move |app, _, e| {
            if e.state != ShortcutState::Pressed {
                return;
            }
            // A Mac that only joined attaches nothing; on a host the window knows which project is
            // on screen.
            let guest = app.try_state::<Arc<guest::Guest>>();
            if guest.is_some_and(|g| g.mode() == guest::Mode::Guest) {
                return;
            }
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            if capture::forward_first(s.is_stopped(), capture::screen_access()) {
                bring_forward(&window);
            }
            if let Err(e) = window.emit(capture::ANYWHERE_EVENT, ()) {
                eprintln!("couldn't start a screenshot from ⌘⇧2: {e}");
            }
        });
    if let Err(e) = key {
        eprintln!("capture: macOS refused ⌘⇧2 ({e}); the screenshot button still works");
    }
}

/// Whether the host-only work this Mac runs on its own (staffing, limit moves, reviews,
/// Here/Away) waits: while everything is stopped, or while this Mac hosts nothing. A room it
/// joined doesn't pause it: the work is for this Mac's own projects.
fn host_work_paused(stop: &stop::Stop, g: &guest::Guest) -> bool {
    stop.is_stopped() || g.mode() != guest::Mode::Host
}

/// While stopped, nothing new starts; reading, settings and Resume still work.
fn stopped_refusal(stopped: bool, cmd: &str) -> Option<UiError> {
    let what = stop::refused(cmd).filter(|_| stopped)?;
    Some(UiError {
        kind: "stopped".into(),
        message: format!("Everything is stopped. Resume to {what}."),
    })
}

/// Why `cmd` doesn't go on, if a Stop came since it was pressed: to Resume while everything is
/// stopped, and `resumed` once it no longer is. That one isn't of kind "stopped", since nothing is.
fn overtaken(press: &stop::Pressed, cmd: &str, resumed: &str) -> Option<UiError> {
    stopped_refusal(press.is_stopped_now(), cmd).or_else(|| {
        press.is_stopped().then(|| UiError {
            kind: "invalid".into(),
            message: resumed.into(),
        })
    })
}

/// Why `cmd` sent no invite: that everything is stopped, if it is, or else `e`. An error that says
/// the invite may still work stays as it is, since the host has to act on it.
fn unsent_refusal(stopped: bool, cmd: &str, e: UiError) -> UiError {
    if [rooms::INVITE_NOT_WITHDRAWN, rooms::REQUESTER_NOT_REOPENED].contains(&e.message.as_str()) {
        return e;
    }
    stopped_refusal(stopped, cmd).unwrap_or(e)
}

/// The global stop's state, for the window's bar.
#[tauri::command]
fn stop_state(s: State<'_, Arc<stop::Stop>>) -> stop::StopState {
    s.state()
}

/// Stop everything, from the window's key, Emergency Stop… or a kitchen's Retry: kitchens not yet
/// suspended are asked again.
#[tauri::command]
fn stop_all(s: State<'_, Arc<stop::Stop>>, by: String) -> stop::StopState {
    s.inner().stop(stop::by_from_window(&by))
}

/// Resume. `reopen`: kitchens the person ticked after Yoke couldn't read its saved stop.
#[tauri::command]
fn resume_all(
    s: State<'_, Arc<stop::Stop>>,
    reopen: Option<Vec<store::KitchenRef>>,
) -> R<stop::StopState> {
    s.inner()
        .resume(&reopen.unwrap_or_default())
        .map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
}

/// Reopen again the kitchens the last Resume couldn't reopen.
#[tauri::command]
fn stop_retry_reopen(s: State<'_, Arc<stop::Stop>>) -> R<stop::StopState> {
    s.inner().retry_reopen().map_err(|message| UiError {
        kind: "failed".into(),
        message,
    })
}

/// The project kitchens not running now, for the person to tick when Yoke couldn't read
/// which ones its stop suspended.
#[tauri::command]
async fn stop_suspended_kitchens(b: State<'_, Bridge>) -> R<Vec<store::KitchenRef>> {
    blocking(&b, move |b| {
        stop::suspended_now(b).map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
    })
    .await
}

/// Whether the room relay answers; the window hides room controls until it does.
#[tauri::command]
async fn relay_up() -> bool {
    // one-shot: one relay health check
    tauri::async_runtime::spawn_blocking(|| relay::answers(&relay::base()))
        .await
        .unwrap_or(false)
}

/// What the window says when this build can't sign in; the reason goes only to the log.
const SIGN_IN_UNAVAILABLE: &str = "Sign-in isn't available yet. We'll turn it on soon.";

impl From<auth::AuthError> for UiError {
    fn from(e: auth::AuthError) -> Self {
        if let auth::AuthError::NotConfigured(_) = e {
            eprintln!("yoke: {e}");
            return UiError {
                kind: "not_configured".into(),
                message: SIGN_IN_UNAVAILABLE.into(),
            };
        }
        // An account action's own words are written to be shown, as is a refusal naming the
        // server a sign-in isn't for; the UI shows nothing else verbatim.
        let kind = match e {
            auth::AuthError::Cancelled => "cancelled",
            auth::AuthError::Account(_) | auth::AuthError::NotCovered(_) => "account",
            _ => "auth",
        };
        UiError {
            kind: kind.into(),
            message: e.to_string(),
        }
    }
}

async fn on_auth<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, auth::AuthError> + Send + 'static,
) -> R<T> {
    // one-shot: one sign-in call
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

/// What the window says when this Mac couldn't check its saved sign-in (offline, Clerk down,
/// the Keychain refusing the read); the reason goes only to the log.
const SIGN_IN_UNCHECKED: &str = "Couldn't reach sign-in.";

/// Who is signed in to Clerk: `None` only when there is no session (or no sign-in in this build).
/// A session that couldn't be checked is an `unchecked` error, so the window doesn't call a
/// person signed out who still is.
#[tauri::command]
async fn auth_person() -> R<Option<auth::Person>> {
    // one-shot: one sign-in read
    match tauri::async_runtime::spawn_blocking(auth::person).await {
        Ok(r) => person_answer(r),
        // A read that never finished couldn't check anything either: it isn't a sign-out.
        Err(e) => person_answer(Err(auth::AuthError::Failed(e.to_string()))),
    }
}

fn person_answer(r: Result<Option<auth::Person>, auth::AuthError>) -> R<Option<auth::Person>> {
    match r {
        Ok(p) => Ok(p),
        Err(auth::AuthError::SignedOut | auth::AuthError::NotConfigured(_)) => Ok(None),
        // AuthError's words carry no token: Clerk's error code, an HTTP status or a Keychain code.
        Err(e) => {
            eprintln!("yoke: couldn't check the saved sign-in: {e}");
            Err(UiError {
                kind: "unchecked".into(),
                message: SIGN_IN_UNCHECKED.into(),
            })
        }
    }
}

/// Whether signing in can work in this build (false when Clerk isn't set up).
#[tauri::command]
async fn auth_available() -> bool {
    on_auth(auth::configured).await.is_ok()
}

/// Sign in through the system browser; returns once the person is signed in, with Yoke in front
/// again whether or not the browser lets its page open Yoke, or fails.
#[tauri::command]
async fn auth_sign_in(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    log_in: Option<bool>,
) -> R<auth::Person> {
    let g = Arc::clone(g.inner());
    let bridge = Arc::clone(b.inner());
    let person = on_auth(move || {
        // The window says only that it didn't finish; an AuthError never carries a token.
        let person = auth::sign_in(log_in.unwrap_or(false)).inspect_err(|e| {
            if *e != auth::AuthError::Cancelled {
                eprintln!("yoke: sign-in didn't finish: {e}");
            }
        })?;
        if let Err(e) = owners::signed_in(bridge.store(), &person) {
            eprintln!("yoke: couldn't record who signed in on this Mac: {e}");
        }
        g.signed_in();
        Ok(person)
    })
    .await?;
    bring_main_forward(&app);
    preview_cleanup::start(Arc::clone(b.inner()), Arc::clone(s.inner()));
    Ok(person)
}

/// Stop waiting for the browser: a pending `auth_sign_in` fails as cancelled.
#[tauri::command]
fn auth_cancel_sign_in() {
    auth::cancel_sign_in();
}

/// Sign out here; with `expected_user`, only while that person is the one signed in.
#[tauri::command]
async fn auth_sign_out(r: RoomsState<'_>, expected_user: Option<String>) -> R<()> {
    let r = Arc::clone(r.inner());
    on_auth(move || {
        r.signing_out(|| match expected_user {
            Some(user) => auth::sign_out_as(&user),
            None => auth::sign_out(),
        })
    })
    .await
}

/// Remove this Mac from `expected_user`'s account: their Memory cache here goes, and they are
/// signed out here. Refused when someone else signed in after the confirmation opened.
#[tauri::command]
async fn auth_remove_mac(b: State<'_, Bridge>, r: RoomsState<'_>, expected_user: String) -> R<()> {
    let store = b.store().dir().to_path_buf();
    let r = Arc::clone(r.inner());
    on_auth(move || {
        r.signing_out(|| auth::remove_mac(&expected_user, |user| memory_store::clear(&store, user)))
    })
    .await
}

/// Delete `expected_user`'s Yoke account for good, through the relay, then clear their Memory
/// cache here and sign out. A failed deletion leaves everything as it was, to retry.
#[tauri::command]
async fn auth_delete_account(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    expected_user: String,
    erases: Vec<String>,
) -> R<()> {
    let store = b.store().dir().to_path_buf();
    let r = Arc::clone(r.inner());
    on_auth(move || {
        r.signing_out(|| {
            auth::delete_account(
                &expected_user,
                &relay::base(),
                |server, token| yoke_account::delete(server, token, &erases),
                |user| memory_store::clear_deleted(&store, user),
            )
        })
    })
    .await
}

/// The projects on the server that deleting `expected_user`'s account erases for everyone in them.
#[tauri::command]
async fn auth_projects(expected_user: String) -> R<serde_json::Value> {
    on_auth(move || {
        let base = relay::base();
        let token = auth::token_of(&expected_user, &base)?;
        yoke_account::projects(&base, &token).map_err(auth::AuthError::Account)
    })
    .await
}

/// `expected_user`'s messages with Yoke's customer success group after message `after`, or
/// null once someone else is signed in: the token is checked to be theirs as it is read, so a
/// switch to another account and back during a read never shows one account's to the other.
#[tauri::command]
async fn support_dm_list(expected_user: String, after: u64) -> R<serde_json::Value> {
    on_auth(move || {
        support_dm::list_as(
            support_dm::SITE,
            auth::token_of(&expected_user, support_dm::SITE),
            after,
        )
    })
    .await
}

/// `expected_user`'s support tickets with news, as [`support_dm_list`] reads messages: null once
/// someone else is signed in.
#[tauri::command]
async fn support_ticket_updates(expected_user: String) -> R<serde_json::Value> {
    on_auth(move || {
        support_dm::tickets_as(
            support_dm::SITE,
            auth::token_of(&expected_user, support_dm::SITE),
        )
    })
    .await
}

/// Who is in Yoke's customer success group, by handle and name.
#[tauri::command]
async fn support_dm_team(expected_user: String) -> R<serde_json::Value> {
    on_auth(move || {
        let token = auth::token_of(&expected_user, support_dm::SITE)?;
        support_dm::team(support_dm::SITE, &token).map_err(auth::AuthError::Account)
    })
    .await
}

/// As `expected_user`, refused once someone else is signed in: write to a member of the group
/// (`to`, a handle), or answer in conversation `conversation`, which `to` replaces once it's gone.
#[tauri::command]
async fn support_dm_send(
    expected_user: String,
    to: Option<String>,
    conversation: Option<u64>,
    message: String,
) -> R<serde_json::Value> {
    on_auth(move || {
        let token = auth::token_of(&expected_user, support_dm::SITE)?;
        let to = to.as_deref();
        support_dm::send(support_dm::SITE, &token, conversation, to, &message)
            .map_err(auth::AuthError::Account)
    })
    .await
}

/// As `expected_user`, the member in `conversation`, stop or allow again the other person's
/// messages; refused once someone else is signed in.
#[tauri::command]
async fn support_dm_block(
    expected_user: String,
    conversation: u64,
    on: bool,
) -> R<serde_json::Value> {
    on_auth(move || {
        let token = auth::token_of(&expected_user, support_dm::SITE)?;
        support_dm::block(support_dm::SITE, &token, conversation, on)
            .map_err(auth::AuthError::Account)
    })
    .await
}

/// One part of a project on the server, read as `expected_user` for the copy they keep of it.
#[tauri::command]
async fn auth_project_read(
    expected_user: String,
    project: String,
    part: String,
    since: u64,
) -> R<serde_json::Value> {
    on_auth(move || {
        let base = relay::base();
        let token = auth::token_of(&expected_user, &base)?;
        yoke_account::project_part(&base, &token, &project, &part, since)
            .map_err(auth::AuthError::Account)
    })
    .await
}

/// Save a project's copy in ~/Downloads and show it in Finder. Returns the file's name.
#[tauri::command]
async fn auth_save_export(b: State<'_, Bridge>, name: String, text: String) -> R<String> {
    blocking(&b, move |_| {
        let to = library::save_json(&store::home().join("Downloads"), &name, &text)?;
        // The copy is made either way; Finder not coming forward isn't worth an error.
        let _ = links::reveal(&to);
        Ok(to
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default())
    })
    .await
}

/// `expected_user`'s own photo as a `data:` URL; `None` when they have none. One that can't be
/// read is an error instead, so the window never says someone with a photo has none.
#[tauri::command]
async fn auth_photo(expected_user: String) -> R<Option<String>> {
    on_auth(move || {
        let unread = || "Your photo couldn't be loaded.".to_string();
        let person = auth::read_profile(&expected_user, &relay::base(), |server, token| {
            yoke_account::profile(server, token).map_err(|_| unread())
        })?;
        let Some(photo) = person.photo else {
            return Ok(None);
        };
        let shown = photo::load(&photo).map(Some);
        shown.ok_or_else(|| auth::AuthError::Account(unread()))
    })
    .await
}

/// The signed-in person's access token for support on yoke.is: None when no one is signed in, an
/// error in fixed words when the sign-in couldn't be checked.
fn support_token() -> Result<Option<String>, String> {
    support_answer(auth::access_token_for(support_api::SITE))
}

fn support_answer(token: Result<String, auth::AuthError>) -> Result<Option<String>, String> {
    match token {
        Ok(t) => Ok(Some(t)),
        Err(auth::AuthError::SignedOut | auth::AuthError::NotConfigured(_)) => Ok(None),
        Err(e @ auth::AuthError::NotCovered(_)) => Err(e.to_string()),
        Err(e) => {
            eprintln!("yoke: support couldn't check the saved sign-in: {e}");
            Err(SIGN_IN_UNCHECKED.into())
        }
    }
}

async fn on_support<T: Send + 'static>(
    f: impl FnOnce(&std::path::Path) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let dir = store::Store::default_dir();
    // one-shot: one request to yoke.is the person asked for
    tauri::async_runtime::spawn_blocking(move || f(&dir))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            kind: support_api::error_kind(&message).into(),
            message,
        })
}

/// Help's Create ticket: a ticket on yoke.is for the signed-in person, with `message` as its first
/// words. Its secret link is kept on this Mac; the window gets it with the number and thread. `bug`
/// and `picture` come with one about a selected part of the window.
#[tauri::command]
async fn support_ticket_create<Rt: tauri::Runtime>(
    app: tauri::AppHandle<Rt>,
    message: String,
    bug: Option<bool>,
    picture: Option<String>,
) -> R<support_api::Ticket> {
    let version = app.package_info().version.to_string();
    on_support(move |dir| {
        let token = support_token()?;
        support_api::create(
            support_api::SITE,
            dir,
            token.as_deref(),
            support_api::New {
                message: &message,
                bug: bug.unwrap_or(false),
                picture: picture.as_deref(),
            },
            &version,
            chat::now_ms(),
        )
    })
    .await
}

/// `expected_user`'s tickets on yoke.is, wherever they were made. Once someone else is signed in,
/// nothing is asked: the window drew this for the person before.
#[tauri::command]
async fn support_tickets_mine(expected_user: String) -> R<support_api::Mine> {
    on_support(move |_| {
        let token = match auth::token_of(&expected_user, support_api::SITE) {
            Err(auth::AuthError::Account(_)) => None,
            token => support_answer(token)?,
        };
        support_api::mine(support_api::SITE, token.as_deref())
    })
    .await
}

/// A ticket as yoke.is has it now: one this Mac made, or by `link`, as the person's list gave it.
#[tauri::command]
async fn support_ticket_read(number: u64, link: Option<String>) -> R<support_api::Ticket> {
    on_support(move |dir| support_api::read(support_api::SITE, dir, number, link.as_deref())).await
}

/// The person's reply on a ticket, found as [`support_ticket_read`] does; None when it went but
/// couldn't be read back.
#[tauri::command]
async fn support_ticket_send(
    number: u64,
    link: Option<String>,
    message: String,
) -> R<Option<support_api::Ticket>> {
    on_support(move |dir| {
        support_api::send(support_api::SITE, dir, number, link.as_deref(), &message)
    })
    .await
}

/// The customer success group, by handle and name, for @mention and direct messages.
#[tauri::command]
async fn support_team() -> R<Vec<support_api::Member>> {
    on_support(|_| support_api::team(support_api::SITE, support_token()?.as_deref())).await
}

/// Change `expected_user`'s own name in their Yoke account; who they are now.
#[tauri::command]
async fn auth_set_name(g: GuestState<'_>, expected_user: String, name: String) -> R<auth::Person> {
    let g = g.inner().clone();
    on_auth(move || {
        let person = auth::edit_profile(&expected_user, &relay::base(), |server, token| {
            yoke_account::set_name(server, token, &name)
        })?;
        // The room they joined hears of it now, not when it next asks Clerk.
        g.profile_changed();
        Ok(person)
    })
    .await
}

/// Put `jpeg` (base64) in place of `expected_user`'s own photo.
#[tauri::command]
async fn auth_set_photo(g: GuestState<'_>, expected_user: String, jpeg: String) -> R<auth::Person> {
    use base64::Engine;
    let g = g.inner().clone();
    on_auth(move || {
        // Unreadable base64 reads as no picture, which is refused like any other non-JPEG.
        let jpeg = base64::engine::general_purpose::STANDARD.decode(jpeg);
        let jpeg = jpeg.unwrap_or_default();
        let person = auth::edit_profile(&expected_user, &relay::base(), |server, token| {
            yoke_account::set_photo(server, token, &jpeg)
        })?;
        g.profile_changed();
        Ok(person)
    })
    .await
}

#[tauri::command]
async fn auth_remove_photo(g: GuestState<'_>, expected_user: String) -> R<auth::Person> {
    let g = g.inner().clone();
    on_auth(move || {
        let person = auth::edit_profile(&expected_user, &relay::base(), |server, token| {
            yoke_account::remove_photo(server, token)
        })?;
        g.profile_changed();
        Ok(person)
    })
    .await
}

/// A room member's photo, at the address the relay gave for it, as a `data:` URL.
#[tauri::command]
async fn person_photo(photo: String) -> Option<String> {
    // one-shot: one picture read, with its own time limit
    tauri::async_runtime::spawn_blocking(move || photo::load(&photo))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
fn app_mode(g: GuestState<'_>) -> AppMode {
    AppMode {
        mode: g.mode(),
        rooms: g.views(),
    }
}

/// Whether this launch looks up tools: only a folder that hosts, joined room or not. Any other
/// folder (a guest's, or a first launch that hasn't chosen) refuses every tool until it hosts.
pub(crate) fn tools_at_launch(g: &guest::Guest, b: &KitchenBridge) -> bool {
    let host = g.mode() == guest::Mode::Host;
    b.set_guest(!host);
    host
}

/// First launch: this Mac hosts. Its tools are looked up from now on.
#[tauri::command]
async fn choose_host(b: State<'_, Bridge>, g: GuestState<'_>) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        from_room(g.choose_host())?;
        b.set_guest(false);
        b.resolve_tools();
        Ok(())
    })
    .await
}

/// Join a room by its invite link, as `name`.
#[tauri::command]
async fn guest_join(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    link: String,
    name: String,
) -> R<guest::GuestView> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.join(&link, &name))).await
}

/// An invite link macOS opened Yoke with, kept until the window takes it.
#[derive(Default)]
struct JoinLink(std::sync::Mutex<Option<String>>);

/// The invite link Yoke was opened with, once; the window puts it in the Join form.
#[tauri::command]
fn take_join_link(j: State<'_, JoinLink>) -> Option<String> {
    j.0.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// Keep an opened `yoke://join/…` link for the window, and tell it one came.
fn keep_join_link(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    use tauri::{Emitter, Manager};
    if let Some(link) = guest::join_link_in(urls.iter().map(tauri::Url::as_str)) {
        *app.state::<JoinLink>()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(link);
        drop(app.emit("join-link", ""));
    }
}

#[derive(Default)]
struct SharedItemLink(std::sync::Mutex<Option<shared_item_link::Opened>>);

/// Take an opened item link once and resolve it in this Mac's existing projects.
#[tauri::command]
async fn take_shared_item_link(
    pending: State<'_, SharedItemLink>,
    guest: GuestState<'_>,
    rooms: RoomsState<'_>,
    shares: ItemSharesState<'_>,
) -> R<Option<shared_item_link::Destination>> {
    let link = match pending.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
        None => return Ok(None),
        // The window opens it only in a project it has, as it does a shared item.
        Some(shared_item_link::Opened::Message(to)) => return Ok(Some(to)),
        Some(shared_item_link::Opened::Item(link)) => link,
    };
    let guest = Arc::clone(guest.inner());
    let rooms = Arc::clone(rooms.inner());
    let shares = Arc::clone(shares.inner());
    on_auth(move || {
        let Some(person) = auth::person()? else {
            return Ok(None);
        };
        let project = match guest.mode_in(&link.room) {
            guest::Mode::Host => rooms.project_for_shared_item(&link.room),
            guest::Mode::Guest => guest
                .may_open_shared_item(&link.room, &person.user_id)
                .then(|| link.room.clone()),
            guest::Mode::Fresh => None,
        };
        let Some(project) = project else {
            return Ok(None);
        };
        let id = match &link.share {
            None => link.id,
            // A task or epic sealed under an alias: only its host's own link record says which.
            Some(share) => match shares.shared_in(&link.room, share) {
                Some((owner, target)) if owner == project && same_kind(target.kind, link.kind) => {
                    target.id
                }
                _ => return Ok(None),
            },
        };
        Ok(Some(shared_item_link::Destination {
            project,
            kind: link.kind,
            id,
        }))
    })
    .await
}

fn same_kind(saved: item_shares::Kind, asked: shared_item_link::ItemKind) -> bool {
    matches!(
        (saved, asked),
        (item_shares::Kind::Task, shared_item_link::ItemKind::Task)
            | (item_shares::Kind::Epic, shared_item_link::ItemKind::Epic)
    )
}

fn keep_opened_links(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    use tauri::{Emitter, Manager};
    if urls.iter().any(|url| url.as_str() == auth::OPEN_YOKE_URL) {
        bring_main_forward(app);
    }
    keep_join_link(app, urls);
    if let Some(link) = urls.iter().find_map(shared_item_link::Opened::parse) {
        *app.state::<SharedItemLink>()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(link);
        drop(app.emit("shared-item-link", ""));
    }
}

#[tauri::command]
fn guest_view(g: GuestState<'_>, id: String) -> Option<guest::GuestView> {
    g.view(&id)
}

/// Leave the room `id`: this Mac forgets its key and token.
#[tauri::command]
async fn guest_leave(b: State<'_, Bridge>, g: GuestState<'_>, id: String) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let _held = g.own_agents();
        if let Ok(me) = g.with(&id, own_actor) {
            from_room(
                g.end_own_agents(&id, &store::home(), &|agent| match stop_on_node(
                    b,
                    &id,
                    agent,
                    me.clone(),
                ) {
                    Ok(_) => Ok(()),
                    Err(e) => Err(why_failed(&e)),
                }),
            )?;
        }
        from_room(g.leave(&id))
    })
    .await
}

/// What went wrong in `e`, to put in a sentence of one's own.
fn why_failed(e: &UiError) -> String {
    let said = e.message.as_str();
    said.strip_prefix("command failed: ").unwrap_or(said).into()
}

/// This person in the project they joined, as the audit log names them.
fn own_actor(r: &mut guest::GuestRoom) -> audit::Actor {
    audit::Actor {
        name: r.j.name.clone(),
        kind: "person".into(),
        id: Some(r.j.member.clone()),
    }
}

/// The person whose Mac this is, as the audit log names them in their own projects.
fn host_actor(b: &KitchenBridge) -> audit::Actor {
    audit::Actor::host(b.store().dir())
}

/// Canvas parts from the host since the last call, and whether to sync again.
#[tauri::command]
fn guest_canvas_take(g: GuestState<'_>, id: String) -> guest::CanvasTake {
    g.take_canvas(&id)
}

/// Ask the host to send `bead`'s canvas `canvas` to agents, as this guest, whose window
/// `drew` that much of it.
#[tauri::command]
async fn guest_canvas_ask(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    bead: String,
    canvas: String,
    drew: Option<String>,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(g.ask_canvas(&id, &bead, &canvas, drew))
    })
    .await
}

/// Send canvas parts to the host.
#[tauri::command]
fn guest_canvas_send(g: GuestState<'_>, id: String, parts: Vec<canvas_room::Part>) -> R<()> {
    from_room(g.send_canvas(&id, &parts))
}

/// Send this window's cursor to the host, which passes it on to the room.
#[tauri::command]
fn guest_canvas_cursor(g: GuestState<'_>, id: String, cursor: canvas_room::Cursor) -> R<()> {
    from_room(g.send_cursor(&id, &cursor))
}

/// Forget a message the host refused, or one that failed.
#[tauri::command]
fn guest_dismiss(g: GuestState<'_>, id: String, msg: String) -> R<()> {
    from_room(g.with(&id, |r| r.dismiss(&msg)))
}

/// An Owner guest's invite link for `role`, made by the host's app (it lets one person join:
/// show it, never log it).
#[tauri::command]
async fn guest_invite(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
    role: Option<String>,
) -> R<String> {
    let role = invite_role(role.as_deref())?;
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.invite(&id, role, &name))).await
}

/// An Owner guest lists the room's members (`act` "list"), or asks the host's app to admit or
/// remove `member`; the members as the host knows them after it.
#[tauri::command]
async fn guest_members(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    act: String,
    member: Option<String>,
) -> R<Vec<room::Member>> {
    let member = member.unwrap_or_default();
    let ask = match act.as_str() {
        "list" => room::OwnerAsk::Members,
        "admit" => room::OwnerAsk::Admit { member },
        "remove" => room::OwnerAsk::Remove { member },
        other => {
            return Err(BridgeError::Invalid(format!("unknown members action {other:?}")).into())
        }
    };
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.members(&id, ask))).await
}

/// A new `backend` agent called `name` in a joined project, started by the host's app on the
/// host's Mac for an Owner guest: started, or waiting for the host's Approve.
#[tauri::command]
async fn guest_hire(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
    backend: String,
) -> R<crate::guest::Hired> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.hire(&id, name.trim(), &backend))).await
}

/// An invited person joins public channel `channel` of a joined project (`join`), or leaves it,
/// which undoes it: the host's app checks they were let in, and does it.
#[tauri::command]
async fn guest_channel_join(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    channel: String,
    join: bool,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.set_joined(&id, &channel, join))).await
}

/// This Mac's own agents that may still run, for their own person's window alone: each one's name
/// and kind. The project hears of one only when the person adds it.
#[tauri::command]
async fn own_agents_here(b: State<'_, Bridge>) -> R<Vec<(String, String)>> {
    blocking(&b, move |_| Ok(node_local::own_agents(&store::home()))).await
}

/// Take this Mac's own agent `name` out of a joined project: the offered agents after it.
#[tauri::command]
async fn guest_withdraw_agent(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
) -> R<Vec<crate::guest::OfferView>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.withdraw_agent(&id, &name))).await
}

/// Add this Mac's own agent `name` to a joined project, or offer it again, Withdraw's undo: the
/// offered agents after it.
#[tauri::command]
async fn guest_offer_agent(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
) -> R<Vec<crate::guest::OfferView>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.offer_agent(&id, &name))).await
}

/// Send `text` to the own agent `agent` of the Owner `member`, in `channel` of project `id`: its
/// person's Yoke runs it or waits for their Approve, and the answer comes back to the thread.
#[tauri::command]
async fn owner_agent_ask(
    g: GuestState<'_>,
    r: RoomsState<'_>,
    id: String,
    member: String,
    agent: String,
    text: String,
    channel: Option<String>,
) -> R<()> {
    let to = room::OwnerAgentRef {
        member,
        name: agent,
    };
    on_dms(g, r, move |g, r| {
        if g.hosts(&id) {
            r.ask_owner_agent(&id, &to, &text, channel.as_deref())
        } else {
            g.ask_owner_agent(&id, &to, &text, channel.as_deref())
        }
    })
    .await
}

/// This person's Approve (`yes`) or Deny of message `ask` to one of their own agents, from the
/// joined project `id`.
#[tauri::command]
async fn guest_answer_agent_ask(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    ask: String,
    yes: bool,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| from_room(g.answer_agent_ask(&id, &ask, yes))).await
}

/// The host's reusable secret link for `role`, made by the host's app for an Owner guest if
/// there is no live one yet, working for `lasts` milliseconds (none: until revoked); the host's
/// links after it, each naming the project `name` (each carries the room key: show it, never log
/// it).
#[tauri::command]
async fn guest_link(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
    role: String,
    lasts: Option<u64>,
) -> R<Vec<room::LinkView>> {
    let role = invite_role(Some(&role))?;
    let lasts = room::link_lasts(lasts).map_err(BridgeError::Invalid)?;
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(g.links(&id, room::OwnerAsk::Link { role, lasts }, &name))
    })
    .await
}

/// The host's reusable secret links, as the host's app answers an Owner guest, with how many
/// joined through each.
#[tauri::command]
async fn guest_links(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
) -> R<Vec<room::LinkView>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(g.links(&id, room::OwnerAsk::Links, &name))
    })
    .await
}

/// An Owner guest asks the host's app to revoke one of its secret links; the host's links after.
#[tauri::command]
async fn guest_link_revoke(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    name: String,
    link: String,
) -> R<Vec<room::LinkView>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(g.links(&id, room::OwnerAsk::RevokeLink { link }, &name))
    })
    .await
}

#[tauri::command]
async fn add_project(
    b: State<'_, Bridge>,
    name: String,
    folder: String,
    host: String,
    kitchen: String,
    storage: Option<storage::Setup>,
    without_agents: Option<bool>,
) -> R<Project> {
    blocking(&b, move |b| {
        let without_agents = without_agents == Some(true);
        let host = if host.trim().is_empty() {
            store::LOCAL.to_string()
        } else {
            host.trim().to_string()
        };
        let _ = kitchen;
        // A remote Mac is saved by the address the connection check actually reached.
        let host = if host == store::LOCAL {
            host
        } else {
            b.reachable_host(&host)?
        };
        Ok(setup::add_project(
            b,
            &store::home(),
            &host,
            &folder,
            &name,
            storage.unwrap_or_default(),
            without_agents,
        )?)
    })
    .await
}

#[tauri::command]
async fn rename_project(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    subtitle: Option<String>,
    folder: Option<String>,
) -> R<Project> {
    blocking(&b, move |b| {
        Ok(setup::edit_project(
            b,
            &id,
            &name,
            subtitle.as_deref(),
            folder.as_deref(),
        )?)
    })
    .await
}

#[tauri::command]
async fn set_chief(b: State<'_, Bridge>, id: String, chief: String) -> R<Project> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        Ok(agents::rename_concierge(b, &p, &chief)?)
    })
    .await
}

#[tauri::command]
fn front_desks(b: State<'_, Bridge>) -> std::collections::BTreeMap<String, String> {
    b.config().front_desks
}

#[tauri::command]
async fn set_front_desk(b: State<'_, Bridge>, id: String, cook: Option<String>) -> R<()> {
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(b.set_front_desk(&project, cook.as_deref())?)
    })
    .await
}

/// What Settings offers for a project's Concierge to run on, and what it is on now.
#[tauri::command]
async fn concierge_model(b: State<'_, Bridge>, id: String) -> R<concierge_model::Offer> {
    blocking(&b, move |b| {
        Ok(concierge_model::offer(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// Restart a project's Concierge on `pick`, the id of one of [`concierge_model`]'s picks, and save
/// it. Answers once the Concierge has checked in, or after a minute; later if it had to be put back.
#[tauri::command]
async fn set_concierge_model(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    pick: String,
) -> R<concierge_model::Switch> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(concierge_model::switch(b, &stop, &project, &pick)?)
    })
    .await
}

#[tauri::command]
async fn set_improving(b: State<'_, Bridge>, id: String, on: bool) -> R<Project> {
    blocking(&b, move |b| {
        let _guard = b.swarm_lock();
        Ok(b.store().set_improving(&id, on)?)
    })
    .await
}

/// What the person is told when `what` of a removed project, which the Remove prompt said would be
/// deleted, is still in `dir`.
fn undeleted(what: &str, dir: &std::path::Path) -> String {
    let shown = match dir.strip_prefix(store::home()) {
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => dir.display().to_string(),
    };
    format!("Its {what} couldn't be deleted; you can delete the files in {shown}.")
}

#[tauri::command]
async fn remove_project(
    b: State<'_, Bridge>,
    r: State<'_, Arc<rooms::Rooms>>,
    s: State<'_, Arc<stop::Stop>>,
    shares: ItemSharesState<'_>,
    streams: StreamsState<'_>,
    id: String,
) -> R<Option<String>> {
    let r = Arc::clone(r.inner());
    let shares = Arc::clone(shares.inner());
    let live_streams = Arc::clone(streams.inner());
    let bridge = Arc::clone(b.inner());
    let stop = Arc::clone(s.inner());
    let stop_streams = Arc::clone(&stop);
    blocking(&b, move |b| {
        project_links::ProjectLinks::new(b).change(|_| {
            b.store()
                .remove_project_with_preview_cleanup(&id, &relay::base())
        })?;
        preview_cleanup::start(bridge, stop);
        if let Err(e) = epic_deploy::forget_project(b.store().dir(), &id) {
            eprintln!("yoke: couldn't forget where the removed project's epics deploy: {e}");
        }
        if let Err(e) = urgent::forget_project(b.store().dir(), &id) {
            eprintln!("yoke: couldn't forget the removed project's Urgent list: {e}");
        }
        // Its chat stops going to Sparkle, and what was kept from it goes too.
        project_forget::forget_memory(b, &id);
        // The Forget prompt promises this and the sketches, so a failure is said, not only logged.
        let mut left = library::forget_project(b.store().dir(), &id)
            .err()
            .map(|e| {
                eprintln!("yoke: couldn't delete the removed project's Library: {e}");
                undeleted("Library", &b.store().dir().join("library").join(&id))
            });
        // Only here, where the person was asked: a past sketch can be the only copy.
        if let Err(e) = sketch_history::forget_project(b.store().dir(), &id) {
            eprintln!("yoke: couldn't delete the removed project's sketch history: {e}");
            let sketches = sketch_history::kept_in(b.store().dir(), &id);
            let said = undeleted("past sketches", &sketches);
            left = Some(left.map_or(said.clone(), |l| format!("{l} {said}")));
        }
        project_forget::forget_records(b, &id);
        close_removed_project(r, shares, live_streams, stop_streams, id);
        Ok(left)
    })
    .await
}

/// Finish forgetting a project the list no longer has: its live streams end, its room closes
/// (guests are removed and the key is forgotten) and its shared links stop working. The relay
/// may be slow or away, so not while the window waits; an unfinished close is finished at the
/// next launch.
fn close_removed_project(
    r: Arc<rooms::Rooms>,
    shares: Arc<item_shares::Shares>,
    live_streams: Arc<streams::Streams>,
    stop: Arc<stop::Stop>,
    id: String,
) {
    // one-shot: finishes closing a removed project's room
    std::thread::spawn(move || {
        end_streams(&live_streams, &stop, live_streams.end_project(&id));
        if let Err(e) = r.close(&id, true, &shares) {
            eprintln!("yoke: closing the removed project's room: {e}");
        }
        // One the relay didn't confirm is retried at launch. Like the room's close, this runs
        // while everything is stopped: the person asked for it.
        let removed = item_shares::PROJECT_REMOVED;
        if let Err(e) = shares.forget_project(&id, &relay::base(), &relay::clerk_token(), removed) {
            eprintln!("yoke: revoking the removed project's shared links: {e}");
        }
    });
}

/// The ids in the project list, or None when it can't be read or was never saved.
fn listed_projects(b: &KitchenBridge) -> Option<Vec<String>> {
    let list = b.store().load_projects().ok().flatten()?;
    Some(list.into_iter().map(|p| p.id).collect())
}

/// Run `run`, then `close` each project it took off the list. When the list can't be read
/// before or after, which were taken off can't be told, so none is closed: the next launch
/// closes the rooms of projects no longer listed.
fn closing_dropped<T>(
    b: &KitchenBridge,
    run: impl FnOnce() -> T,
    mut close: impl FnMut(String),
) -> T {
    let before = listed_projects(b);
    let out = run();
    if let (Some(before), Some(after)) = (before, listed_projects(b)) {
        before
            .into_iter()
            .filter(|id| !after.contains(id))
            .for_each(&mut close);
    }
    out
}

/// Undo logged action `action`; an undone add closes what the project shared, as Remove does.
fn undo_closing(
    b: &KitchenBridge,
    action: &str,
    close: impl FnOnce(String),
) -> Result<store::ProjectAction, bridge::BridgeError> {
    let a = team::undo(b, action)?;
    if a.kind == store::ActionKind::Added {
        close(a.project.clone());
    }
    Ok(a)
}

/// Write, replace or clear the project's `.yoke/deploy.md` with what the person typed; a change
/// needs the note they were shown. Project guidance only: nothing is deployed.
#[tauri::command]
async fn deploy_note_save(
    b: State<'_, Bridge>,
    id: String,
    text: String,
    previous: Option<String>,
) -> R<()> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        deploy::save_note(b, &p, &text, previous.as_deref())
            .map_err(|e| BridgeError::Invalid(e).into())
    })
    .await
}

/// Just the project's deployment note, while the Deploy tab waits for the Concierge to write it:
/// none of `deploy_inspect`'s GitHub reads.
#[tauri::command]
async fn deploy_note_read(b: State<'_, Bridge>, id: String) -> R<Option<String>> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        Ok(deploy::note(b, &p))
    })
    .await
}

#[tauri::command]
async fn deploy_inspect(b: State<'_, Bridge>, id: String) -> R<deploy::Discovery> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        Ok(deploy::inspect(b, &p))
    })
    .await
}

/// Read or change project `id`'s merge queue: here for this Mac's own project, else over the room.
async fn queue_command(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    act: merge_queue::Act,
) -> R<merge_queue::View> {
    let theirs = g.mode_in(&id) != guest::Mode::Host;
    let g = Arc::clone(g.inner());
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        if !theirs {
            let p = b.store().get_project(&id)?;
            let by = merge_queue::Asker {
                name: b.host_author().name,
                member: None,
            };
            return from_room(deploy::merge_queue(&bridge, &p, act, &by));
        }
        use library_room::{Ask, Reply};
        let ask = match act {
            merge_queue::Act::Look => Ask::Queue {},
            merge_queue::Act::Jump(number) => Ask::QueueJump { number },
            merge_queue::Act::Undo(number) => Ask::QueueUndo { number },
        };
        from_room(match g.library(&id, &ask, &[]) {
            Ok((Reply::Queue { view }, _)) => Ok(view),
            Ok(_) => Err(library_room::OTHER_REPLY.into()),
            Err(e) => Err(merge_queue::refusal(e)),
        })
    })
    .await
}

/// The project's GitHub merge queue as last read; a look at an old read starts another.
#[tauri::command]
async fn merge_queue(b: State<'_, Bridge>, g: GuestState<'_>, id: String) -> R<merge_queue::View> {
    queue_command(b, g, id, merge_queue::Act::Look).await
}

/// Move queued pull request `pr` to the front, after a wait in which `merge_queue_undo` stops it.
#[tauri::command]
async fn merge_queue_jump(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    pr: u64,
) -> R<merge_queue::View> {
    if let Some(err) = stopped_refusal(s.is_stopped(), "merge_queue_jump") {
        return Err(err);
    }
    queue_command(b, g, id, merge_queue::Act::Jump(pr)).await
}

#[tauri::command]
async fn merge_queue_undo(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    pr: u64,
) -> R<merge_queue::View> {
    queue_command(b, g, id, merge_queue::Act::Undo(pr)).await
}

#[tauri::command]
async fn deploy_merged_count(
    b: State<'_, Bridge>,
    id: String,
    repository: String,
    since: String,
) -> R<Option<u64>> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        Ok(deploy::merged_count(b, &p, &repository, &since))
    })
    .await
}

/// What the Deploy tab shows for a preview, the project's own or a named product's: whether it has
/// a site, its live URL, the files that preview left out because they look private, its history,
/// and whether Roll back has an earlier upload to go to.
#[derive(serde::Serialize)]
struct SiteState {
    access: Option<String>,
    local: bool,
    /// The folder a deploy publishes, relative to the project (empty for the project folder, or
    /// for a Worker with no assets folder); None when there is nothing to deploy.
    site: Option<String>,
    /// With a project that deploys as its own Worker: its wrangler config's file name.
    worker: Option<String>,
    /// Why there is nothing to deploy, when Yoke can say more than that no site was found (a
    /// wrangler config it can't read).
    refused: Option<String>,
    /// With a Worker project whose static site alone is published (the relay can't host its
    /// Worker): its wrangler config's file name.
    without_worker: Option<String>,
    live: Option<String>,
    skipped: Vec<String>,
    /// The relay's billing for the preview: its price, and whether it is paused (`pack_at`).
    /// None while everything is stopped, for a project on another Mac, or when the relay can't say.
    pack: Option<site_deploy::Pack>,
    history: Vec<site_deploy::Entry>,
    can_roll_back: bool,
    /// With the project's own preview: its named products that are up.
    products: Vec<site_deploy::Listed>,
    /// With the project's own preview: its previews the relay has up that this Mac never logged
    /// (`site_deploy::unlisted`).
    unlisted: Vec<site_deploy::Hosted>,
}

fn preview_project(store: &Store, id: &str) -> R<Project> {
    Ok(store.get_project(preview_owner(id)?)?)
}

/// The id of the project preview `id` belongs to.
fn preview_owner(id: &str) -> R<&str> {
    if !site_deploy::valid_id(id) {
        return Err(UiError {
            kind: "invalid".into(),
            message: "This preview has an invalid ID.".into(),
        });
    }
    Ok(site_deploy::project_of(id))
}

#[tauri::command]
async fn site_deploy_state(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<SiteState> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let p = preview_project(b.store(), &id)?;
        let local = p.kitchen.host == "local";
        let product = site_deploy::product_of(b.store(), &id);
        let folder = local
            .then(|| site_deploy::source(&p, &id, product.as_ref()).ok())
            .flatten();
        let live = site_deploy::read_live_deploy(b.store(), &id)?;
        let write = b.preview_write(&p.id);
        let store = b.store();
        // Read once, so the Worker line below matches whether the relay was asked.
        let stopped = stop.is_stopped();
        // one-shot: both reads end, and the scope joins them before the deploy goes on.
        let (pack, unlisted) = std::thread::scope(|scope| {
            let unlisted = (local && id == p.id && !stopped).then(|| {
                scope.spawn(|| {
                    site_deploy::unlisted_while_quiet(store, &id, &write, || {
                        site_deploy::hosted_at(&relay::base(), &relay::clerk_token())
                    })
                })
            });
            let pack = (local && !stopped)
                .then(|| site_deploy::pack_at(&relay::base(), &relay::clerk_token(), &id))
                .flatten();
            (
                pack,
                unlisted.and_then(|h| h.join().ok()).unwrap_or_default(),
            )
        });
        // The same choice the deploy makes, with the relay's answer to whether it hosts Workers
        // from the read above (None, when it couldn't be read, refuses as a deploy does).
        let hosts = pack.as_ref().map(|p| p.workers.unwrap_or(false));
        let site_deploy::Shown {
            site,
            worker,
            refused,
            without_worker,
        } = folder
            .map(|f| {
                site_deploy::tab_shown(&id, &f, std::path::Path::new(&p.folder), hosts, stopped)
            })
            .unwrap_or_default();
        // Only a preview that is up has an access to show: the next deploy sets its own.
        let up = live.is_some() && pack.as_ref().is_none_or(site_deploy::Pack::is_up);
        Ok(SiteState {
            access: (up && local && !stop.is_stopped())
                .then(|| site_deploy::access_at(&relay::base(), &relay::clerk_token(), &id))
                .flatten(),
            local,
            site,
            worker,
            refused,
            without_worker,
            live: live.as_ref().and_then(|e| e.url.clone()),
            skipped: live.map(|e| e.skipped).unwrap_or_default(),
            pack,
            history: site_deploy::history(b.store(), &id),
            can_roll_back: site_deploy::can_roll_back(b.store(), &id),
            products: if local && id == p.id {
                site_deploy::named(b.store(), &id)?
            } else {
                Vec::new()
            },
            unlisted,
        })
    })
    .await
}

/// Where project `id`'s epics can deploy (`targets`: its own preview first, then its named
/// products that are up) and where each epic chosen deploys (`chosen`, epic id → target; an
/// epic not listed deploys to the first target). `unreadable`: the choices are saved but can't be
/// read, so no epic's is known (`epic_deploy::where_to`).
#[tauri::command]
async fn epic_deploy_targets(b: State<'_, Bridge>, id: String) -> R<epic_deploy::WhereTo> {
    blocking(&b, move |b| Ok(epic_deploy::where_to(b.store(), &id)?)).await
}

/// Choose where `epic` of project `id` deploys: one of its previews (`epic_deploy_targets`), or
/// with `preview` null the project's own again. Kept on this Mac; nothing is sent.
#[tauri::command]
async fn epic_deploy_target_set(
    b: State<'_, Bridge>,
    id: String,
    epic: String,
    preview: Option<String>,
) -> R<()> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        let targets = epic_deploy::targets(&p, &site_deploy::named(b.store(), &p.id)?);
        epic_deploy::choose(b.store().dir(), &p.id, &epic, preview.as_deref(), &targets).map_err(
            |message| UiError {
                kind: "invalid".into(),
                message,
            },
        )
    })
    .await
}

/// What adding `folder` as a product of local project `id` would deploy, for the Add a product form
/// to say before a name is given. The relay is asked whether it hosts Workers only for a Worker
/// project. While everything is stopped it asks nothing and is refused, as a deploy is.
#[tauri::command]
async fn site_product_plan(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    folder: String,
) -> R<site_deploy::Shown> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let p = preview_project(b.store(), &id)?;
        if let Some(err) = stopped_refusal(stop.is_stopped(), "site_product_plan") {
            return Err(err);
        }
        let invalid = |message: String| UiError {
            kind: "invalid".into(),
            message,
        };
        if p.kitchen.host != "local" {
            return Err(invalid(
                "Deploy works for projects on this Mac for now.".into(),
            ));
        }
        let hosts = || site_deploy::hosts_workers_at(&relay::base(), &relay::clerk_token(), &p.id);
        site_deploy::picked_shown(&p, &folder, &hosts).map_err(invalid)
    })
    .await
}

/// Deploy a static site of a local project to its preview URL, logged in `deploys.jsonl`: the one
/// that preview `id` publishes, or, with `product`, a new named product of project `id`. A product
/// that can't be added is refused before anything is sent or logged.
#[tauri::command]
async fn site_deploy(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    product: Option<site_deploy::Named>,
) -> R<site_deploy::Entry> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let relay = relay::base();
        let account = site_deploy::DeployAccount::default();
        let by = b.host_author().name;
        let asked = site_deploy::Who {
            product,
            ..Default::default()
        };
        deploy_preview(b, &stop, &relay, &account, &id, asked, |p, entry| {
            keep_deployed_preview(b.store(), p, entry, &by);
            screenshot(b.store(), entry, &stop, by.clone());
        })
    })
    .await
}

/// Deploy a preview and log it. The site is read, and a Worker built, before the lock every
/// preview change takes, so a build of minutes keeps no other project's Take down waiting.
/// `logged` runs once the answer is logged, with that lock still held.
fn deploy_preview(
    b: &KitchenBridge,
    stop: &stop::Stop,
    relay: &str,
    account: &site_deploy::DeployAccount,
    id: &str,
    asked: site_deploy::Who,
    logged: impl FnOnce(&Project, &site_deploy::Entry),
) -> R<site_deploy::Entry> {
    // Before any wait, so a Stop during one ends this deploy, resumed or not.
    let stop = stop.pressed();
    let refused = || {
        overtaken(&stop, "site_deploy", "Everything was stopped after you pressed Deploy, so nothing was deployed. Deploy again to publish it.")
    };
    let removed = |err: std::io::Error| {
        match err.kind() {
        std::io::ErrorKind::NotFound => UiError {
            kind: "invalid".into(),
            message: "This project was removed from Yoke before its preview was ready, so nothing was deployed.".into(),
        },
        _ => err.into(),
    }
    };
    let unread = |_: std::io::Error| {
        failed("Couldn't read this Mac's record of deploys, so nothing was deployed.".into())
    };
    let project = preview_project(b.store(), id)?.id;
    // Whose deploy this is, before any wait in which someone else can sign in.
    let settled = account.settle(relay).map_err(site_deploy::no_token);
    let by = account.by();
    // Behind any change already under way, so only a later one counts as made after this deploy.
    let pressed = {
        let _changes = preview_cleanup::changing();
        site_deploy::log_position(b.store()).map_err(unread)?
    };
    let build = b.preview_build(&project);
    let _build = build.lock().unwrap_or_else(|err| err.into_inner());
    // Another deploy's build may have taken minutes, and the project can be gone by now.
    let p = b.store().get_project(&project).map_err(removed)?;
    if let Some(err) = refused() {
        return Err(err);
    }
    let local = p.kitchen.host == "local";
    let elsewhere = "Deploy works for projects on this Mac for now.";
    let (id, product, source) = match asked.product {
        Some(picked) => {
            let fail = |message| UiError {
                kind: "invalid".into(),
                message,
            };
            if !local {
                return Err(fail(elsewhere.into()));
            }
            let (id, product, source) =
                site_deploy::new_product(b.store(), &p, &picked).map_err(fail)?;
            (id, Some(product), Ok(source))
        }
        None => {
            let product = site_deploy::product_of(b.store(), id);
            let source = if local {
                site_deploy::source(&p, id, product.as_ref())
            } else {
                Err(elsewhere.into())
            };
            (id.to_string(), product, source)
        }
    };
    let stopped = || stop.is_stopped();
    let seen = worker_keys::Seen::from_now(&id);
    let ready = match source {
        Ok(folder) => {
            // Said before a build that can take minutes, not after it.
            deploy_room(b.store(), &id)?;
            settled.and_then(|()| {
                site_deploy::prepare(relay, &account.token(), &id, &folder, &stopped, &seen)
            })
        }
        Err(reason) => Err(reason),
    };
    let _changes = preview_cleanup::changing();
    let write = b.preview_write(&p.id);
    let _write = write.lock().unwrap_or_else(|err| err.into_inner());
    // The build may have taken minutes, and the project can have been forgotten or the preview
    // taken down meanwhile. `send` asks about Stop again.
    let p = b.store().get_project(&p.id).map_err(removed)?;
    let undone = site_deploy::undone_since(b.store(), pressed, &id).map_err(unread)?;
    // Read only now, so a key removed or replaced during the build isn't sent as it was.
    let ready = ready.and_then(|ready| ready.with_keys(&seen));
    let outcome = match (ready, undone.as_deref()) {
        (Err(reason), _) => site_deploy::Outcome::Refused { reason },
        (Ok(_), Some("take_down")) => site_deploy::Outcome::Refused {
            reason: "This preview was taken down after you pressed Deploy, so nothing was deployed. Deploy again to put it back up.".into(),
        },
        (Ok(_), Some(_)) => site_deploy::Outcome::Refused {
            reason: "This preview was rolled back after you pressed Deploy, so the new version wasn't deployed. Deploy again to publish it.".into(),
        },
        (Ok(ready), None) => {
            let room = deploy_room(b.store(), &id)?;
            site_deploy::send(relay, &account.token(), &id, ready, &stopped, room.as_deref())
        }
    };
    let outcome = site_deploy::without_keys(&seen, outcome);
    let who = site_deploy::Who {
        by,
        commit: site_deploy::commit_of(std::path::Path::new(&p.folder)),
        product,
    };
    // The build and `send` say to Resume, which is wrong once that has been done.
    let to_resume = stopped_refusal(true, "site_deploy").map(|err| err.message);
    let outcome = match (outcome, refused()) {
        (site_deploy::Outcome::Refused { reason }, Some(err))
            if Some(&reason) == to_resume.as_ref() =>
        {
            site_deploy::Outcome::Refused {
                reason: err.message,
            }
        }
        (outcome, _) => outcome,
    };
    let entry = site_deploy::log_on(
        b.store(),
        &id,
        "deploy",
        &outcome,
        limit_move::now_secs(),
        &who,
        account.origin(relay),
    );
    logged(&p, &entry);
    Ok(entry)
}

#[tauri::command]
async fn page_preview_share(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    url: String,
    source: page_publish::Source,
) -> R<Event> {
    let threads = Arc::clone(t.inner());
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        Ok(page_publish::share(
            b.store(),
            &threads,
            &id,
            source,
            &url,
            &|| stop.is_stopped(),
        )?)
    })
    .await
}

fn keep_deployed_preview(store: &Store, project: &Project, entry: &site_deploy::Entry, by: &str) {
    let Some(url) = entry
        .url
        .as_deref()
        .filter(|_| entry.ok && entry.action == "deploy")
    else {
        return;
    };
    let name = entry
        .product
        .as_ref()
        .map_or(project.name.as_str(), |product| product.name.as_str());
    let preview = library::Artifact::Preview {
        url,
        title: &format!("{name} preview"),
    };
    if let Err(err) =
        library::Library::keep_artifact(store, &project.id, preview, by, chat::now_ms())
    {
        eprintln!("yoke: couldn't keep the deploy preview in the Library: {err}");
    }
}

/// Screenshot the page a deploy or rollback put live, on its own thread so the deploy's answer
/// doesn't wait for it; a screenshot that fails leaves the product without a thumbnail.
fn screenshot(store: &Store, entry: &site_deploy::Entry, stop: &Arc<stop::Stop>, by: String) {
    if !entry.ok || entry.url.is_none() || stop.is_stopped() {
        return;
    }
    let (store, entry, stop) = (
        Store::new(store.dir().to_path_buf()),
        entry.clone(),
        Arc::clone(stop),
    );
    // one-shot: one screenshot of a fresh preview, ended by the global stop
    std::thread::spawn(move || {
        let stopped = || stop.is_stopped();
        let open = |url: &str| {
            let (base, token) = (relay::base(), relay::clerk_token());
            site_deploy::open_access_at(&base, &token, &entry.project, url, true).ok()
        };
        let shoot =
            |url: &str, out: &std::path::Path| products::shoot_with_browser(url, out, &stopped);
        products::refresh_preview(&store, &entry, &by, &stopped, &open, &shoot);
    });
}

/// The products deployed from Yoke, or one project's, each with the relay's word on its state
/// and its screenshot.
#[tauri::command]
async fn products(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    project: Option<String>,
) -> R<Vec<products::Product>> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let projects = b.store().load_projects()?.unwrap_or_default();
        // The Deploy tab's own reads of each preview; none while everything is stopped.
        let state = |id: &str| {
            (!stop.is_stopped())
                .then(|| site_deploy::pack_at(&relay::base(), &relay::clerk_token(), id))
                .flatten()
                .map(|p| p.state)
        };
        let access = |id: &str| {
            (!stop.is_stopped())
                .then(|| site_deploy::access_at(&relay::base(), &relay::clerk_token(), id))
                .flatten()
        };
        Ok(products::list(
            b.store(),
            &projects,
            project.as_deref(),
            &state,
            &access,
        ))
    })
    .await
}

/// A live product's screenshot for the Shipped page, as a `data:` URL.
#[tauri::command]
async fn product_thumbnail(b: State<'_, Bridge>, id: String) -> R<Option<String>> {
    blocking(&b, move |b| Ok(products::thumbnail_data(b.store(), &id))).await
}

/// The signed-in person's id, and their name (or email) for the deploy history; `None` when it
/// can't be read.
pub(crate) fn signed_in() -> Option<(String, String)> {
    let p = auth::person().ok().flatten()?;
    let name = if p.name.trim().is_empty() {
        p.email
    } else {
        p.name
    };
    (!name.is_empty()).then_some((p.user_id, name))
}

fn deployer() -> Option<String> {
    signed_in().map(|(_, name)| name)
}

/// Re-point a preview to the upload before the live one. Rolling back again undoes it.
#[tauri::command]
async fn site_roll_back(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<site_deploy::Entry> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let account = site_deploy::DeployAccount::default();
        roll_back_preview(b, &stop, &relay::base(), &account, &id, |entry| {
            screenshot(b.store(), entry, &stop, b.host_author().name)
        })
    })
    .await
}

/// Roll a preview back and log it. `logged` runs once the answer is logged, with the locks every
/// change to a preview takes still held.
fn roll_back_preview(
    b: &KitchenBridge,
    stop: &stop::Stop,
    relay: &str,
    account: &site_deploy::DeployAccount,
    id: &str,
    logged: impl FnOnce(&site_deploy::Entry),
) -> R<site_deploy::Entry> {
    // Before any wait, so a Stop during one ends this roll back, resumed or not.
    let stop = stop.pressed();
    let refused = || {
        overtaken(&stop, "site_roll_back", "Everything was stopped after you pressed Roll back, so nothing was rolled back. Roll back again if you still want to.")
    };
    let owner = preview_owner(id)?;
    let present = || match b.store().get_project(owner) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Err(UiError {
            kind: "invalid".into(),
            message: "This project was removed from Yoke, so nothing was rolled back.".into(),
        }),
        Err(_) => Err(failed(
            "Couldn't read this Mac's projects, so nothing was rolled back. Try again.".into(),
        )),
    };
    present()?;
    if let Some(err) = refused() {
        return Err(err);
    }
    // Whose roll back this is, before any wait in which someone else can sign in.
    let settled = account.settle(relay);
    let by = account.by();
    let _changes = preview_cleanup::changing();
    let write = b.preview_write(owner);
    let _write = write.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(err) = refused() {
        return Err(err);
    }
    present()?;
    let refusal = || refused().or_else(|| present().err()).map(|err| err.message);
    let outcome = match settled {
        Ok(()) => site_deploy::roll_back_at(relay, &account.token(), id, &refusal),
        Err(e) => site_deploy::not_settled(e),
    };
    let who = site_deploy::Who {
        by,
        ..Default::default()
    };
    let entry = site_deploy::log_on(
        b.store(),
        id,
        "roll_back",
        &outcome,
        limit_move::now_secs(),
        &who,
        account.origin(relay),
    );
    logged(&entry);
    Ok(entry)
}

/// What Add CI would write into the project's repo (the whole file, shown before anything is
/// sent), or why it can't, plus the starter-CI pull request Yoke opened and hasn't closed.
#[derive(serde::Serialize)]
struct CiState {
    plan: Option<starter_ci::Plan>,
    reason: Option<String>,
    pending: Option<starter_ci::Entry>,
}

#[tauri::command]
async fn starter_ci_state(b: State<'_, Bridge>, id: String) -> R<CiState> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        let gh = starter_ci::gh_on(b, &p);
        let mut pending = starter_ci::pending(b.store(), &id);
        // A pull request merged or closed on GitHub isn't Yoke's to show as open any more.
        if let Some(starter_ci::Entry {
            repo: Some(repo),
            pr: Some(pr),
            ..
        }) = &pending
        {
            if let Some(done) = starter_ci::settled(&gh, repo, *pr) {
                let action = match done {
                    starter_ci::Outcome::Merged { .. } => "merged",
                    _ => "closed",
                };
                starter_ci::log(b.store(), &id, action, &done, limit_move::now_secs());
                pending = None;
            }
        }
        let planned =
            starter_ci::read_project(b, &p).and_then(|f| starter_ci::plan_on_github(&gh, &f));
        let (plan, reason) = match planned {
            Ok(plan) => (Some(plan), None),
            Err(reason) => (None, Some(reason)),
        };
        Ok(CiState {
            plan,
            reason,
            pending,
        })
    })
    .await
}

/// Open the starter-CI pull request, only with the file whose digest the person was shown.
#[tauri::command]
async fn starter_ci_open(b: State<'_, Bridge>, id: String, digest: String) -> R<starter_ci::Entry> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        let outcome = match starter_ci::read_project(b, &p).and_then(|f| f.plan()) {
            Ok(plan) => starter_ci::open(&starter_ci::gh_on(b, &p), &plan, &digest),
            Err(reason) => starter_ci::Outcome::Refused { reason },
        };
        Ok(starter_ci::log(
            b.store(),
            &id,
            "open",
            &outcome,
            limit_move::now_secs(),
        ))
    })
    .await
}

/// Close the starter-CI pull request Yoke opened, and delete its branch: the undo for Add CI.
#[tauri::command]
async fn starter_ci_close(b: State<'_, Bridge>, id: String) -> R<starter_ci::Entry> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        let outcome = match starter_ci::pending(b.store(), &id) {
            Some(starter_ci::Entry {
                repo: Some(repo),
                pr: Some(pr),
                ..
            }) => starter_ci::close(&starter_ci::gh_on(b, &p), &repo, pr),
            _ => starter_ci::Outcome::Refused {
                reason: "Yoke has no open starter-CI pull request for this project.".into(),
            },
        };
        Ok(starter_ci::log(
            b.store(),
            &id,
            "close",
            &outcome,
            limit_move::now_secs(),
        ))
    })
    .await
}

/// The sharing room of the project preview `id` belongs to, whose members may open it.
fn deploy_room(store: &Store, id: &str) -> R<Option<String>> {
    let project = site_deploy::project_of(id);
    let saved = room::HostRoom::load(store.dir(), project).map_err(|_| UiError {
        kind: "failed".into(),
        message: "Couldn't read this project's sharing details.".into(),
    })?;
    match saved {
        Some(h) if h.room.relay != relay::base() => Err(UiError {
            kind: "failed".into(),
            message: "This project's sharing uses another server.".into(),
        }),
        Some(h) if !h.is_closed() => Ok(Some(h.room.room)),
        _ => Ok(None),
    }
}

fn failed(message: String) -> UiError {
    UiError {
        kind: "failed".into(),
        message,
    }
}

/// Refuses to change who can open a preview from a Mac that doesn't hold its project, whose
/// `deploy-access.jsonl` has every change.
fn on_its_mac(store: &Store, id: &str) -> R<()> {
    if preview_project(store, id)?.kitchen.host != "local" {
        return Err(failed("Change access from the project's Mac.".into()));
    }
    Ok(())
}

#[tauri::command]
async fn site_access_set(b: State<'_, Bridge>, id: String, access: String) -> R<()> {
    blocking(&b, move |b| {
        on_its_mac(b.store(), &id)?;
        let token = relay::clerk_token();
        let before = site_deploy::set_access_at(
            &relay::base(),
            &token,
            &id,
            &access,
            deploy_room(b.store(), &id)?.as_deref(),
        )
        .map_err(failed)?;
        site_deploy::log_access(b.store(), &id, &before, &access, deployer()).map_err(failed)
    })
    .await
}

/// The names of the keys saved for preview `id`'s Worker. No command answers with a value.
#[tauri::command]
async fn worker_keys(b: State<'_, Bridge>, id: String) -> R<Vec<String>> {
    blocking(&b, move |b| {
        on_its_mac(b.store(), &id)?;
        worker_keys::names(&id).map_err(failed)
    })
    .await
}

/// Save a key for preview `id`'s Worker in the Keychain. Nothing is sent until the next deploy.
#[tauri::command]
async fn worker_key_set(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    value: String,
) -> R<Vec<String>> {
    blocking(&b, move |b| {
        on_its_mac(b.store(), &id)?;
        worker_keys::set(b.store(), &id, &name, &value, deployer()).map_err(failed)
    })
    .await
}

/// Delete one of preview `id`'s keys from the Keychain: the undo for `worker_key_set`.
#[tauri::command]
async fn worker_key_remove(b: State<'_, Bridge>, id: String, name: String) -> R<Vec<String>> {
    blocking(&b, move |b| {
        on_its_mac(b.store(), &id)?;
        worker_keys::remove(b.store(), &id, &name, deployer()).map_err(failed)
    })
    .await
}

/// The links that let people outside the project open its private product, with who each is for.
#[tauri::command]
async fn product_links(b: State<'_, Bridge>, id: String) -> R<Vec<product_links::Link>> {
    blocking(&b, move |b| {
        preview_project(b.store(), &id)?;
        product_links::list(b.store(), &relay::base(), &relay::clerk_token(), &id).ok_or_else(
            || UiError {
                kind: "failed".into(),
                message: "Couldn't read this product's links.".into(),
            },
        )
    })
    .await
}

/// Make a link that lets one person outside the project open its private product, or several when
/// `shared`. `name` is who it's for; the answer is the link, for the window to copy.
#[tauri::command]
async fn product_link_make(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    shared: bool,
) -> R<String> {
    blocking(&b, move |b| {
        let (base, token) = (relay::base(), relay::clerk_token());
        on_its_mac(b.store(), &id)?;
        product_links::make(b.store(), &base, &token, &id, &name, shared, deployer())
            .map_err(failed)
    })
    .await
}

/// Let nobody new in by a link for several people; those in by it stay.
#[tauri::command]
async fn product_link_close(b: State<'_, Bridge>, id: String, link: String) -> R<()> {
    blocking(&b, move |b| {
        let (base, token) = (relay::base(), relay::clerk_token());
        on_its_mac(b.store(), &id)?;
        product_links::change(b.store(), &base, &token, &id, &link, None, deployer())
            .map_err(failed)
    })
    .await
}

/// Take one person off a link for several people. `person` is the link's own id for them.
#[tauri::command]
async fn product_link_person_remove(
    b: State<'_, Bridge>,
    id: String,
    link: String,
    person: String,
) -> R<()> {
    blocking(&b, move |b| {
        let (base, token) = (relay::base(), relay::clerk_token());
        on_its_mac(b.store(), &id)?;
        let person = Some(person.as_str());
        product_links::change(b.store(), &base, &token, &id, &link, person, deployer())
            .map_err(failed)
    })
    .await
}

/// Invite `email` to open a private product, `name`: a message with a link of its own opens in this
/// Mac's mail app, for the person to send.
#[tauri::command]
async fn product_link_email(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    name: String,
    email: String,
) -> R<()> {
    let stop = Arc::clone(&s);
    blocking(&b, move |b| {
        let (base, token) = (relay::base(), relay::clerk_token());
        on_its_mac(b.store(), &id)?;
        let open = |to: &str, subject: &str, body: &str| {
            // Stopped while the link was being made: the mail app doesn't open either.
            if stop.is_stopped() {
                return Err("Everything is stopped.".into());
            }
            links::open_mail(to, subject, body)
                .map_err(|_| "Couldn't open your mail app. Use Secret link instead.".into())
        };
        product_links::email(
            b.store(),
            &base,
            &token,
            &id,
            &name,
            &email,
            deployer(),
            open,
        )
        .map_err(failed)
    })
    .await
}

/// Take back a link, with the access it gave: the undo for `product_link_make` and
/// `product_link_email`.
#[tauri::command]
async fn product_link_remove(b: State<'_, Bridge>, id: String, link: String) -> R<()> {
    blocking(&b, move |b| {
        let (base, token) = (relay::base(), relay::clerk_token());
        on_its_mac(b.store(), &id)?;
        product_links::remove(b.store(), &base, &token, &id, &link, deployer()).map_err(failed)
    })
    .await
}

#[tauri::command]
async fn site_preview_open(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        preview_project(b.store(), &id)?;
        let fail = || UiError {
            kind: "failed".into(),
            message: "Couldn't open the preview. Log in and try again.".into(),
        };
        let preview = site_deploy::live(b.store(), &id).ok_or_else(fail)?;
        let (base, token) = (relay::base(), relay::clerk_token());
        let url =
            site_deploy::open_access_at(&base, &token, &id, &preview, false).map_err(|_| fail())?;
        links::open(&url).map_err(|_| fail())
    })
    .await
}

/// Take a preview down: the undo for a deploy.
#[tauri::command]
async fn site_take_down(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    unlisted: Option<bool>,
) -> R<site_deploy::Entry> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let _changes = preview_cleanup::changing();
        let project = preview_project(b.store(), &id)?;
        let write = b.preview_write(&project.id);
        let _write = write.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(err) = stopped_refusal(stop.is_stopped(), "site_take_down") {
            return Err(err);
        }
        // Pressed on a preview listed as missing from this Mac: a deploy since then may have
        // logged it, and this would take down what was just deployed.
        if let Some(message) =
            site_deploy::refuse_unlisted_take_down(b.store(), &id, unlisted == Some(true))
        {
            return Err(UiError {
                kind: "invalid".into(),
                message,
            });
        }
        let outcome = site_deploy::take_down_at(&relay::base(), &relay::clerk_token(), &id);
        let entry = site_deploy::log(
            b.store(),
            &id,
            "take_down",
            &outcome,
            limit_move::now_secs(),
        );
        if outcome == site_deploy::Outcome::TakenDown {
            products::forget(b.store(), &id);
        }
        Ok(entry)
    })
    .await
}

/// The signed-in account's previews that are up but whose project is no longer in Yoke; None when
/// the relay can't say.
#[tauri::command]
async fn orphan_previews(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<Option<Vec<site_deploy::Hosted>>> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        if let Some(err) = stopped_refusal(stop.is_stopped(), "orphan_previews") {
            return Err(err);
        }
        let projects = b.store().load_projects()?.unwrap_or_default();
        let ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
        Ok(
            site_deploy::hosted_at(&relay::base(), &relay::clerk_token())
                .map(|hosted| site_deploy::orphaned(b.store(), &ids, hosted)),
        )
    })
    .await
}

/// Every Mac's agents, room, queue and claimed tasks, read once when the person asks
/// (`fleet::read`). Read-only, over the connections the app already has to each Mac.
#[tauri::command]
async fn fleet_read(b: State<'_, Bridge>, s: State<'_, Arc<stop::Stop>>) -> R<Vec<fleet::Mac>> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        if let Some(err) = stopped_refusal(stop.is_stopped(), "fleet_read") {
            return Err(err);
        }
        fleet::read(&fleet::Live(b)).map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
    })
    .await
}

/// Take down preview `id` of a project no longer in Yoke, logged in `deploys.jsonl`. A project
/// still in Yoke takes its previews down from its Deploy tab.
#[tauri::command]
async fn orphan_take_down(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<site_deploy::Entry> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let _changes = preview_cleanup::changing();
        let invalid = |message: &str| UiError {
            kind: "invalid".into(),
            message: message.into(),
        };
        if !site_deploy::valid_id(&id) {
            return Err(invalid("This preview has an invalid ID."));
        }
        let project = site_deploy::project_of(&id);
        let write = b.preview_write(project);
        let _write = write.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(err) = stopped_refusal(stop.is_stopped(), "orphan_take_down") {
            return Err(err);
        }
        let projects = b.store().load_projects()?.unwrap_or_default();
        let ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
        let logged = site_deploy::deployed_here(b.store());
        if let Some(message) = site_deploy::refuse_orphan_take_down(&ids, &id, &logged) {
            return Err(invalid(&message));
        }
        let outcome = site_deploy::take_down_at(&relay::base(), &relay::clerk_token(), &id);
        let entry = site_deploy::log(
            b.store(),
            &id,
            "take_down",
            &outcome,
            limit_move::now_secs(),
        );
        if outcome == site_deploy::Outcome::TakenDown {
            products::forget(b.store(), &id);
        }
        Ok(entry)
    })
    .await
}

#[tauri::command]
async fn list_kitchens(b: State<'_, Bridge>, host: String) -> R<Vec<KitchenInfo>> {
    blocking(&b, move |b| Ok(b.list_kitchens(&host)?)).await
}

#[tauri::command]
async fn kitchen_status(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<serde_json::Value> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(
            g.with(&id, |r| r.agents())
                .and_then(|a| a.ok_or_else(|| "The owner hasn't shared its agents yet.".into())),
        )
        .map(shared_status);
    }
    let stop = Arc::clone(s.inner());
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let mut st = kitchen_revive::status(&bridge, &stop, &project).map_err(revive_error)?;
        // As saved once `status` has looked it up, so a kitchen not yet named is named here.
        if stop.is_stopped()
            && stop.suspended(
                &b.store()
                    .get_project(&id)
                    .map_or_else(|_| project.kitchen.clone(), |p| p.kitchen),
            )
        {
            stop::mark_stopped(&mut st);
        }
        owners::stamp(b.store(), &id, &mut st, || owners::current(b))?;
        // Which account each cook runs on only feeds Add agent's choice: never fail the status.
        if let Err(e) = hired_on::stamp(b.store(), &project, &mut st) {
            eprintln!("yoke: couldn't read which account each agent runs on: {e}");
        }
        let limits = remote_limits::read(&project, &st);
        let mut st = owners::for_window(b.store(), &id, st, auth::last_known_person().as_ref())?;
        remote_limits::stamp(&limits, &mut st);
        let dir = b.store().dir();
        agent_autonomy::stamp(dir, &risk::for_settings(dir).0, &id, &mut st);
        Ok(st)
    })
    .await
}

/// Whether Start agents can be offered for a project whose agents are down.
#[tauri::command]
async fn agents_can_start(b: State<'_, Bridge>, id: String) -> R<bool> {
    blocking(&b, move |b| Ok(agents_start::offered(b, &id)?)).await
}

/// Start a project's agents again with their conversations, or say why not and change nothing.
#[tauri::command]
async fn start_agents(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<agents_start::Started> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| Ok(agents_start::press(b, &stop, &id))).await
}

/// Hand a project's running agents the work that waits for a release; false when it still waits.
#[tauri::command]
async fn hand_out_work(b: State<'_, Bridge>, s: State<'_, Arc<stop::Stop>>, id: String) -> R<bool> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| Ok(agents_start::hand_out(b, &stop, &id)?)).await
}

/// What a repair session waits for the person to press.
#[tauri::command]
async fn repair_asks(r: State<'_, Arc<repair_tools::Repairs>>) -> R<Vec<repair_tools::Shown>> {
    Ok(r.shown())
}

/// The person's answer to one of them; false when it no longer waits.
#[tauri::command]
async fn repair_answer(r: State<'_, Arc<repair_tools::Repairs>>, id: String, yes: bool) -> R<bool> {
    Ok(r.answer(&id, yes))
}

/// What the window shows for a kitchen that is down: kitchen's own error, or that Yoke is
/// starting its agents again (`restarting`), or that it couldn't (`restart_failed`), or that they
/// aren't running, saved (`not_running`) or closed with none saved (`kitchen_closed`), or that they
/// are from a newer Kitchen than that Mac's (`agents_newer`) or an older one (`agents_older`), each
/// with kitchen's words as the message, which the window keeps out of its own.
fn revive_error(down: kitchen_revive::Down) -> UiError {
    match down {
        kitchen_revive::Down::Error(e) if kitchen_revive::not_open(&e).is_some() => UiError {
            kind: "kitchen_closed".into(),
            message: e.to_string(),
        },
        kitchen_revive::Down::Error(e) => e.into(),
        kitchen_revive::Down::Starting => UiError {
            kind: "restarting".into(),
            message: "This project's agents are starting again.".into(),
        },
        kitchen_revive::Down::Failed(problem) => UiError {
            kind: "restart_failed".into(),
            message: problem,
        },
        kitchen_revive::Down::NotRunning(problem) => UiError {
            kind: "not_running".into(),
            message: problem,
        },
        kitchen_revive::Down::Version { newer, said } => UiError {
            kind: if newer {
                "agents_newer"
            } else {
                "agents_older"
            }
            .into(),
            message: said,
        },
    }
}

#[tauri::command]
async fn has_beads(b: State<'_, Bridge>, g: GuestState<'_>, id: String) -> R<bool> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.has_beads()));
    }
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(b.store().storage(&id)?.tasks != storage::Tasks::Beads || b.has_beads(&project)?)
    })
    .await
}

/// Host setup's steps and whether each is done.
#[tauri::command]
async fn setup_status(b: State<'_, Bridge>) -> R<Vec<setup::Step>> {
    blocking(&b, move |b| Ok(setup::status(b))).await
}

/// Install one host setup step (or start Claude's sign-in).
#[tauri::command]
async fn setup_install(b: State<'_, Bridge>, step: String) -> R<()> {
    blocking(&b, move |b| Ok(setup::install(b, &step)?)).await
}

/// The folders inside `path` on a worker Mac, for picking its project folder.
#[tauri::command]
async fn worker_folders(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
    path: String,
) -> R<worker::Folders> {
    let bridge = Arc::clone(b.inner());
    let stop = Arc::clone(s.inner());
    // one-shot: one bounded SSH listing; the bridge's child observes Stop.
    tauri::async_runtime::spawn_blocking(move || {
        worker::folders(&bridge, stop, &host, &path).map_err(UiError::from)
    })
    .await
    .map_err(|_| UiError {
        kind: "failed".into(),
        message: "Yoke couldn't list that Mac's folders.".into(),
    })?
}

/// Runs one first-contact step for a worker Mac off the window's thread.
async fn contact<F>(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    step: F,
) -> R<first_contact::Contact>
where
    F: FnOnce(&first_contact::live::Live) -> bridge::Result<first_contact::Contact>
        + Send
        + 'static,
{
    let link = first_contact::live::Live {
        bridge: Arc::clone(b.inner()),
        stop: Arc::clone(s.inner()),
    };
    // one-shot: one bounded first-contact step; its ssh child observes Stop.
    tauri::async_runtime::spawn_blocking(move || step(&link).map_err(UiError::from))
        .await
        .map_err(|_| UiError {
            kind: "failed".into(),
            message: "Yoke couldn't finish that step.".into(),
        })?
}

/// Whether Yoke can reach a worker Mac yet, and the key it offers when it waits to be trusted.
#[tauri::command]
async fn worker_contact(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
) -> R<first_contact::Contact> {
    contact(b, s, move |l| first_contact::look(l, &host)).await
}

/// Save a worker Mac's host key, at the person's press, if it is still the one they were shown.
#[tauri::command]
async fn worker_trust(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
    fingerprint: String,
) -> R<first_contact::Contact> {
    contact(b, s, move |l| first_contact::trust(l, &host, &fingerprint)).await
}

/// Let this Mac's SSH key log in to a worker Mac, with that account's password typed once.
#[tauri::command]
async fn worker_authorize(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
    password: String,
) -> R<first_contact::Contact> {
    // Wiped from memory when the step ends, whichever way it ends.
    let password = zeroize::Zeroizing::new(password);
    contact(b, s, move |l| first_contact::authorize(l, &host, &password)).await
}

/// Take back the last first-contact step Yoke did for a worker Mac.
#[tauri::command]
async fn worker_contact_undo(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
    what: String,
) -> R<first_contact::Contact> {
    contact(b, s, move |l| first_contact::undo(l, &host, &what)).await
}

/// `~/Projects` on a worker Mac, made first when it is missing, for setup with no folder chosen.
#[tauri::command]
async fn worker_default_folder(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
) -> R<worker::DefaultFolder> {
    let bridge = Arc::clone(b.inner());
    let stop = Arc::clone(s.inner());
    // one-shot: one bounded SSH command; the bridge's child observes Stop.
    tauri::async_runtime::spawn_blocking(move || {
        worker::default_folder(&bridge, stop, &host).map_err(UiError::from)
    })
    .await
    .map_err(|_| UiError {
        kind: "failed".into(),
        message: "Yoke couldn't make a Projects folder on that Mac.".into(),
    })?
}

/// The person's other Macs on this network that accept SSH, and on their tailnet, for the worker picker.
#[tauri::command]
async fn nearby_macs(b: State<'_, Bridge>) -> R<Vec<nearby::NearbyMac>> {
    blocking(&b, |_| Ok(nearby::find())).await
}

/// Inspect, prepare and connect a worker only at the host's explicit request.
#[tauri::command]
async fn worker_setup(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    r: State<'_, Arc<rooms::Rooms>>,
    shares: ItemSharesState<'_>,
    streams: StreamsState<'_>,
    target: worker::Target,
    action: worker::Action,
) -> R<worker::Check> {
    let bridge = Arc::clone(b.inner());
    let stop = Arc::clone(s.inner());
    let r = Arc::clone(r.inner());
    let (shares, streams) = (Arc::clone(shares.inner()), Arc::clone(streams.inner()));
    // one-shot: a bounded worker action; its SSH child observes cancellation and Stop.
    tauri::async_runtime::spawn_blocking(move || {
        let s = Arc::clone(&stop);
        worker::act_closing(bridge, stop, target, action, |id| {
            let (r, shares, streams) = (Arc::clone(&r), Arc::clone(&shares), Arc::clone(&streams));
            close_removed_project(r, shares, streams, Arc::clone(&s), id)
        })
        .map_err(UiError::from)
    })
    .await
    .map_err(|_| UiError {
        kind: "failed".into(),
        message: "Worker setup didn't finish.".into(),
    })?
}

/// Each other Mac's pairing with Yoke's node, and whether this build can pair one.
#[derive(serde::Serialize)]
struct MachineRows {
    available: bool,
    machines: Vec<machines::Machine>,
}

#[tauri::command]
async fn machine_state(b: State<'_, Bridge>) -> R<MachineRows> {
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        let dir = b.store().dir();
        let ends = machines::app_ends(bridge);
        if let Ok(ends) = &ends {
            machines::settle_interrupted(ends, dir);
        }
        Ok(MachineRows {
            available: ends.is_ok(),
            machines: machines::Machines::new(dir).all().into_values().collect(),
        })
    })
    .await
}

/// Start pairing `host` with Yoke's node; `machine_state` follows it.
#[tauri::command]
async fn machine_pair(b: State<'_, Bridge>, s: State<'_, Arc<stop::Stop>>, host: String) -> R<()> {
    machine_in_background(&b, &s, host, "machine-pair", |ends, dir, host, stopped| {
        machines::pair(ends, dir, host, stopped);
    })
}

/// Install this app's `yoked` on a paired `host` again; `machine_state` follows it.
#[tauri::command]
async fn machine_update(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
) -> R<()> {
    machine_in_background(
        &b,
        &s,
        host,
        "machine-update",
        |ends, dir, host, stopped| {
            machines::update(ends, dir, host, stopped);
        },
    )
}

fn machine_in_background(
    b: &State<'_, Bridge>,
    s: &State<'_, Arc<stop::Stop>>,
    host: String,
    name: &str,
    work: fn(&machines::Ends, &std::path::Path, &str, &dyn Fn() -> bool),
) -> R<()> {
    let bridge = Arc::clone(b.inner());
    let known = bridge
        .store()
        .load_projects()?
        .unwrap_or_default()
        .iter()
        .any(|p| p.kitchen.host == host && host != store::LOCAL);
    if !known {
        return Err(failed(format!("No project of yours runs on {host}.")));
    }
    let ends = machines::app_ends(Arc::clone(&bridge)).map_err(failed)?;
    let busy = machines::Busy::take(&host)
        .ok_or_else(|| failed(format!("{host} is already being paired or updated.")))?;
    let s = Arc::clone(s.inner());
    let dir = bridge.store().dir().to_path_buf();
    stop::spawn(name, move || {
        let _busy = busy;
        work(&ends, &dir, &host, &|| s.is_stopped());
    });
    Ok(())
}

/// Unpair `host`: forget its node's key here, then remove its node over SSH.
#[tauri::command]
async fn machine_unpair(b: State<'_, Bridge>, host: String) -> R<machines::Machine> {
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        let ends = machines::app_ends(bridge).map_err(failed)?;
        let _busy = machines::Busy::take(&host)
            .ok_or_else(|| failed(format!("{host} is being paired or updated.")))?;
        machines::unpair(&ends, b.store().dir(), &host).map_err(failed)
    })
    .await
}

/// One card per kitchen, for the Kitchens view.
#[tauri::command]
async fn kitchens_overview(b: State<'_, Bridge>) -> R<Vec<kitchens::KitchenCard>> {
    blocking(&b, move |b| Ok(kitchens::overview(b)?)).await
}

/// Whether project `id` shares its kitchen, so "give this project its own team" is offered.
#[tauri::command]
async fn team_offer(b: State<'_, Bridge>, id: String) -> R<bool> {
    blocking(&b, move |b| Ok(team::offer(b, &id)?)).await
}

/// Move project `id` to its own kitchen; the logged action, for Undo.
#[tauri::command]
async fn give_own_team(b: State<'_, Bridge>, id: String) -> R<store::ProjectAction> {
    blocking(&b, move |b| Ok(team::give_own_team(b, &id)?)).await
}

/// Whether project `id`'s folder has AGENTS.md and no CLAUDE.md, so Claude agents miss it.
#[tauri::command]
async fn claude_pointer_offer(b: State<'_, Bridge>, id: String) -> R<bool> {
    blocking(&b, move |b| Ok(claude_pointer::offer(b, &id)?)).await
}

/// Write a one-line CLAUDE.md pointing at project `id`'s AGENTS.md; the logged action, for Undo.
#[tauri::command]
async fn point_claude_md(b: State<'_, Bridge>, id: String) -> R<store::ProjectAction> {
    blocking(&b, move |b| Ok(claude_pointer::point(b, &id)?)).await
}

/// The latest action on project `id` that can still be undone.
#[tauri::command]
async fn last_project_action(b: State<'_, Bridge>, id: String) -> R<Option<store::ProjectAction>> {
    blocking(&b, move |b| Ok(team::last_undoable(b, &id)?)).await
}

/// The undone separation that left project `id` sharing its previous swarm by choice.
#[tauri::command]
async fn team_shared_choice(b: State<'_, Bridge>, id: String) -> R<Option<store::ProjectAction>> {
    blocking(&b, move |b| Ok(team::shared_choice(b, &id)?)).await
}

#[tauri::command]
async fn undo_project_action(
    b: State<'_, Bridge>,
    r: State<'_, Arc<rooms::Rooms>>,
    s: State<'_, Arc<stop::Stop>>,
    shares: ItemSharesState<'_>,
    streams: StreamsState<'_>,
    action: String,
) -> R<store::ProjectAction> {
    let (r, stop) = (Arc::clone(r.inner()), Arc::clone(s.inner()));
    let (shares, streams) = (Arc::clone(shares.inner()), Arc::clone(streams.inner()));
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        Ok(undo_closing(b, &action, |id| {
            preview_cleanup::start(bridge, Arc::clone(&stop));
            close_removed_project(r, shares, streams, stop, id)
        })?)
    })
    .await
}

/// Close an action's Undo for good; the action stays in the log.
#[tauri::command]
async fn dismiss_project_action(b: State<'_, Bridge>, action: String) -> R<()> {
    blocking(&b, move |b| Ok(team::dismiss(b, &action)?)).await
}

/// Start the sous in `folder` and add it as a project.
#[tauri::command]
async fn setup_open(
    b: State<'_, Bridge>,
    folder: String,
    storage: Option<storage::Setup>,
) -> R<Project> {
    blocking(&b, move |b| {
        Ok(setup::open_with_storage(
            b,
            store::LOCAL,
            &folder,
            "",
            storage.unwrap_or_default(),
        )?)
    })
    .await
}

#[tauri::command]
async fn bd_init(b: State<'_, Bridge>, id: String) -> R<String> {
    blocking(&b, move |b| {
        Ok(codex_hooks::bd_init(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// `chat_history`'s answer: the events alone, or with `cursor` asked for, with the cursor the
/// next read goes on from (a joined room's thread has none, and comes as the events alone).
#[derive(Serialize)]
#[serde(untagged)]
enum History {
    Events(Vec<Event>),
    From(Polled),
}

/// The project's thread as recorded, without polling; with `cursor` and `since`, only what was
/// recorded after cursor `since`.
#[tauri::command]
async fn chat_history(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    cursor: Option<bool>,
    since: Option<u64>,
) -> R<History> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.window_thread(&id)).map(History::Events);
    }
    let t = Arc::clone(t.inner());
    if cursor == Some(true) {
        return blocking(&b, move |_| Ok(t.history_from(&id, since)?))
            .await
            .map(History::From);
    }
    blocking(&b, move |_| Ok(t.history(&id)?))
        .await
        .map(History::Events)
}

/// The data URL behind an image reference in the window's copy of project `id`'s thread
/// (`chat_history` sends images that way so the thread loads without their bytes).
#[tauri::command]
async fn chat_image(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    reference: String,
) -> R<String> {
    let not_here = || UiError {
        kind: "invalid".into(),
        message: "That image isn't in this project.".into(),
    };
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.window_image(&id, &reference))?.ok_or_else(not_here);
    }
    if !own_image(&g, &id, &reference) {
        return Err(not_here());
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |_| Ok(t.image(&reference)?)).await
}

/// Whether `reference` names an image in project `id`'s own thread on this Mac. A message in a
/// joined project can name any thread here, so the room's text never reads this Mac's files: its
/// own images come from the room (`Guest::window_image`).
fn own_image(g: &guest::Guest, id: &str, reference: &str) -> bool {
    let thread = reference
        .strip_prefix(chat::IMAGE_REF)
        .and_then(|r| r.split('.').next());
    thread == Some(id) && g.hosts(id)
}

/// Send `text` in project `id`'s thread to project `to`'s chief of staff, or
/// to `cook` in its kitchen, with `context` (what was selected in the window)
/// ahead of it if given. A guest's message goes to the room's project: to `cook`
/// there, which the host checks, or else to its Concierge.
/// `steer`: type `text` into `cook`'s live session now instead of queueing it (host only).
/// `sketches`: the ids of the sketches the host attached, for the project's Library.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn chat_send(
    b: State<'_, Bridge>,
    instant: State<'_, Arc<chat::InstantReplies>>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    to: String,
    text: String,
    context: Option<String>,
    cook: Option<String>,
    steer: Option<bool>,
    group_id: Option<String>,
    sketches: Option<Vec<String>>,
    unwatched: Option<bool>,
    channel: Option<String>,
    message: Option<String>,
) -> R<Option<Event>> {
    let instant = Arc::clone(instant.inner());
    let steer = steer.unwrap_or(false);
    let invalid = |why: &str| UiError {
        kind: "invalid".into(),
        message: why.into(),
    };
    let mode = send_mode(&g, &id, &to).map_err(invalid)?;
    if let Some(why) = steer_refusal(mode, steer, cook.as_deref(), context.as_deref()) {
        return Err(invalid(why));
    }
    let unwatched = unwatched.unwrap_or(false);
    if message.as_deref().is_some_and(|m| !is_message_id(m)) {
        return Err(invalid("That message id isn't one Yoke makes."));
    }
    if unwatched_refusal(mode, unwatched, steer, cook.as_deref()) {
        return Err(invalid(
            "Yoke's setup message can go only from the owner, to the Concierge.",
        ));
    }
    // A guest's message waits in the outbox; the thread shows it once the host has it.
    if mode != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| match (steer, cook.as_deref()) {
            (true, Some(cook)) => {
                from_room(g.steer(&id, cook, &text, channel.as_deref())).map(Some)
            }
            // steer_refusal already turned this away; never quietly a queued message instead.
            (true, None) => from_room(Err(STEER_ONE_AGENT.into())),
            (false, cook) => {
                let cook = cook.filter(|c| *c != "sous");
                from_room(g.send(&id, &text, context.as_deref(), cook, channel.as_deref()))
                    .map(|()| None)
            }
        })
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        let to = b.store().get_project(&to)?;
        // A message sent in a channel that is gone is refused before anything goes out.
        let channel = channel.filter(|c| c != channels::GENERAL);
        if let Some(c) = channel.as_deref() {
            if !channels::has(b.store().dir(), &id, c)? {
                return Err(BridgeError::Invalid(
                    "That channel is gone. Choose another one.".into(),
                )
                .into());
            }
            // A channel that holds only some agents takes a message only to one of them: an
            // agent of this project, not one of another project's of the same name.
            let named = cook.as_deref().filter(|_| to.id == id);
            if let Some(why) = channels::refusal(b.store().dir(), &id, c, named)? {
                return Err(BridgeError::Invalid(why).into());
            }
        }
        // Recorded in its channel before it goes out (`channels::send_placed`).
        let send = |message: Option<String>| {
            if let (true, Some(cook)) = (steer, cook.as_deref()) {
                return match message {
                    Some(m) => t.steer_cook_with_id(b, &id, &to, cook, &text, m),
                    None => t.steer_cook(b, &id, &to, cook, &text),
                };
            }
            // Yoke's own setup message for a switch the host turned, to the lead.
            if unwatched {
                return t.send_setup_from_host(b, &id, &to, &text, message);
            }
            // Naming the Concierge ("sous") skips the front desk and goes to the lead.
            let intake = cook.as_deref() != Some("sous");
            let named = cook.as_deref().filter(|c| *c != "sous");
            let sketches = sketches.unwrap_or_default();
            let several = group_id.is_some();
            let usual = |message: Option<String>| {
                t.send_from_host(
                    b,
                    &id,
                    &to,
                    named,
                    &text,
                    context.as_deref(),
                    group_id,
                    &sketches,
                    intake,
                    message,
                )
            };
            let asked = chat::HostMessage {
                thread: &id,
                several,
                sketched: !sketches.is_empty(),
                text: &text,
                context: context.as_deref(),
                cook: cook.as_deref(),
                channel: channel.as_deref(),
                id: message,
            };
            instant.send_or(&to, asked, usual)
        };
        let dir = b.store().dir();
        let placed = |message: Option<String>| match message {
            Some(m) => {
                if let Some(c) = channel.as_deref() {
                    channels::place(dir, &id, &m, c)?;
                }
                send(Some(m))
            }
            None => channels::send_placed(dir, &id, channel.as_deref(), send),
        };
        // One taken back out of the thread because it didn't go stays hidden, so it goes under a new id.
        let message = match message {
            Some(m) if t.taken_back(&id, &m)? => None,
            message => message,
        };
        // A press sends once: a retry under the same id, or the same words while the first
        // still waits, sends nothing more. A steer and Yoke's setup message aren't waited on.
        let sent = if steer || unwatched {
            placed(None)?
        } else {
            let to_id = to.id.clone();
            t.send_host_once(
                &id,
                &to_id,
                cook.as_deref(),
                &text,
                context.as_deref(),
                channel.as_deref(),
                message.as_deref(),
                || placed(message.clone()),
            )?
        };
        Ok(Some(sent))
    })
    .await
}

/// A message id as Yoke makes one: a ULID, 26 Crockford base-32 characters.
fn is_message_id(m: &str) -> bool {
    m.len() == 26
        && m.bytes()
            .all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&c))
}

/// How long the messages people sent in project `id` in the last 24 hours waited for each stage.
#[tauri::command]
async fn message_timing_read(b: State<'_, Bridge>, id: String) -> R<message_timing::Summary> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(message_timing::summary(
            b.store().dir(),
            &id,
            chat::now_ms(),
        )?)
    })
    .await
}

/// The project's channels, General first, and the channel each message was sent in. The host's:
/// an invited person's window reads the ones shared with them in `guest_view`.
#[tauri::command]
async fn channels_list(b: State<'_, Bridge>, id: String) -> R<channels::View> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        // So the list says which messages' answers are the host's alone, on the first read too.
        if let Err(e) = channels::written(b.store().dir(), &id) {
            eprintln!("yoke: what was private in a project's channels isn't settled yet: {e}");
        }
        Ok(channels::view(b.store().dir(), &id)?)
    })
    .await
}

/// Runs `change` on a channel of project `id`, or a read of them that may settle one, with the
/// project's server, when it moved to one, and the host's name. The window reads the channels again
/// when a change that failed left them changed.
async fn change_channel<T: Send + 'static>(
    app: tauri::AppHandle,
    b: &State<'_, Bridge>,
    id: String,
    change: impl FnOnce(
            &std::path::Path,
            &str,
            Option<&dyn project_tasks::Server>,
            &str,
        ) -> bridge::Result<T>
        + Send
        + 'static,
) -> R<T> {
    blocking(b, move |b| {
        use tauri::Emitter;
        let dir = b.store().dir();
        let server = project_channels::server_of(dir, &b.store().get_project(&id)?)?;
        let author = b.host_author().name;
        let changed = |project: &str| drop(app.emit("channels-changed", project));
        Ok(project_channels::telling(dir, &id, &changed, || {
            change(dir, &id, server.as_deref(), &author)
        })?)
    })
    .await
}

/// A removed channel being added back: who had joined it, or everyone when absent, as in `Channel`.
#[derive(serde::Deserialize)]
struct Back {
    joined: Option<Vec<String>>,
}

/// Add a channel named `name` to project `id`, holding `agents` by name (every agent when
/// absent). Logged; `channel_remove` is its undo, and `back` makes it the undo of that: `left` then
/// names those it was for who have left the project, whom it comes back without.
#[tauri::command]
async fn channel_add(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    id: String,
    name: String,
    agents: Option<Vec<String>>,
    people: Option<Vec<String>>,
    back: Option<Back>,
) -> R<serde_json::Value> {
    change_channel(app, &b, id, move |dir, id, server, by| {
        let (channel, view, left) = match back {
            None => {
                let (channel, view) =
                    project_channels::add(dir, id, server, &name, agents, people, by)?;
                (channel, view, Vec::new())
            }
            Some(Back { joined }) => {
                let was = channels::Channel {
                    id: String::new(),
                    name,
                    at: 0,
                    agents,
                    people,
                    joined,
                };
                project_channels::put_back(dir, id, server, was, by)?
            }
        };
        Ok(serde_json::json!({ "channel": channel, "view": view, "left": left }))
    })
    .await
}

/// Make channel `channel` of project `id` for `people`, room member ids (everyone in the project
/// when absent). Logged; its Undo is this again with the `before` it answers.
#[tauri::command]
async fn channel_people(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    id: String,
    channel: String,
    people: Option<Vec<String>>,
) -> R<serde_json::Value> {
    change_channel(app, &b, id, move |dir, id, server, by| {
        let (view, before) = project_channels::set_people(dir, id, server, &channel, people, by)?;
        Ok(serde_json::json!({ "view": view, "before": before }))
    })
    .await
}

/// Make channel `channel` of project `id` hold `agents` by name (every agent when absent). Logged;
/// its Undo is this again with the `before` it answers.
#[tauri::command]
async fn channel_agents(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    id: String,
    channel: String,
    agents: Option<Vec<String>>,
) -> R<serde_json::Value> {
    change_channel(app, &b, id, move |dir, id, server, by| {
        let (view, before) = project_channels::set_agents(dir, id, server, &channel, agents, by)?;
        Ok(serde_json::json!({ "view": view, "before": before }))
    })
    .await
}

/// Name the thread under message `message` of project `id` (blank: as its answers name it). Logged;
/// its Undo is this again with the `before` it answers, and `undo`.
#[tauri::command]
async fn thread_rename(
    b: State<'_, Bridge>,
    id: String,
    message: String,
    name: String,
    undo: bool,
) -> R<serde_json::Value> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        let author = b.host_author().name;
        let dir = b.store().dir();
        let (view, before) = channels::name_thread(dir, &id, &message, &name, &author, undo)?;
        Ok(serde_json::json!({ "view": view, "before": before }))
    })
    .await
}

/// Move the thread under message `message` of project `id` to channel `channel`. Logged; its Undo is
/// this again with the `before` it answers.
#[tauri::command]
async fn thread_move(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    r: State<'_, Arc<rooms::Rooms>>,
    id: String,
    message: String,
    channel: String,
) -> R<serde_json::Value> {
    let (t, r) = (Arc::clone(t.inner()), Arc::clone(r.inner()));
    change_channel(app, &b, id, move |_, id, server, by| {
        if server.is_some() {
            return Err(BridgeError::Invalid(channels::MOVES_NOT_ON_SERVER.into()));
        }
        let go = |asked: &[String]| t.move_thread(id, &message, &channel, by, asked);
        // With the room held, so no message to an Owner's agent starts meanwhile.
        let mut done = None;
        let _ = r.with(id, |h, _, _| {
            done = Some(go(&h.asked_ids()));
            (Ok(()), Vec::new())
        });
        let (view, before) = done.unwrap_or_else(|| go(&[]))?;
        Ok(serde_json::json!({ "view": view, "before": before }))
    })
    .await
}

/// Undo of `channel_add`: remove channel `channel` from project `id` while nothing was sent in it.
/// The channels after it, with the one `removed` as it was.
#[tauri::command]
async fn channel_remove(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    id: String,
    channel: String,
) -> R<serde_json::Value> {
    let rooms = Arc::clone(r.inner());
    change_channel(app, &b, id, move |_, id, server, by| {
        let (view, removed) = rooms.remove_channel(id, server, &channel, by)?;
        let mut answer = serde_json::json!(view);
        answer["removed"] = serde_json::json!(removed);
        Ok(answer)
    })
    .await
}

/// `channels_list`, asking the project's server first when it moved to one: the window reads a
/// `channel` this way before removing it, so Undo adds back what was removed.
#[tauri::command]
async fn channels_latest(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    id: String,
    channel: String,
) -> R<channels::View> {
    change_channel(app, &b, id, move |dir, id, server, _| {
        project_channels::latest(dir, id, server, &channel)
    })
    .await
}

/// Press Escape on `cook` in project `to`'s kitchen, ending the turn it is in the middle of, and
/// record that in project `id`'s thread. Host only: a guest's Yoke has no kitchen to press in.
#[tauri::command]
async fn chat_interrupt(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    to: String,
    cook: String,
) -> R<Event> {
    if !g.hosts(&id) {
        return Err(UiError {
            kind: "invalid".into(),
            message: "Only the project owner can interrupt an agent.".into(),
        });
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        let to = b.store().get_project(&to)?;
        Ok(t.interrupt_cook(b, &id, &to, &cook)?)
    })
    .await
}

/// What this Mac is for a message in project `id`'s thread to project `to`, or why it can't go:
/// words for this Mac's own projects never reach the host of the one it joined, nor its words them.
fn send_mode(g: &guest::Guest, id: &str, to: &str) -> Result<guest::Mode, &'static str> {
    let mode = g.mode_in(id);
    if mode != g.mode_in(to) {
        return Err("A message can't go between your own project and one you joined. Open that project and write it there.");
    }
    Ok(mode)
}

const STEER_ONE_AGENT: &str = "Steer goes to one agent: start the message with its @name.";

/// Why a steer can't go, if it can't: only the host steers, and only one agent, with no
/// quoted context (a steer is typed as one line into that agent's session).
fn steer_refusal(
    mode: guest::Mode,
    steer: bool,
    cook: Option<&str>,
    context: Option<&str>,
) -> Option<&'static str> {
    if !steer {
        return None;
    }
    // A guest's steer goes to the host's app, which lets an admitted Owner's through.
    if mode == guest::Mode::Fresh {
        return Some(
            "Only an Admin can steer an agent. Your message can go to the Concierge instead.",
        );
    }
    if cook.is_none_or(|c| c == "sous") {
        return Some(STEER_ONE_AGENT);
    }
    if context.is_some_and(|c| !c.trim().is_empty()) {
        return Some("A quote can't be steered. Remove it, or press Send to queue the message.");
    }
    None
}

/// Whether an unwatched send is refused: it is only the host's own queued message to the
/// Concierge, as Yoke's setup for a switch they turned.
fn unwatched_refusal(mode: guest::Mode, unwatched: bool, steer: bool, cook: Option<&str>) -> bool {
    unwatched && (mode != guest::Mode::Host || steer || cook != Some("sous"))
}

/// Put the host's `emoji` on message `target` in project `id`'s thread, or take it back.
#[tauri::command]
async fn chat_react(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    target: String,
    emoji: String,
    on: bool,
) -> R<Event> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        Ok(t.react(&id, &target, &emoji, on, b.host_author())?)
    })
    .await
}

/// Record a line of an @-bot exchange in project `id`'s thread. Only the
/// host asks bots, so a "me" line is the host's.
#[tauri::command]
async fn chat_record(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    mut event: Event,
) -> R<()> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        if let Event::Bot { role, author, .. } = &mut event {
            if role == "me" {
                *author = b.host_author();
            }
        }
        Ok(t.record(&id, &event)?)
    })
    .await
}

/// Cancel unanswered message `message` in project `id`'s thread, or with `delete` delete it while
/// no agent has replied, so it is gone for everyone; returns the whole thread. In a joined project
/// the host's app cancels it, if this person sent it; deleting is the host's alone.
#[tauri::command]
async fn chat_cancel(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    message: String,
    delete: Option<bool>,
) -> R<Vec<Event>> {
    if g.mode_in(&id) != guest::Mode::Host {
        if delete == Some(true) {
            return Err(UiError {
                kind: "invalid".into(),
                message: "Only the project owner can delete a message.".into(),
            });
        }
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(g.cancel(&id, &message))?;
            from_room(g.window_thread(&id))
        })
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        Ok(if delete == Some(true) {
            t.delete(b, &id, &message)?
        } else {
            t.cancel(b, &id, &message)?
        })
    })
    .await
}

/// Ask again for an answer to the host's open message `message` in project `id`: its agent is
/// reminded of it while it still has it, and only otherwise gets `text` (and `context`), the
/// message's words with its images inlined, again. Returns the thread line that says which.
#[tauri::command]
async fn chat_ask_again(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    message: String,
    text: String,
    context: Option<String>,
) -> R<Event> {
    if !g.hosts(&id) {
        return Err(UiError {
            kind: "invalid".into(),
            message: "Only the project owner can ask an agent again.".into(),
        });
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        Ok(t.ask_again(b, &id, &message, &text, context.as_deref())?)
    })
    .await
}

fn presence_host(mode: guest::Mode) -> R<()> {
    if mode == guest::Mode::Host {
        Ok(())
    } else {
        Err(UiError {
            kind: "invalid".into(),
            message: "Here/Away is managed on the owner's Mac.".into(),
        })
    }
}

#[tauri::command]
async fn presence_state(
    b: State<'_, Bridge>,
    p: PresenceState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
) -> R<presence::Snapshot> {
    presence_host(g.mode())?;
    let p = Arc::clone(p.inner());
    let s = Arc::clone(s.inner());
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        presence_host(g.mode())?;
        Ok(p.state(chat::now_ms(), s.is_stopped())?)
    })
    .await
}
#[tauri::command]
async fn presence_set(
    b: State<'_, Bridge>,
    p: PresenceState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    mode: presence::Mode,
) -> R<presence::Snapshot> {
    presence_host(g.mode())?;
    let p = Arc::clone(p.inner());
    let s = Arc::clone(s.inner());
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        presence_host(g.mode())?;
        Ok(p.set(mode, chat::now_ms(), s.is_stopped())?)
    })
    .await
}
#[tauri::command]
async fn presence_destinations(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
) -> R<Vec<presence::Destination>> {
    presence_host(g.mode())?;
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        presence_host(g.mode())?;
        Ok(presence::Presence::destinations(b)?)
    })
    .await
}
#[tauri::command]
async fn presence_configure(
    b: State<'_, Bridge>,
    p: PresenceState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    chat: Option<String>,
    auto_after_minutes: u32,
) -> R<presence::Snapshot> {
    presence_host(g.mode())?;
    let p = Arc::clone(p.inner());
    let s = Arc::clone(s.inner());
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        presence_host(g.mode())?;
        Ok(p.configure(b, chat, auto_after_minutes, chat::now_ms(), s.is_stopped())?)
    })
    .await
}
#[tauri::command]
async fn presence_retry(
    b: State<'_, Bridge>,
    p: PresenceState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
) -> R<presence::Snapshot> {
    presence_host(g.mode())?;
    let p = Arc::clone(p.inner());
    let s = Arc::clone(s.inner());
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        presence_host(g.mode())?;
        Ok(p.retry(chat::now_ms(), s.is_stopped())?)
    })
    .await
}
/// Host lifecycle controls for an outgoing agent request; peers cannot invoke them.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn chat_agent_action(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    message: String,
    action: chat::AgentAction,
    confirm: bool,
    since: Option<u64>,
) -> R<Polled> {
    let host = g.hosts(&id);
    let t = Arc::clone(t.inner());
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        Ok(t.agent_action_since(
            b,
            &id,
            &message,
            action,
            host,
            confirm,
            &|| !s.is_stopped(),
            since,
        )?
        .refer_images(&id))
    })
    .await
}

/// The host posts into the project's agent thread; it reaches each agent its @mentions name.
#[tauri::command]
async fn agent_thread_post(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    text: String,
    since: Option<u64>,
) -> R<Polled> {
    if !g.hosts(&id) {
        return Err(UiError {
            kind: "invalid".into(),
            message: "Only the owner can post to the agents' thread.".into(),
        });
    }
    let t = Arc::clone(t.inner());
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let name = b.host_author().name;
        Ok(t.host_thread_post(
            b,
            &project,
            &name,
            &text,
            &|| !s.is_stopped(),
            &agent_transport::Ssh::in_threads(b, &t),
            since,
        )?
        .refer_images(&id))
    })
    .await
}

/// `run`, then have the window read `id`'s channels again if that put a post in one: it read them
/// before, and would show the post in General.
fn placing<T>(app: &tauri::AppHandle, b: &KitchenBridge, id: &str, run: impl FnOnce() -> T) -> T {
    use tauri::Emitter as _;
    let placed = || channels::view(b.store().dir(), id).map_or(0, |v| v.placed.len());
    let before = placed();
    let done = run();
    if placed() != before {
        drop(app.emit("channels-changed", id));
    }
    done
}

/// What may go out of project `id`'s outbox now.
fn outbox_gate(app: &tauri::AppHandle, stop: Arc<stop::Stop>, id: &str) -> outbox_loop::Gate {
    use tauri::Manager as _;
    // No controller means automatic reviews never started, so none can be in flight.
    let reviews = app
        .try_state::<Arc<unblocker::Controller>>()
        .map(|r| Arc::clone(r.inner()));
    let id = id.to_string();
    outbox_loop::Gate::new(
        move || stop.is_stopped(),
        move || reviews.as_ref().is_none_or(|r| r.may_hand_off(&id)),
    )
}

/// Reads the outboxes the window leaves unread, and keeps macOS from napping Yoke meanwhile. Both
/// end with Stop, and neither runs on a Mac that hosts no project.
fn outbox_loop(app: &tauri::AppHandle, stop: &Arc<stop::Stop>) -> Arc<presence::PresenceLoop> {
    use tauri::Manager as _;
    let awake = Arc::new(awake::Awake::default());
    let (held, now) = (Arc::clone(&awake), Arc::downgrade(stop));
    stop.subscribe(move |stopped| {
        if stopped {
            held.set(|| now.upgrade().is_some_and(|s| !s.is_stopped()));
        }
    });
    let (app, stop) = (app.clone(), Arc::clone(stop));
    let logged = std::sync::Mutex::new(String::new());
    presence::PresenceLoop::new(outbox_loop::EVERY, move || {
        let b = Arc::clone(app.state::<Bridge>().inner());
        let t = Arc::clone(app.state::<Arc<Threads>>().inner());
        let g = Arc::clone(app.state::<Arc<guest::Guest>>().inner());
        let hosting = std::cell::Cell::new(false);
        let hosts = |id: &str| {
            let hosts = g.hosts(id);
            hosting.set(hosting.get() || hosts);
            hosts
        };
        let read = |id: String| {
            let (app, stop) = (app.clone(), Arc::clone(&stop));
            let (b, t) = (Arc::clone(&b), Arc::clone(&t));
            // one-shot: one read of one project's outbox
            std::thread::spawn(move || {
                let gate = outbox_gate(&app, stop, &id);
                // What failed is in Yoke's log: `read_outbox` prints each new error there.
                placing(&app, &b, &id, || {
                    t.read_outbox(&b, &id, gate.held(), &|| gate.open())
                });
            });
        };
        let error = match outbox_loop::tick(&b, &t, outbox_loop::LATE, &hosts, &read) {
            Ok(()) => String::new(),
            Err(e) => e.to_string(),
        };
        awake.set(|| hosting.get() && !stop.is_stopped());
        let mut logged = logged.lock().unwrap_or_else(|e| e.into_inner());
        if !error.is_empty() && *logged != error {
            applog::write(&format!("Reading the outboxes: {error}"));
        }
        *logged = error;
    })
}

/// Collect replies to the thread's open messages; returns what was recorded after cursor
/// `since` (the `cursor` a poll returned), or the whole thread without one.
#[tauri::command]
async fn chat_poll(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    since: Option<u64>,
) -> R<Polled> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.window_thread(&id)).map(Polled::whole);
    }
    let t = Arc::clone(t.inner());
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        Ok(t.poll_with_activity(b, &id, since, &|| stop.is_stopped())?
            .refer_images(&id))
    })
    .await
}

/// Post what the project's Concierge left in its outbox; returns what was recorded after
/// cursor `since`, or the whole thread without one.
#[tauri::command]
async fn chat_outbox(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    since: Option<u64>,
) -> R<Polled> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.window_thread(&id)).map(Polled::whole);
    }
    let t = Arc::clone(t.inner());
    let stop = Arc::clone(s.inner());
    let gate = outbox_gate(&app, Arc::clone(&stop), &id);
    let (reader, bridge, halt, project) = (
        Arc::clone(&t),
        Arc::clone(b.inner()),
        Arc::clone(&stop),
        id.clone(),
    );
    // Apart from the outbox, so a slow Mac never holds up a delivery; what this adds arrives
    // with the next poll.
    // one-shot: one paced read of the project's agent activity
    tauri::async_runtime::spawn_blocking(move || {
        reader.poll_every_activity(&bridge, &project, &|| halt.is_stopped())
    });
    let (sweep_bridge, sweep_stop) = (Arc::clone(b.inner()), Arc::clone(&stop));
    let result = blocking(&b, move |b| {
        let mut polled = placing(&app, b, &id, || {
            t.outbox_holding(b, &id, gate.held(), &|| gate.open(), since)
        })?
        .refer_images(&id);
        polled.errors.extend(t.activity_error(&id));
        Ok(polled)
    })
    .await;
    // Apart from the poll: its remote reads can wait on a slow Mac. At most hourly.
    // one-shot: one sweep, which does nothing while everything is stopped.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = reply_review::sweep_if_due(&sweep_bridge, &|| sweep_stop.is_stopped()) {
            crate::report::record(&format!("sweeping review records: {error}"));
        }
    });
    result
}

#[tauri::command]
async fn beads_list(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    known: Option<String>,
) -> R<serde_json::Value> {
    // A guest's list comes from the host's snapshot: always the whole list.
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.sent_beads()).flatten());
    }
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(ideas::board_list(b, &project, known.as_deref())?)
    })
    .await
}

/// Open the Grok or Codex desktop app, with `text` in its composer when its deep link carries it.
#[tauri::command]
async fn open_in_app(app: desktop::App, text: Option<String>) -> R<desktop::Opened> {
    // one-shot: opens one app
    tauri::async_runtime::spawn_blocking(move || {
        desktop::open_in(app, text.as_deref(), desktop::system_open)
    })
    .await
    .map_err(|e| UiError {
        kind: "failed".into(),
        message: e.to_string(),
    })?
    .map_err(Into::into)
}

/// Read one PR through the host's GitHub login; shorthand uses the project's repository.
#[tauri::command]
async fn pull_request(
    b: State<'_, Bridge>,
    id: Option<String>,
    repo: Option<String>,
    number: u64,
    destination_only: Option<bool>,
) -> R<pull_requests::PullRequest> {
    blocking(&b, move |b| {
        Ok(pull_requests::read(
            b,
            id.as_deref(),
            repo.as_deref(),
            number,
            destination_only.unwrap_or_default(),
        )?)
    })
    .await
}

/// How far one PR has shipped: its state and, once merged, whether what the repository last
/// released or deployed holds it.
#[tauri::command]
async fn pull_request_stage(
    b: State<'_, Bridge>,
    id: Option<String>,
    repo: Option<String>,
    number: u64,
) -> R<pull_requests::Stage> {
    blocking(&b, move |b| {
        Ok(pull_requests::stage(
            b,
            id.as_deref(),
            repo.as_deref(),
            number,
        )?)
    })
    .await
}

/// A project's pull requests with their tasks, and how far each has got.
#[tauri::command]
async fn ship_board(
    b: State<'_, Bridge>,
    stop: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<pull_requests::ship_board::ShipBoard> {
    let go = stop.unstopped_since();
    blocking(&b, move |b| {
        Ok(pull_requests::ship_board::read(
            b,
            &id,
            chat::now_ms(),
            &go,
        )?)
    })
    .await
}

/// Open an http(s) link from a reply in the default browser.
#[tauri::command]
async fn open_url(url: String) -> R<()> {
    // one-shot: opens one link
    tauri::async_runtime::spawn_blocking(move || links::open(&url))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

/// Open an event an agent suggested in this person's own calendar app, which asks before adding it.
#[tauri::command]
async fn calendar_open(text: String) -> R<()> {
    // one-shot: writes one small file and opens it
    tauri::async_runtime::spawn_blocking(move || {
        let dir = std::env::temp_dir().join("yoke-events");
        calendar::open_event(&dir, &text, links::open_file).map(|_| ())
    })
    .await
    .map_err(|e| UiError {
        kind: "failed".into(),
        message: e.to_string(),
    })?
    .map_err(UiError::from)
}

#[tauri::command]
async fn open_spoken_content() -> R<()> {
    // one-shot: opens System Settings at a fixed pane
    tauri::async_runtime::spawn_blocking(links::open_spoken_content)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

#[tauri::command]
async fn open_storage() -> R<()> {
    // one-shot: opens System Settings at a fixed pane
    tauri::async_runtime::spawn_blocking(links::open_storage)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

#[tauri::command]
async fn bead_show(b: State<'_, Bridge>, id: String, bead: String) -> R<beads::BeadDetail> {
    blocking(&b, move |b| {
        Ok(beads::show(b, &b.store().get_project(&id)?, &bead)?)
    })
    .await
}

/// Each change bd recorded to `bead`'s status, priority, assignee or labels, and each claim of
/// it, oldest first, for the task's audit log.
#[tauri::command]
async fn bead_field_changes(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
) -> R<Vec<beads::FieldChange>> {
    blocking(&b, move |b| {
        Ok(beads::field_changes(
            b,
            &b.store().get_project(&id)?,
            &bead,
        )?)
    })
    .await
}

#[tauri::command]
async fn bead_set_priority(b: State<'_, Bridge>, id: String, bead: String, priority: u8) -> R<()> {
    blocking(&b, move |b| {
        beads::set_priority(b, &b.store().get_project(&id)?, &bead, priority)?;
        audit::host_changed_task(b.store().dir(), &id, &bead, chat::now_ms());
        Ok(())
    })
    .await
}

/// One bead's comments, without the rest of it: a single bd read, for a task panel drawn from the
/// Board's list while the read of the whole task is still running.
#[tauri::command]
async fn bead_comments(b: State<'_, Bridge>, id: String, bead: String) -> R<Vec<beads::Comment>> {
    blocking(&b, move |b| {
        Ok(beads::comments(b, &b.store().get_project(&id)?, &bead)?)
    })
    .await
}

/// The named blocked tasks' comments, read again only when bd counts a new one, so the Board
/// draws a task's Unblock note at once (`beads::blocked_comments`).
#[tauri::command]
async fn bead_blocked_comments(
    b: State<'_, Bridge>,
    id: String,
    beads: Vec<String>,
) -> R<std::collections::BTreeMap<String, Option<Vec<beads::Comment>>>> {
    blocking(&b, move |b| {
        Ok(beads::blocked_comments(
            b,
            &b.store().get_project(&id)?,
            &beads,
        )?)
    })
    .await
}

/// Bead id → when it last had a comment, for the named tasks that have one, or null when it
/// couldn't be read: the Board's "Last update" counts these as well as bd's `updated_at`, which
/// comments leave alone.
#[tauri::command]
async fn bead_activity(
    b: State<'_, Bridge>,
    id: String,
    beads: Vec<String>,
) -> R<beads::LastTimes> {
    blocking(&b, move |b| {
        Ok(beads::last_comments(
            b,
            &b.store().get_project(&id)?,
            &beads,
        )?)
    })
    .await
}

/// The project's ideas, which the Board's list leaves out.
#[tauri::command]
async fn ideas_list(b: State<'_, Bridge>, id: String) -> R<Vec<ideas::Idea>> {
    blocking(&b, move |b| {
        Ok(ideas::list(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// Add an idea as the host; returns its id.
#[tauri::command]
async fn idea_create(b: State<'_, Bridge>, id: String, title: String, words: String) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        let project = b.store().get_project(&id)?;
        Ok(ideas::create(b, &project, &title, &words, &actor)?)
    })
    .await
}

/// Set an idea aside as the host. It keeps its words and discussion.
#[tauri::command]
async fn idea_set_aside(b: State<'_, Bridge>, id: String, idea: String) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(ideas::set_aside(
            b,
            &b.store().get_project(&id)?,
            &idea,
            &actor,
        )?)
    })
    .await
}

/// Open an idea that was set aside again, as the host.
#[tauri::command]
async fn idea_reopen(b: State<'_, Bridge>, id: String, idea: String) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(ideas::reopen(
            b,
            &b.store().get_project(&id)?,
            &idea,
            &actor,
        )?)
    })
    .await
}

/// Take back the latest change to an idea, as the host.
#[tauri::command]
async fn idea_undo(b: State<'_, Bridge>, id: String, idea: String) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(ideas::undo(b, &b.store().get_project(&id)?, &idea, &actor)?)
    })
    .await
}

/// The name the host's board writes are recorded under, so the board can offer the host as an assignee.
#[tauri::command]
fn host_name(b: State<'_, Bridge>) -> String {
    b.host_author().name
}

/// Add a task or epic from the board as the host; returns its id.
#[tauri::command]
async fn bead_create(
    b: State<'_, Bridge>,
    id: String,
    title: String,
    kind: beads::NewKind,
) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(beads::create(
            b,
            &b.store().get_project(&id)?,
            kind,
            &title,
            &actor,
        )?)
    })
    .await
}

/// Copy logs: Yoke's recent log for the clipboard, with all but what is known to be safe hidden
/// (`log_copy`).
#[tauri::command]
async fn log_copy_text<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    links: State<'_, Arc<log_link::LogLinks>>,
) -> Result<String, String> {
    let version = app.package_info().version.to_string();
    let links = Arc::clone(links.inner());
    // one-shot: cleans the log for the copy the person pressed
    tauri::async_runtime::spawn_blocking(move || {
        links.copy(|| {
            Ok(log_copy::text(
                &version,
                &report::os_line(),
                &report::recent(),
            ))
        })
    })
    .await
    .map_err(|_| "Couldn't clean the logs, so nothing was copied.".to_string())?
}

/// Put the text the last Copy logs showed behind a secret link on yoke.is, as the signed-in person.
#[tauri::command]
async fn log_link_make(
    links: State<'_, Arc<log_link::LogLinks>>,
    stop: State<'_, Arc<stop::Stop>>,
) -> R<log_link::LinkView> {
    let links = Arc::clone(links.inner());
    let unstopped = stop.unstopped_since();
    // one-shot: the upload the person pressed
    tauri::async_runtime::spawn_blocking(move || links.make(auth::access_token_for, unstopped))
        .await
        .unwrap_or_else(|_| Err("Couldn't make the link. Try again.".into()))
        .map_err(|message| UiError {
            kind: sharing_error_kind(&message).into(),
            message,
        })
}

/// Delete a log link on yoke.is before its week is up.
#[tauri::command]
async fn log_link_delete(
    links: State<'_, Arc<log_link::LogLinks>>,
    url: String,
) -> Result<log_link::Deleted, String> {
    let links = Arc::clone(links.inner());
    // one-shot: the delete the person pressed
    tauri::async_runtime::spawn_blocking(move || links.delete(&url))
        .await
        .map_err(|_| "Couldn't delete the link. Try again.".to_string())?
}

/// This Mac's log links still within their week.
#[tauri::command]
fn log_links(links: State<'_, Arc<log_link::LogLinks>>) -> Result<Vec<log_link::LinkView>, String> {
    links.list()
}

/// Change a bead from the board as the host; returns the name it was recorded under.
#[tauri::command]
async fn bead_write(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    write: beads::Write,
) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        beads::write(b, &b.store().get_project(&id)?, &bead, &write, &actor)?;
        audit::host_changed_task(b.store().dir(), &id, &bead, chat::now_ms());
        Ok(actor)
    })
    .await
}

/// Bead id → the person chosen as Accountable for it, a member as `{id, name}` and the host by
/// name; tasks not listed use the default. The project's own pick, which that default can come
/// from, is under the empty id (`accountable::PROJECT`).
#[tauri::command]
async fn accountable_list(
    b: State<'_, Bridge>,
    id: String,
) -> R<std::collections::BTreeMap<String, arci_lists::Entry>> {
    blocking(&b, move |b| Ok(accountable::saved(b.store().dir(), &id)?)).await
}

/// The latest tasks that became blocked or done in a guest's room, each with the members it
/// concerns, as the host sent them with the beads. The window tells this guest of theirs once.
#[tauri::command]
async fn room_task_changes(g: GuestState<'_>, id: String) -> R<serde_json::Value> {
    if g.mode_in(&id) == guest::Mode::Host {
        return Ok(serde_json::json!([]));
    }
    from_room(g.with(&id, |r| r.task_changes()))
}

/// Who is Accountable in a guest's room, as the host sent it with the beads: `{host, people,
/// chosen}`, or null before it has (or from a host whose Yoke doesn't send it).
#[tauri::command]
async fn room_accountable(g: GuestState<'_>, id: String) -> R<Option<serde_json::Value>> {
    if g.mode_in(&id) == guest::Mode::Host {
        return Ok(None);
    }
    from_room(g.with(&id, |r| r.accountable()))
}

/// Each change of who is Accountable for `bead`, oldest first, for the task's audit log.
#[tauri::command]
async fn accountable_history(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
) -> R<Vec<accountable::Change>> {
    blocking(&b, move |b| {
        Ok(accountable::history(b.store().dir(), &id, &bead)?)
    })
    .await
}

/// Project `id`'s audit log, oldest first, and where its chain first breaks.
#[tauri::command]
async fn audit_log(b: State<'_, Bridge>, id: String) -> R<audit::Log> {
    blocking(&b, move |b| Ok(audit::read(b.store().dir(), &id)?)).await
}

/// The newest entries of project `id`'s audit log, or the newest before the position `before`.
#[tauri::command]
async fn audit_page(b: State<'_, Bridge>, id: String, before: Option<usize>) -> R<audit::Page> {
    blocking(&b, move |b| Ok(audit::page(b.store().dir(), &id, before)?)).await
}

/// The words of the message `entry` of project `id`'s audit log is about.
#[tauri::command]
async fn audit_message(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    entry: String,
) -> R<audit::Words> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        Ok(audit::words(b.store().dir(), &t, &id, &entry)?)
    })
    .await
}

/// Save an audit log, as Markdown, in ~/Downloads and show it in Finder. Returns the file's name.
#[tauri::command]
async fn audit_download(b: State<'_, Bridge>, name: String, text: String) -> R<String> {
    blocking(&b, move |_| {
        let to = library::save_markdown(&store::home().join("Downloads"), &name, &text)?;
        // The copy is made either way; Finder not coming forward isn't worth an error.
        let _ = links::reveal(&to);
        Ok(to
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default())
    })
    .await
}

/// Make the member `member`, or with none whoever is called `name`, Accountable for `bead` as
/// the host (no member and an empty name: back to the default); refused unless it names the
/// host or an admitted Owner or Collaborator. `expect_member` is the member id of who the
/// window showed, with `expect`.
/// A guest's Owner or Collaborator asks the host's app instead, which checks them and records
/// the change under their name.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn accountable_set(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    g: GuestState<'_>,
    id: String,
    bead: String,
    name: String,
    member: Option<String>,
    expect: Option<String>,
    expect_member: Option<String>,
    version: Option<usize>,
) -> R<serde_json::Value> {
    if g.mode_in(&id) != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(g.set_accountable(
                &id,
                &bead,
                &name,
                member.as_deref(),
                expect.as_deref(),
                expect_member.as_deref(),
                version,
            ))
            .map(|done| {
                // A host from before the check: changed, but it can't check an Undo first.
                done.map_or_else(
                    || serde_json::json!({ "changed": true, "undo": false }),
                    accountable_answer,
                )
            })
        })
        .await;
    }
    let rooms = Arc::clone(r.inner());
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let members = rooms.members(&id);
        let choices = accountable::choices(&host, &members);
        Ok(accountable_answer(accountable::set(
            b.store().dir(),
            &id,
            &bead,
            &name,
            member.as_deref(),
            &host,
            &choices,
            accountable::Expect {
                shown: expect.as_deref(),
                shown_id: expect_member.as_deref(),
                version,
            },
        )?))
    })
    .await
}

/// Who answers for everything done in project `id` (`accountable::ProjectAccountable`), with
/// whom the host may name instead and how many changes it has had, to send back with a change.
#[tauri::command]
async fn project_accountable(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    id: String,
) -> R<serde_json::Value> {
    let rooms = Arc::clone(r.inner());
    blocking(&b, move |b| Ok(project_accountable_view(b, &rooms, &id)?)).await
}

fn project_accountable_view(
    b: &KitchenBridge,
    rooms: &rooms::Rooms,
    id: &str,
) -> bridge::Result<serde_json::Value> {
    let host = b.host_author().name;
    let members = rooms.members(id);
    let view = accountable::project_view(b.store().dir(), id, &host, &members)?;
    serde_json::to_value(view).map_err(|e| bridge::BridgeError::Failed(e.to_string()))
}

/// Make the member `member`, or with none whoever is called `name`, Accountable for all of
/// project `id`, as the host, if it has had `version` changes; answers as `project_accountable`
/// does, with who it was before.
#[tauri::command]
async fn project_accountable_set(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    id: String,
    name: String,
    member: Option<String>,
    version: usize,
) -> R<serde_json::Value> {
    let rooms = Arc::clone(r.inner());
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let members = rooms.members(&id);
        let choices = accountable::choices(&host, &members);
        let changed = accountable::set_project(
            b.store().dir(),
            &id,
            &name,
            member.as_deref(),
            &host,
            None,
            &host,
            &choices,
            version,
        )?;
        let answer = accountable::project_change(changed, &host, choices);
        Ok(serde_json::to_value(answer).map_err(|e| bridge::BridgeError::Failed(e.to_string()))?)
    })
    .await
}

/// What a window is told of a change of who is Accountable: whether it changed, who it was
/// before (`before_id`, their member id, for one picked by id) and the task's change count, so
/// Undo is offered only for a real change, puts back what was there, and only if nothing
/// changed after.
fn accountable_answer(c: accountable::Changed) -> serde_json::Value {
    let mut answer = serde_json::json!({
        "changed": c.before != c.after,
        "before": c.before.as_ref().map_or("", |e| e.name()),
        "version": c.version,
    });
    if let Some(id) = c.before.as_ref().and_then(|e| e.id()) {
        answer["before_id"] = id.into();
    }
    answer
}

/// The project's jobs and each one's change count (`jobs::View`). A guest reads them from what
/// the host sent with the agents: null until it has, or when the host has none.
#[tauri::command]
async fn jobs_list(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Option<serde_json::Value>> {
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.jobs()));
    }
    blocking(&b, move |b| {
        Ok(Some(serde_json::json!(jobs::view(b.store().dir(), &id)?)))
    })
    .await
}

/// Save `after` as the project's `job` (none: undo the job's last change) if the job has had
/// `expect` changes. The host's own; an admitted Owner asks the host's app, which checks them and
/// records the change under their name. The jobs after it.
#[tauri::command]
async fn jobs_set(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    job: String,
    after: Option<jobs::Job>,
    expect: usize,
) -> R<jobs::View> {
    if g.mode_in(&id) != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| from_room(g.set_job(&id, &job, after, expect))).await;
    }
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let dir = b.store().dir();
        Ok(match after {
            Some(a) => jobs::set(dir, &id, &job, a, &host, expect)?,
            None => jobs::undo(dir, &id, &job, &host, expect)?,
        })
    })
    .await
}

/// Each job turned on, with whether its rules hold as the project's tasks stand.
#[tauri::command]
async fn jobs_status(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Option<serde_json::Value>> {
    // A member reads what the host worked out with the agents it sent.
    if g.mode_in(&id) != guest::Mode::Host {
        return from_room(g.with(&id, |r| r.job_status()));
    }
    blocking(&b, move |b| {
        let status = rule_check::read(b, &b.store().get_project(&id)?)?;
        Ok(Some(serde_json::json!(status)))
    })
    .await
}

/// Accept an exception: `bead` stays with its assignee though `rule` of `job` doesn't allow
/// them. With `undo`, take that back. Logged under the host's name.
#[tauri::command]
async fn jobs_accept(
    b: State<'_, Bridge>,
    id: String,
    job: String,
    rule: String,
    bead: String,
    undo: bool,
) -> R<()> {
    blocking(&b, move |b| {
        let (host, p) = (b.host_author().name, b.store().get_project(&id)?);
        let change = if undo {
            rule_check::unaccept
        } else {
            rule_check::accept
        };
        Ok(change(b, &p, &job, &rule, &bead, &host)?)
    })
    .await
}

/// Run `f` at the desk that settles project `id`'s two-ask cards.
async fn at_readings<T: Send + 'static>(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    f: impl FnOnce(&readings::Desk, &Project) -> bridge::Result<T> + Send + 'static,
) -> R<T> {
    let (t, s) = (Arc::clone(t.inner()), Arc::clone(s.inner()));
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let desk = readings::Desk {
            bridge: b,
            threads: &t,
            stopped: &|| s.is_stopped(),
        };
        Ok(f(&desk, &project)?)
    })
    .await
}

/// Project `id`'s answers to cards that ask for one reading of two asks, oldest first.
#[tauri::command]
async fn readings_list(b: State<'_, Bridge>, id: String) -> R<Vec<readings::View>> {
    blocking(&b, move |b| Ok(readings::list(b.store().dir(), &id)?)).await
}

/// Answer `card` as the host. `proposal`: the Concierge's reading as the card shows it.
#[tauri::command]
async fn reading_answer(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    card: readings::Card,
    choice: readings::Choice,
    proposal: String,
) -> R<Vec<readings::View>> {
    at_readings(b, t, s, id, move |desk, p| {
        desk.answer(p, card, choice, &proposal)
    })
    .await
}

/// Take back an answer given with `reading_answer`.
#[tauri::command]
async fn reading_undo(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    answer: String,
) -> R<Vec<readings::View>> {
    at_readings(b, t, s, id, move |desk, p| desk.undo(p, &answer)).await
}

/// Go on with the project's answers a step of which failed.
#[tauri::command]
async fn reading_retry(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<Vec<readings::View>> {
    at_readings(b, t, s, id, |desk, p| {
        desk.settle(Some(&p.id))?;
        readings::list(desk.bridge.store().dir(), &p.id)
    })
    .await
}

/// Project `id`'s Urgent tasks that nothing has happened on lately, when too many are Urgent
/// (`urgent::look`). `beads`: the Urgent tasks the Board holds for no other reason. None for a
/// project that gets no list.
#[tauri::command]
async fn urgent_look(
    b: State<'_, Bridge>,
    id: String,
    beads: Vec<String>,
) -> R<Option<urgent::View>> {
    at_urgent(b, id, false, move |dir, project, t| {
        urgent::look(dir, project, &beads, t)
    })
    .await
}

/// Lower the listed tasks named in `beads` to High, as the host.
#[tauri::command]
async fn urgent_lower(
    b: State<'_, Bridge>,
    id: String,
    beads: Vec<String>,
) -> R<Option<urgent::View>> {
    at_urgent(b, id, true, move |dir, project, t| {
        urgent::lower(dir, project, &beads, t)
    })
    .await
}

/// Keep the listed tasks named in `beads` Urgent, as the host.
#[tauri::command]
async fn urgent_keep(
    b: State<'_, Bridge>,
    id: String,
    beads: Vec<String>,
) -> R<Option<urgent::View>> {
    at_urgent(b, id, true, move |dir, project, t| {
        urgent::keep(dir, project, &beads, t)
    })
    .await
}

/// Take back one answer given with `urgent_lower` or `urgent_keep`.
#[tauri::command]
async fn urgent_undo(b: State<'_, Bridge>, id: String, answer: u64) -> R<Option<urgent::View>> {
    at_urgent(b, id, true, move |dir, project, t| {
        urgent::undo(dir, project, answer, t)
    })
    .await
}

/// `urgent::at` for project `id`, off the main thread.
async fn at_urgent(
    b: State<'_, Bridge>,
    id: String,
    fresh: bool,
    f: impl FnOnce(&std::path::Path, &str, &urgent::Tracker) -> bridge::Result<urgent::View>
        + Send
        + 'static,
) -> R<Option<urgent::View>> {
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(urgent::at(b, &project, fresh, |dir, t| {
            f(dir, &project.id, t)
        })?)
    })
    .await
}

/// Move an unreadable jobs file aside so jobs can be set again; the old file is kept.
#[tauri::command]
async fn jobs_start_over(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, |b| Ok(jobs::start_over(b.store().dir())?)).await
}

/// Bead id → its Consulted and Informed lists; tasks with neither aren't listed.
#[tauri::command]
async fn arci_lists(
    b: State<'_, Bridge>,
    id: String,
) -> R<std::collections::BTreeMap<String, arci_lists::Lists>> {
    blocking(&b, move |b| Ok(arci_lists::list(b.store().dir(), &id)?)).await
}

/// Replace `bead`'s Consulted or Informed list (`list`) with `names`, as the host.
#[tauri::command]
async fn arci_list_set(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    id: String,
    bead: String,
    list: String,
    names: Vec<arci_lists::Entry>,
) -> R<String> {
    let rooms = Arc::clone(r.inner());
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let members = rooms.members(&id);
        let people = accountable::people(&host, &members);
        arci_lists::set(b.store().dir(), &id, &bead, &list, &names, &host, &people)?;
        Ok(host)
    })
    .await
}

/// A bead's canvas scene (its first canvas unless `canvas` names another), or
/// null when nothing has been drawn on it yet.
#[tauri::command]
async fn canvas_load(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: Option<String>,
) -> R<Option<String>> {
    blocking(&b, move |b| {
        let canvas = canvas.as_deref().unwrap_or(canvas::FIRST);
        Ok(canvas::load_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            canvas,
        )?)
    })
    .await
}

/// The SHA-256 of a canvas's file as it is now, or null when it has none.
#[tauri::command]
async fn canvas_stamp(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
) -> R<Option<String>> {
    blocking(&b, move |b| {
        Ok(canvas::stamp_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
        )?)
    })
    .await
}

/// Save a bead's canvas scene as the host (its first canvas unless `canvas`
/// names another), linking it from a bead that doesn't name it yet. Its old
/// picture goes; `canvas_picture` writes the new one.
#[tauri::command]
async fn canvas_save(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: Option<String>,
    scene: String,
    empty: bool,
    linked: bool,
) -> R<canvas::Saved> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(canvas::save_named(
            b,
            &b.store().get_project(&id)?,
            &bead,
            canvas.as_deref().unwrap_or(canvas::FIRST),
            &scene,
            empty,
            linked,
            &actor,
        )?)
    })
    .await
}

/// Send a canvas to agents: freeze `scene`, its picture `png` (base64) when there is
/// one and `brief` in a new snapshot folder, comment on the bead, and answer the
/// folder for the ticket that tells the Concierge.
#[tauri::command]
async fn canvas_send(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
    scene: String,
    png: Option<String>,
    brief: String,
) -> R<String> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        let png = decode_png(png)?;
        Ok(canvas::send(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
            &scene,
            png.as_deref(),
            &brief,
            &actor,
            chat::now_ms(),
        )?)
    })
    .await
}

/// Replace a canvas's picture with `png` (base64), a picture of the scene whose
/// SHA-256 is `of`, or remove it with none.
#[tauri::command]
async fn canvas_picture(
    b: State<'_, Bridge>,
    id: String,
    bead: String,
    canvas: String,
    png: Option<String>,
    of: String,
) -> R<()> {
    blocking(&b, move |b| {
        let png = decode_png(png)?;
        Ok(canvas::save_picture(
            b,
            &b.store().get_project(&id)?,
            &bead,
            &canvas,
            png.as_deref(),
            &of,
        )?)
    })
    .await
}

fn decode_png(png: Option<String>) -> Result<Option<Vec<u8>>, BridgeError> {
    use base64::Engine;
    png.map(|p| base64::engine::general_purpose::STANDARD.decode(p))
        .transpose()
        .map_err(|e| BridgeError::Invalid(format!("canvas picture isn't base64: {e}")))
}

/// What the Settings screen shows: bot aliases, Plow home, tool paths and the update check.
#[derive(Serialize)]
struct SettingsView {
    bots: bots::BotSettings,
    tools: store::ToolPaths,
    auto_update: bool,
    /// The percent of an account's limit at which running agents move; 0 when off.
    switch_at: u8,
    /// Whether the watcher moves agents paused on a limit.
    move_paused: bool,
    backlog_sweep: bool,
    /// Whether the hourly lead audit runs.
    lead_audit: bool,
    /// Whether the Shipped chart counts this Mac's Claude Code and Codex sessions.
    agent_sessions: bool,
    /// Whether Yoke looks for the session of each pull request's commits, and whether a swarm's
    /// Kitchen is too old for that.
    commit_sessions: bool,
    commit_sessions_old_kitchen: bool,
    /// Whether this Mac's token use goes to the Builder Index (Settings → Integrations).
    builder_index: bool,
    /// The Builder Index username; the key itself never comes to the page.
    builder_index_username: Option<String>,
    /// Whether a Builder Index key is saved in the Keychain.
    builder_index_has_key: bool,
    /// While the switch is on, what still keeps reporting from starting.
    builder_index_waiting: Option<&'static str>,
    guidelines: String,
    risk_levels: risk::Definitions,
    risk_levels_error: Option<String>,
    /// Each autonomy level's agent instructions; empty when they couldn't be read.
    autonomy_instructions: Vec<risk::LevelInstructions>,
    autonomy_instructions_error: Option<String>,
    replacements: Vec<replacements::Replacement>,
    /// Set when `replacements.json` couldn't be read and was moved aside to this file.
    replacements_moved: Option<String>,
    /// What new agents start with.
    instructions: String,
    sparkle: SparkleView,
}

/// Which projects send their chat to Sparkle, and whether a key is saved (never the key).
#[derive(Serialize)]
struct SparkleView {
    projects: Vec<String>,
    /// Ticked projects whose agents' conversations may go too.
    agent_projects: Vec<String>,
    transcript_projects: Vec<String>,
    has_key: bool,
}

#[tauri::command]
async fn autoscale_state(
    b: State<'_, Bridge>,
    r: State<'_, Arc<autoscale::Runner>>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<autoscale::State> {
    let (r, s) = (Arc::clone(r.inner()), Arc::clone(s.inner()));
    blocking(&b, move |b| {
        let state = r.state().map_err(BridgeError::Failed)?;
        Ok(autoscale::shown(
            state,
            autoscale::pause(s.is_stopped(), b.store().dir()),
        ))
    })
    .await
}
#[tauri::command]
async fn autoscale_kept(
    b: State<'_, Bridge>,
    r: State<'_, Arc<autoscale::Runner>>,
    kept: std::collections::BTreeSet<String>,
) -> R<()> {
    let r = Arc::clone(r.inner());
    blocking(&b, move |_| {
        r.keep(kept).map_err(|e| BridgeError::Failed(e).into())
    })
    .await
}
#[tauri::command]
async fn autoscale_set(
    b: State<'_, Bridge>,
    r: State<'_, Arc<autoscale::Runner>>,
    s: State<'_, Arc<stop::Stop>>,
    enabled: bool,
) -> R<autoscale::State> {
    let (r, s) = (Arc::clone(r.inner()), Arc::clone(s.inner()));
    blocking(&b, move |b| {
        let state = r.set(enabled).map_err(BridgeError::Failed)?;
        Ok(autoscale::shown(
            state,
            autoscale::pause(s.is_stopped(), b.store().dir()),
        ))
    })
    .await
}
#[tauri::command]
async fn autoscale_undo(
    b: State<'_, Bridge>,
    r: State<'_, Arc<autoscale::Runner>>,
    s: State<'_, Arc<stop::Stop>>,
    g: State<'_, Arc<guest::Guest>>,
) -> R<autoscale::State> {
    let (r, s, g) = (
        Arc::clone(r.inner()),
        Arc::clone(s.inner()),
        Arc::clone(g.inner()),
    );
    blocking(&b, move |b| {
        let paused = || host_work_paused(&s, &g);
        r.undo(
            &autoscale::Live { b, paused: &paused },
            limit_move::now_secs(),
        )
        .map_err(|e| BridgeError::Failed(e).into())
    })
    .await
}

/// Whether finished worktrees' build output is cleaned up now, and each folder's latest run.
#[tauri::command]
async fn build_cleanup_state(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<build_cleanup::Shown> {
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        use build_cleanup::World;
        let saved = build_cleanup::Live(b)
            .projects()
            .map_err(BridgeError::Failed)?;
        build_cleanup::shown(
            &build_cleanup::BUSY,
            s.is_stopped(),
            b.store().dir(),
            &saved,
        )
        .map_err(|e| BridgeError::Failed(e).into())
    })
    .await
}

#[tauri::command]
async fn capacity_estimate(b: State<'_, Bridge>) -> R<capacity::Estimate> {
    blocking(&b, |b| Ok(capacity::read(b)?)).await
}

#[tauri::command]
async fn get_settings(b: State<'_, Bridge>) -> R<SettingsView> {
    blocking(&b, |b| {
        let c = b.config();
        let switch_at = c.switch_at().unwrap_or(0);
        let (builder_index_username, builder_index_has_key, builder_index_waiting) =
            builder_index::view(&c, &builder_index::Keychain);
        let (table, moved) = replacements::load_or_move_aside(b.store().dir())?;
        let (risk_levels, risk_levels_error) = risk::for_settings(b.store().dir());
        let (autonomy_instructions, autonomy_instructions_error) =
            match risk::instructions_for_settings(b.store().dir(), &risk_levels) {
                Ok(levels) => (levels, None),
                Err(_) => (Vec::new(), Some("Saved autonomy instructions could not be read. Fix or remove autonomy-instructions.json in Yoke's folder; agents' messages wait until then.".to_string())),
            };
        Ok(SettingsView {
            bots: bots::load(b.store())?,
            tools: c.tools,
            auto_update: !c.no_auto_update,
            switch_at,
            move_paused: c.move_paused,
            backlog_sweep: c.backlog_sweep,
            lead_audit: c.lead_audit,
            agent_sessions: !c.no_agent_sessions,
            commit_sessions: c.commit_sessions,
            commit_sessions_old_kitchen: commit_sessions::old_kitchen(),
            builder_index: c.builder_index,
            builder_index_username,
            builder_index_has_key,
            builder_index_waiting,
            guidelines: b.store().guidelines_or_empty(),
            risk_levels,
            risk_levels_error,
            autonomy_instructions,
            autonomy_instructions_error,
            replacements: table,
            replacements_moved: moved.map(|p| p.display().to_string()),
            instructions: instructions::default_text(b.store())?,
            sparkle: SparkleView {
                projects: c.sparkle_projects,
                agent_projects: c.sparkle_agent_projects,
                transcript_projects: c.sparkle_transcript_projects,
                has_key: sparkle::has_key(),
            },
        })
    })
    .await
}

#[tauri::command]
async fn set_guidelines(b: State<'_, Bridge>, text: String) -> R<()> {
    blocking(&b, move |b| Ok(b.store().set_guidelines(&text)?)).await
}

#[tauri::command]
async fn set_risk_levels(b: State<'_, Bridge>, definitions: risk::Definitions) -> R<()> {
    blocking(&b, move |b| Ok(risk::save(b.store().dir(), &definitions)?)).await
}

/// Saves the host's wording for one autonomy level's agent instructions; empty text goes back
/// to the generated default.
#[tauri::command]
async fn set_autonomy_instructions(
    b: State<'_, Bridge>,
    level: risk::Autonomy,
    text: String,
) -> R<()> {
    blocking(&b, move |b| {
        Ok(risk::save_instructions(b.store().dir(), level, &text)?)
    })
    .await
}

#[tauri::command]
async fn knightwatch_settings(b: State<'_, Bridge>) -> R<knightwatch::Settings> {
    blocking(&b, move |b| Ok(knightwatch::load(b.store().dir())?)).await
}

#[tauri::command]
async fn set_knightwatch_mode(
    b: State<'_, Bridge>,
    project: String,
    mode: knightwatch::Mode,
) -> R<knightwatch::Settings> {
    blocking(&b, move |b| {
        Ok(knightwatch::set_mode(b.store().dir(), &project, mode)?)
    })
    .await
}

/// Whether Knightwatch reviews can run on this Mac, or what still needs setting up.
#[tauri::command]
async fn knightwatch_setup(b: State<'_, Bridge>) -> R<knightwatch_setup::Setup> {
    blocking(&b, move |b| {
        Ok(knightwatch_setup::check_this_mac(b.store().dir())?)
    })
    .await
}

/// Download the pinned Knightwatch CLI into Yoke's data folder and add Yoke's tmux when reviews would
/// find none, then check setup again.
#[tauri::command]
async fn install_knightwatch(b: State<'_, Bridge>) -> R<knightwatch_setup::Setup> {
    blocking(&b, move |b| {
        knightwatch_setup::install_tools(b.store().dir(), &|| {
            setup::install(b, "tmux").map_err(|e| match e {
                BridgeError::Failed(said) | BridgeError::Refused(said) => said,
                e => e.to_string(),
            })
        })
        .map_err(BridgeError::Failed)?;
        Ok(knightwatch_setup::check_this_mac(b.store().dir())?)
    })
    .await
}

/// The project's open PRs and what Knightwatch is doing with each; None when the project has
/// no GitHub.com origin on this Mac.
#[tauri::command]
async fn knightwatch_pulls(
    b: State<'_, Bridge>,
    runner: State<'_, Arc<knightwatch_runner::Runner>>,
    id: String,
) -> R<Option<knightwatch_runner::Pulls>> {
    let runner = Arc::clone(runner.inner());
    blocking(&b, move |b| {
        let live = knightwatch_runner::Live {
            bridge: b,
            paused: &|| false,
        };
        Ok(runner.pulls(&live, &id).map_err(BridgeError::Failed)?)
    })
    .await
}

/// Review one open PR because the person asked, on their own Claude Code and Codex plans.
#[tauri::command]
async fn knightwatch_review(
    b: State<'_, Bridge>,
    runner: State<'_, Arc<knightwatch_runner::Runner>>,
    stop: State<'_, Arc<stop::Stop>>,
    id: String,
    pr: u64,
) -> R<()> {
    let (runner, stop) = (Arc::clone(runner.inner()), Arc::clone(stop.inner()));
    let bridge = Arc::clone(b.inner());
    blocking(&b, move |b| {
        let paused = move || stop.is_stopped();
        let live = knightwatch_runner::Live {
            bridge: b,
            paused: &paused,
        };
        runner
            .request(&live, &id, pr)
            .map_err(BridgeError::Failed)?;
        // one-shot: starts it now instead of at the next minute's pass
        std::thread::spawn(move || {
            runner.tick(&knightwatch_runner::Live {
                bridge: &bridge,
                paused: &paused,
            });
        });
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_replacements(
    b: State<'_, Bridge>,
    rows: Vec<replacements::Replacement>,
) -> R<Vec<replacements::Replacement>> {
    blocking(&b, move |b| Ok(replacements::save(b.store().dir(), rows)?)).await
}

#[tauri::command]
async fn set_auto_update(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_auto_update(on)?)).await
}

#[tauri::command]
async fn set_switch_at(b: State<'_, Bridge>, percent: u8) -> R<u8> {
    blocking(&b, move |b| Ok(b.set_switch_at(percent)?)).await
}

#[tauri::command]
async fn set_move_paused(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_move_paused(on)?)).await
}

/// The host's own Claude Code and Codex sessions in a project's folder on this Mac, for the
/// Shipped chart: each one's start time and message count. None while Settings has it off.
#[tauri::command]
async fn agent_sessions(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<Option<Vec<(String, u32)>>> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let on = || !b.config().no_agent_sessions;
        if !on() {
            return Ok(None);
        }
        let project = b.store().get_project(&id)?;
        if !project.is_local() {
            return Ok(Some(Vec::new()));
        }
        let homes = agent_sessions_homes(b.store());
        let found =
            agent_sessions::sessions(b.store().dir(), &homes, &project.folder, &on, &|| {
                stop.is_stopped()
            })?;
        Ok(found)
    })
    .await
}

/// Where this Mac's Claude Code and Codex keep their sessions: their own folders, and each
/// account folder Yoke knows. Leaves the account folders out when the accounts can't be read.
fn agent_sessions_homes(store: &store::Store) -> Vec<(agent_sessions::Kind, std::path::PathBuf)> {
    session_homes(accounts::saved(store).unwrap_or_default())
}

/// The same folders, or why the accounts can't be read.
pub fn every_agent_sessions_home(
    store: &store::Store,
) -> std::io::Result<Vec<(agent_sessions::Kind, std::path::PathBuf)>> {
    accounts::saved(store).map(session_homes)
}

fn session_homes(
    accounts: Vec<accounts::Account>,
) -> Vec<(agent_sessions::Kind, std::path::PathBuf)> {
    use agent_sessions::Kind;
    let own = store::home();
    let mut homes = vec![
        (Kind::Claude, own.join(".claude")),
        (Kind::Codex, own.join(".codex")),
    ];
    for acc in accounts {
        let kind = match acc.provider.as_str() {
            "claude" => Kind::Claude,
            "codex" => Kind::Codex,
            _ => continue,
        };
        if !acc.dir.is_empty() {
            homes.push((kind, std::path::PathBuf::from(&acc.dir)));
        }
    }
    homes.sort_by(|a, b| a.1.cmp(&b.1));
    homes.dedup_by(|a, b| a.1 == b.1);
    homes
}

#[tauri::command]
async fn set_agent_sessions(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| {
        let on = b.set_agent_sessions(on)?;
        applog::write(if on {
            "Counting agent sessions on the Shipped chart turned on in Settings"
        } else {
            "Counting agent sessions on the Shipped chart turned off in Settings"
        });
        Ok(on)
    })
    .await
}

#[tauri::command]
async fn set_commit_sessions(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| {
        let on = b.set_commit_sessions(on)?;
        applog::write(if on {
            "Matching commits to agent sessions turned on in Settings"
        } else {
            "Matching commits to agent sessions turned off in Settings"
        });
        Ok(on)
    })
    .await
}

#[tauri::command]
async fn set_backlog_sweep(b: State<'_, Bridge>, enabled: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_backlog_sweep(enabled)?)).await
}

#[tauri::command]
async fn set_lead_audit(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| Ok(b.set_lead_audit(on)?)).await
}

#[tauri::command]
async fn ai_status(b: State<'_, Bridge>) -> R<ai::Status> {
    blocking(&b, |b| Ok(ai::status(!b.config().no_ai_enabled))).await
}

#[tauri::command]
async fn set_ai_enabled(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| {
        let enabled = b.set_ai_enabled(on)?;
        applog::write(if enabled {
            "AI Enabled turned on in Settings"
        } else {
            "AI Enabled turned off in Settings"
        });
        Ok(enabled)
    })
    .await
}

/// Whether this Mac shares anonymous usage, and whether the person has still to choose.
#[tauri::command]
async fn usage_view(u: State<'_, Arc<usage::Usage>>) -> R<usage::View> {
    Ok(u.view())
}

/// The note about anonymous usage is on screen; `readable` once it was there long enough to read.
#[tauri::command]
async fn usage_noted(
    u: State<'_, Arc<usage::Usage>>,
    s: State<'_, Arc<stop::Stop>>,
    readable: bool,
) -> Result<(), String> {
    u.noted(readable, &usage::Now::read(), s.is_stopped())
}

#[tauri::command]
async fn usage_set(
    u: State<'_, Arc<usage::Usage>>,
    s: State<'_, Arc<stop::Stop>>,
    on: bool,
) -> Result<bool, String> {
    let set = u.set(on, &usage::Now::read(), s.is_stopped());
    if set.is_ok() {
        applog::write(if on {
            "Anonymous usage turned on"
        } else {
            "Anonymous usage turned off"
        });
    }
    set
}

#[tauri::command]
async fn usage_count(
    u: State<'_, Arc<usage::Usage>>,
    s: State<'_, Arc<stop::Stop>>,
    feature: usage::Feature,
) -> R<()> {
    u.count(feature, &usage::Now::read(), s.is_stopped());
    Ok(())
}

/// The window is in use. It says which agents it lists and whether someone is signed in; the
/// rest is read here.
#[tauri::command]
async fn usage_day(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    u: State<'_, Arc<usage::Usage>>,
    s: State<'_, Arc<stop::Stop>>,
    agents: usize,
    agent_kinds: std::collections::BTreeSet<usage::AgentKind>,
    signed_in: bool,
) -> R<()> {
    let (rooms, usage, stop) = (
        Arc::clone(r.inner()),
        Arc::clone(u.inner()),
        Arc::clone(s.inner()),
    );
    blocking(&b, move |b| {
        let projects = b.store().load_projects()?.unwrap_or_default();
        let people: std::collections::BTreeSet<String> = projects
            .iter()
            .flat_map(|p| rooms.members(&p.id))
            .filter(|m| m.admitted)
            .map(|m| m.id)
            .collect();
        let setup = usage::Setup {
            projects: projects.len().into(),
            agents: agents.into(),
            people: people.len().into(),
            agent_kinds: agent_kinds.into_iter().collect(),
            signed_in,
            ai: !b.config().no_ai_enabled,
        };
        usage.used(setup, &usage::Now::read(), stop.is_stopped());
        Ok(())
    })
    .await
}

/// Show the file of every event sent, in Finder.
#[tauri::command]
async fn usage_sent_show(u: State<'_, Arc<usage::Usage>>) -> R<()> {
    links::reveal(&u.sent_file()).map_err(Into::into)
}

#[tauri::command]
async fn set_builder_index(b: State<'_, Bridge>, on: bool) -> R<bool> {
    blocking(&b, move |b| {
        let on = b.set_builder_index(on, &builder_index::Keychain)?;
        applog::write(if on {
            "Builder Index report turned on in Settings"
        } else {
            "Builder Index report turned off in Settings"
        });
        Ok(on)
    })
    .await
}

/// Save the Builder Index username, and the API key into the Keychain when one is typed.
#[tauri::command]
async fn set_builder_index_account(b: State<'_, Bridge>, username: String, key: String) -> R<()> {
    blocking(&b, move |b| {
        let with_key = !key.trim().is_empty();
        b.set_builder_index_account(&username, &key, &builder_index::Keychain)?;
        applog::write(if with_key {
            "Builder Index username and API key saved in Settings"
        } else {
            "Builder Index username saved in Settings"
        });
        Ok(())
    })
    .await
}

/// Turn the Builder Index report off, delete its key from the Keychain and forget the username.
#[tauri::command]
async fn forget_builder_index(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, |b| {
        b.forget_builder_index(&builder_index::Keychain)?;
        applog::write("Builder Index turned off and its account forgotten in Settings");
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_sparkle(b: State<'_, Bridge>, id: String, on: bool) -> R<Vec<String>> {
    blocking(&b, move |b| {
        let projects = b.set_sparkle(&id, on)?;
        if !on {
            memory_store::forget_everywhere(b.store().dir(), &id);
        }
        Ok(projects)
    })
    .await
}

/// How far 1Password's setup has got, and where `.env` backups go once it's settled.
#[tauri::command]
async fn op_status(b: State<'_, Bridge>) -> R<onepassword::Status> {
    blocking(&b, |b| {
        let listed = onepassword::Op::installed(None)
            .and_then(|op| op.run(onepassword::account_list_argv()));
        Ok(onepassword::status(listed, b.config().onepassword.as_ref()))
    })
    .await
}

/// The vaults `account` can see, to pick one for backups.
#[tauri::command]
async fn op_vaults(account: String) -> R<Vec<onepassword::Vault>> {
    // one-shot: one 1Password call
    let r = tauri::async_runtime::spawn_blocking(move || {
        if !onepassword::is_id(&account) {
            return Err("that isn't a 1Password account id".to_string());
        }
        onepassword::Op::installed(Some(&account))
            .and_then(|op| op.run(onepassword::vault_list_argv()))
            .and_then(|out| onepassword::vaults(&out))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    from_room(r)
}

/// Choose (or clear) the account and vault backups go to; answers the earlier choice, so
/// Undo can put it back. Logged, without anything from a vault.
#[tauri::command]
async fn op_choose(
    b: State<'_, Bridge>,
    choice: Option<onepassword::Choice>,
) -> R<Option<onepassword::Choice>> {
    blocking(&b, move |b| {
        let choice = choice
            .map(onepassword::check_choice)
            .transpose()
            .map_err(|e| BridgeError::Invalid(e.into()))?;
        let line = match &choice {
            Some(c) => format!("1password: .env backups go to vault {:?}", c.vault.name),
            None => "1password: no vault chosen for .env backups".to_string(),
        };
        let before = b.set_onepassword(choice)?;
        applog::write(&line);
        Ok(before)
    })
    .await
}

/// A local project and the vault its `.env` backups go to, for the `env_*` commands.
fn env_setup(
    b: &KitchenBridge,
    id: &str,
) -> Result<(store::Project, onepassword::Choice), BridgeError> {
    let p = b.store().get_project(id)?;
    if !p.is_local() {
        return Err(BridgeError::Invalid(
            "Back up from the Mac that runs this project.".into(),
        ));
    }
    let choice = b.config().onepassword.ok_or_else(|| {
        BridgeError::Invalid("Choose a 1Password vault in Settings first.".into())
    })?;
    Ok((p, choice))
}

fn op_failed(e: onepassword::OpError) -> BridgeError {
    BridgeError::Failed(e.to_string())
}

/// A project's `.env` files and their backups, one row per path in the project.
#[tauri::command]
async fn env_list(b: State<'_, Bridge>, id: String) -> R<envbackup::EnvList> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let (git, found) = envfiles::scan(root, envfiles::git_path())
            .map_err(|e| BridgeError::Failed(format!("Couldn't read the project folder: {e}")))?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let saved =
            envbackup::backups(&|a| op.run(a), &choice.vault.id, &p.id).map_err(op_failed)?;
        let hash = |rel: &str| {
            envfiles::inside(root, rel)
                .and_then(|f| envfiles::sha256_file(&f))
                .ok()
        };
        Ok(envbackup::EnvList {
            rows: envbackup::rows(git, &found, &hash, &saved),
            git,
        })
    })
    .await
}

#[derive(Serialize)]
struct EnvBackedUp {
    path: String,
    outcome: envbackup::Outcome,
}

/// Back up `paths` of a project to the chosen vault; one outcome per path, each logged.
#[tauri::command]
async fn env_backup(b: State<'_, Bridge>, id: String, paths: Vec<String>) -> R<Vec<EnvBackedUp>> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let (_, found) = envfiles::scan(root, envfiles::git_path())
            .map_err(|e| BridgeError::Failed(format!("Couldn't read the project folder: {e}")))?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let run = |a| op.run(a);
        let saved = envbackup::backups(&run, &choice.vault.id, &p.id).map_err(op_failed)?;
        let t = envbackup::Target {
            root,
            project: &p.id,
            name: &p.name,
            vault: &choice.vault.id,
        };
        Ok(envbackup::once_each(paths)
            .into_iter()
            .map(|path| {
                let outcome = envbackup::back_up(&run, &t, &found, &saved, &path);
                let what = match &outcome {
                    envbackup::Outcome::Created { .. } => "backed up (new item)".to_string(),
                    envbackup::Outcome::Updated => "backed up".to_string(),
                    envbackup::Outcome::Unfinished { item: Some(id), .. } => {
                        format!("sent as new item {id}, hash not recorded")
                    }
                    envbackup::Outcome::Unfinished { .. } => "sent, hash not recorded".to_string(),
                    envbackup::Outcome::Failed { message } => format!("not backed up: {message}"),
                };
                applog::write(&format!(
                    "1password: {:?} {path:?} to vault {:?}: {what}",
                    p.name, choice.vault.name
                ));
                EnvBackedUp { path, outcome }
            })
            .collect())
    })
    .await
}

/// Undo a first backup by archiving its item, while it is still the one Yoke made.
#[tauri::command]
async fn env_undo_backup(
    b: State<'_, Bridge>,
    id: String,
    path: String,
    item: String,
    version: u64,
) -> R<()> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let r = envbackup::undo_first(&|a| op.run(a), &choice.vault.id, &p.id, &item, version);
        applog::write(&format!(
            "1password: {:?} {path:?}: undo backup: {}",
            p.name,
            match &r {
                Ok(()) => "archived in 1Password".to_string(),
                Err(e) => format!("left alone: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

/// A local project and the git restoring needs.
fn local_with_git(
    b: &KitchenBridge,
    id: &str,
) -> Result<(store::Project, &'static str), BridgeError> {
    let p = b.store().get_project(id)?;
    if !p.is_local() {
        return Err(BridgeError::Invalid(
            "Restore on the Mac that runs this project.".into(),
        ));
    }
    let git = envfiles::git_path().ok_or_else(|| {
        BridgeError::Invalid("Restoring needs git, and it isn't installed.".into())
    })?;
    Ok((p, git))
}

#[derive(Serialize)]
struct EnvRestored {
    path: String,
    outcome: envrestore::Outcome,
}

/// Restore `paths` of a project from its backups. A file here that differs is replaced only
/// with `overwrite`, and is kept beside it as `<name>.yoke-replaced`. Each outcome is logged.
#[tauri::command]
async fn env_restore(
    b: State<'_, Bridge>,
    id: String,
    paths: Vec<String>,
    overwrite: bool,
) -> R<Vec<EnvRestored>> {
    blocking(&b, move |b| {
        let (p, choice) = env_setup(b, &id)?;
        let (_, git) = local_with_git(b, &id)?;
        let op = onepassword::Op::installed(Some(&choice.account)).map_err(op_failed)?;
        let run = |a| op.run(a);
        let saved = envbackup::backups(&run, &choice.vault.id, &p.id).map_err(op_failed)?;
        let t = envrestore::Target {
            root: std::path::Path::new(&p.folder),
            git,
            vault: &choice.vault.id,
        };
        Ok(envbackup::once_each(paths)
            .into_iter()
            .map(|path| {
                let outcome = envrestore::restore(&run, &t, &saved, &path, overwrite);
                let what = match &outcome {
                    envrestore::Outcome::Restored {
                        replaced, excluded, ..
                    } => format!(
                        "restored{}{}",
                        if *replaced {
                            ", earlier file kept beside it"
                        } else {
                            ""
                        },
                        if excluded.is_empty() {
                            String::new()
                        } else {
                            format!(", added to info/exclude: {}", excluded.join(" "))
                        }
                    ),
                    envrestore::Outcome::Same => "already matched the backup".into(),
                    envrestore::Outcome::Differs => "differs, not replaced".into(),
                    envrestore::Outcome::Failed { message } => format!("not restored: {message}"),
                };
                applog::write(&format!(
                    "1password: {:?} {path:?} from vault {:?}: {what}",
                    p.name, choice.vault.name
                ));
                EnvRestored { path, outcome }
            })
            .collect())
    })
    .await
}

/// Undo a restore while the file still holds what was restored.
#[tauri::command]
async fn env_undo_restore(
    b: State<'_, Bridge>,
    id: String,
    path: String,
    sha256: String,
    replaced: bool,
    excluded: Vec<String>,
) -> R<()> {
    blocking(&b, move |b| {
        let (p, git) = local_with_git(b, &id)?;
        let root = std::path::Path::new(&p.folder);
        let r = envrestore::undo(root, git, &path, &sha256, replaced, &excluded);
        applog::write(&format!(
            "1password: {:?} {path:?}: undo restore: {}",
            p.name,
            match &r {
                Ok(()) if replaced => "earlier file put back".to_string(),
                Ok(()) => "restored file removed".to_string(),
                Err(e) => format!("left alone: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

/// Delete the copy a restore kept as `<path>.yoke-replaced`. Can't be undone; the UI asks first.
#[tauri::command]
async fn env_delete_replaced(b: State<'_, Bridge>, id: String, path: String) -> R<()> {
    blocking(&b, move |b| {
        let (p, _) = local_with_git(b, &id)?;
        let r = envrestore::delete_replaced(std::path::Path::new(&p.folder), &path);
        applog::write(&format!(
            "1password: {:?} {path:?}: delete the replaced copy: {}",
            p.name,
            match &r {
                Ok(()) => "deleted".to_string(),
                Err(e) => format!("not deleted: {e}"),
            }
        ));
        r.map_err(BridgeError::Invalid)?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_sparkle_key(key: String) -> R<()> {
    // one-shot: saves one key in the Keychain
    let r = tauri::async_runtime::spawn_blocking(move || sparkle::set_key(&key))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
    from_room(r)
}

/// The project's Library, newest first. A guest's comes from the host's app over the room.
#[tauri::command]
async fn library_list(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
) -> R<Vec<library::Shown>> {
    if g.mode_in(&id) != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(
                g.library(&id, &library_room::Ask::List {}, &[])
                    .and_then(|r| match r {
                        (library_room::Reply::Items { items }, _) => Ok(shown(items, false)),
                        _ => Err(library_room::OTHER_REPLY.into()),
                    }),
            )
        })
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        Ok(shown_here(&t, &id, project_library(b, &id)?.list()?))
    })
    .await
}

/// This Mac's items for the window, each with whether a sent message carries it.
fn shown_here(t: &Threads, id: &str, items: Vec<library::Item>) -> Vec<library::Shown> {
    let copies = items.iter().any(|i| i.copied_from.is_some());
    let mut out = shown(items, true);
    if copies {
        match t.load(id) {
            Ok(events) => library::mark_attached(&mut out, &events),
            Err(e) => eprintln!("yoke: couldn't read which Library items messages carry: {e}"),
        }
    }
    out
}

/// One item as [`shown_here`] gives it.
fn one_shown_here(t: &Threads, id: &str, item: library::Item) -> library::Shown {
    shown_here(t, id, vec![item]).remove(0)
}

/// Items for the window; see [`library::Item::shown`].
fn shown(items: Vec<library::Item>, host: bool) -> Vec<library::Shown> {
    items.into_iter().map(|i| i.shown(host)).collect()
}

/// Keep a file, pasted text, link or recording in the project's Library, under the host's name.
/// `message` names the chat row its words came from, if they did.
#[tauri::command]
async fn library_add(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    t: State<'_, Arc<Threads>>,
    id: String,
    item: library::NewItem,
    message: Option<String>,
) -> R<library::Shown> {
    // A guest's goes to the host's app, which adds it under the guest's name if their role may.
    if g.mode_in(&id) != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(
                library_room::add(item, |ask, payload| g.library(&id, ask, payload))
                    .map(|item| item.shown(false)),
            )
        })
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let by = b.host_author().name;
        let p = b.store().get_project(&id)?;
        let message = message.as_deref();
        let now = chat::now_ms();
        Ok(library::Library::add_here(b.store(), &t, &p.id, message, item, &by, now)?.shown(true))
    })
    .await
}

/// An item's saved content, for its preview.
#[tauri::command]
async fn library_content(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    item: String,
) -> R<library::Content> {
    if g.mode_in(&id) != guest::Mode::Host {
        let g = Arc::clone(g.inner());
        return blocking(&b, move |_| {
            from_room(
                match g.library(&id, &library_room::Ask::Get { item }, &[]) {
                    Err(e) => Err(e),
                    Ok((library_room::Reply::Content { mime }, bytes)) => Ok(library::Content {
                        mime,
                        data: base64::Engine::encode(
                            &base64::engine::general_purpose::STANDARD,
                            bytes,
                        ),
                    }),
                    _ => Err(library_room::OTHER_REPLY.into()),
                },
            )
        })
        .await;
    }
    blocking(&b, move |b| Ok(project_library(b, &id)?.content(&item)?)).await
}

/// A Library card's thumbnail, rendered from a saved item on its host Mac.
#[tauri::command]
async fn library_preview(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    stop: State<'_, Arc<stop::Stop>>,
    id: String,
    item: String,
    requested: bool,
) -> R<Option<String>> {
    let g = Arc::clone(g.inner());
    let stop = Arc::clone(stop.inner());
    blocking(&b, move |b| {
        let stopped = std::cell::Cell::new(false);
        let give_up = || {
            stopped.set(stopped.get() || stop.is_stopped());
            stopped.get() || !g.hosts(&id)
        };
        let preview = project_library(b, &id)
            .ok()
            .and_then(|library| library.preview(&item, requested, &give_up));
        if let Some(error) = stopped_refusal(stopped.get() || stop.is_stopped(), "library_preview")
        {
            return Err(error);
        }
        Ok(preview)
    })
    .await
}

/// Keep a file attached to message `msg` in project `id`'s thread in the project's Library,
/// under the host's name. Only a file that message lists, in a message the host sent, in a
/// project on this Mac (`library::attached_in`).
#[tauri::command]
async fn library_add_attachment(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    msg: String,
    path: String,
) -> R<library::Shown> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        // A project on another Mac names files there; this reads only this Mac's.
        if b.store().get_project(&id)?.kitchen.host != store::LOCAL {
            return Err(BridgeError::Invalid(
                "That file is on the project's own Mac. Add it from the Library page there.".into(),
            )
            .into());
        }
        let library = project_library(b, &id)?;
        let by = b.host_author().name;
        let item = library.add_attachment(&t.load(&id)?, &msg, &path, &by, chat::now_ms())?;
        Ok(one_shown_here(&t, &id, item))
    })
    .await
}

/// Keep the picture of `sketch`, one the composer just attached, in project `id`'s Library as
/// `title`, under the host's name. None when the Library already took that sketch, or takes it
/// only once its message is sent (`Threads::keep_attached_sketch`).
#[tauri::command]
async fn library_add_sketch(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    id: String,
    sketch: String,
    title: String,
) -> R<Option<library::Shown>> {
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let store = b.store();
        let path = sketch::sent_pictures(store.dir(), &[sketch])
            .pop()
            .ok_or_else(|| BridgeError::Invalid("That sketch isn't saved on this Mac.".into()))?;
        let by = b.host_author().name;
        let kept = t.keep_attached_sketch(store, &id, &path, &title, &by)?;
        Ok(kept.map(|item| item.shown(true)))
    })
    .await
}

/// Open an item's saved file in its default app on this Mac.
#[tauri::command]
async fn library_open(b: State<'_, Bridge>, id: String, item: String) -> R<()> {
    blocking(&b, move |b| {
        let path = project_library(b, &id)?.openable(&item)?;
        Ok(links::open_file(&path)?)
    })
    .await
}

/// A guest's change to the host's Library: the host's app makes it if their role may.
async fn library_change_in_room(
    b: &State<'_, Bridge>,
    g: &GuestState<'_>,
    id: String,
    ask: library_room::Ask,
    payload: Vec<u8>,
) -> R<library::Shown> {
    let g = Arc::clone(g.inner());
    blocking(b, move |_| {
        let answer = g.library(&id, &ask, &payload).map_err(|e| match &ask {
            library_room::Ask::Edit {
                labels: Some(_), ..
            } => library_room::labels_refusal(e),
            _ => e,
        });
        from_room(answer.and_then(|r| match r {
            (library_room::Reply::Changed { item }, _) => Ok(item.shown(false)),
            _ => Err(library_room::OTHER_REPLY.into()),
        }))
    })
    .await
}

/// Save a copy of an item's file in ~/Downloads and show it in Finder. Returns the copy's name.
#[tauri::command]
async fn library_download(b: State<'_, Bridge>, id: String, item: String) -> R<String> {
    blocking(&b, move |b| {
        let to = project_library(b, &id)?.download(&item, &store::home().join("Downloads"))?;
        // The copy is made either way; Finder not coming forward isn't worth an error.
        let _ = links::reveal(&to);
        Ok(to
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default())
    })
    .await
}

/// Save pictures from project `id`'s messages in ~/Downloads and show the first in Finder.
/// Returns the files' names. Only the host's window saves from the file a picture was attached
/// from, in a project on this Mac: anyone else's saves what the message holds.
#[tauri::command]
async fn picture_download(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    t: State<'_, Arc<Threads>>,
    id: String,
    pictures: Vec<library::Picture>,
) -> R<Vec<String>> {
    let host = g.mode_in(&id) == guest::Mode::Host;
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let events = if host
            && pictures.iter().any(|p| p.path.is_some())
            && b.store().get_project(&id)?.kitchen.host == store::LOCAL
        {
            t.load(&id)?
        } else {
            Vec::new()
        };
        let saved = library::save_pictures(&store::home().join("Downloads"), &pictures, &events)?;
        // The copies are made either way; Finder not coming forward isn't worth an error.
        if let Some(first) = saved.first() {
            let _ = links::reveal(first);
        }
        Ok(saved
            .iter()
            .filter_map(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .collect())
    })
    .await
}

/// Rename an item, set its labels, and for a text item replace its words. A guest's goes to the host's app.
#[tauri::command]
async fn library_edit(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    item: String,
    change: library::Edit,
) -> R<library::Shown> {
    if g.mode_in(&id) != guest::Mode::Host {
        let words = change.text.is_some();
        let payload = change.text.unwrap_or_default().into_bytes();
        let ask = library_room::Ask::Edit {
            item,
            title: change.title,
            words,
            labels: change.labels,
            expected: change.expected,
        };
        return library_change_in_room(&b, &g, id, ask, payload).await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let item = project_library(b, &id)?.edit(&item, change, &host, chat::now_ms())?;
        Ok(one_shown_here(&t, &id, item))
    })
    .await
}

/// Take an item out of the Library; its file is kept for a day so Undo can bring it back.
#[tauri::command]
async fn library_remove(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    item: String,
) -> R<library::Shown> {
    if g.mode_in(&id) != guest::Mode::Host {
        return library_change_in_room(&b, &g, id, library_room::Ask::Remove { item }, Vec::new())
            .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let host = b.host_author().name;
        let item = project_library(b, &id)?.remove(&item, &host, chat::now_ms())?;
        Ok(one_shown_here(&t, &id, item))
    })
    .await
}

/// Undo a removal or an edit.
#[tauri::command]
async fn library_restore(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
    id: String,
    item: String,
    edit: Option<library::UndoEdit>,
) -> R<library::Shown> {
    if g.mode_in(&id) != guest::Mode::Host {
        return library_change_in_room(
            &b,
            &g,
            id,
            library_room::Ask::Restore { item, edit },
            Vec::new(),
        )
        .await;
    }
    let t = Arc::clone(t.inner());
    blocking(&b, move |b| {
        let lib = project_library(b, &id)?;
        let host = b.host_author().name;
        let now = chat::now_ms();
        let item = match edit {
            Some(edit) => lib.undo_edit(&item, edit, &host, now, false)?,
            None => lib.restore(&item, &host, now)?,
        };
        Ok(one_shown_here(&t, &id, item))
    })
    .await
}

/// The Library of a project this Mac hosts.
fn project_library(b: &KitchenBridge, id: &str) -> R<library::Library> {
    let p = b.store().get_project(id)?;
    Ok(library::Library::of(b.store().dir(), &p.id)?)
}

/// Whether the host has enabled AI and Memory for this project. The Library asks locally.
#[tauri::command]
fn library_memory_available(b: State<'_, Bridge>, id: String) -> bool {
    let config = b.config();
    !config.no_ai_enabled && config.sparkle_projects.contains(&id)
}

/// Send one explicitly selected Library item's text to Sparkle using funded Memory credits.
#[tauri::command]
async fn library_make_memories(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    stop: State<'_, Arc<stop::Stop>>,
    id: String,
    item: String,
    expected_file: String,
) -> R<usize> {
    let g = Arc::clone(g.inner());
    let stop = Arc::clone(stop.inner());
    blocking(&b, move |b| {
        let available = || {
            if stop.is_stopped() {
                return Err("Everything is stopped. Resume to make memories.".into());
            }
            if !g.hosts(&id) {
                return Err("Only the owner can send Library text to Memory.".into());
            }
            let config = b.config();
            if config.no_ai_enabled {
                return Err("AI Enabled is off on this Mac.".into());
            }
            if !config.sparkle_projects.contains(&id) {
                return Err("Memory is off for this project.".into());
            }
            Ok(())
        };
        available().map_err(BridgeError::Invalid)?;
        let lib = project_library(b, &id)?;
        let (dir, who) = memory_store::current(b.store().dir()).map_err(BridgeError::Invalid)?;
        let check = || {
            available()?;
            if auth::local_user() != who {
                return Err(auth::READER_CHANGED.into());
            }
            Ok(())
        };
        let text = lib.memory_text(&item, &expected_file, &|| check().is_err());
        check().map_err(BridgeError::Invalid)?;
        let text = text?;
        let input = sparkle::LibraryInput::new(&item, &text, chat::now_ms(), &b.host_author().name)
            .map_err(BridgeError::Invalid)?;
        let seconds =
            match sparkle::library_progress(&dir, &id, &input).map_err(BridgeError::Invalid)? {
                sparkle::LibraryProgress::Upload => input.seconds(),
                sparkle::LibraryProgress::Collect => 1,
                sparkle::LibraryProgress::Complete(count) => {
                    check().map_err(BridgeError::Invalid)?;
                    return Ok(count);
                }
            };
        check().map_err(BridgeError::Invalid)?;
        let enabled = || check().is_ok();
        let funded =
            memory_credits::Funded::authorize(seconds, &enabled).map_err(BridgeError::Invalid)?;
        let hold = |change: &mut dyn FnMut() -> Result<(), String>| {
            auth::while_user(&who, &mut || {
                available()?;
                change()
            })
            .map_err(|e| e.to_string())
        };
        let result = sparkle::classify_library_held(&funded, &dir, &id, &input, &check, &hold);
        // Turning off Memory can delete the cache while a checkpoint is being written.
        if !b.config().sparkle_projects.contains(&id) {
            auth::while_user(&who, &mut || {
                if !b.config().sparkle_projects.contains(&id) {
                    sparkle::forget(&dir, &id);
                }
                Ok(())
            })
            .map_err(|e| BridgeError::Invalid(e.to_string()))?;
        }
        check().map_err(BridgeError::Invalid)?;
        Ok(result.map_err(BridgeError::Invalid)?)
    })
    .await
}

/// The project's saved memories (`bd memories`).
#[tauri::command]
async fn memories_list(b: State<'_, Bridge>, id: String) -> R<Vec<beads::SavedMemory>> {
    blocking(&b, move |b| {
        Ok(saved_last::read(b.store(), &id, || {
            beads::memories(b, &b.store().get_project(&id)?)
        })?)
    })
    .await
}

/// The project's saved memories as last read, to show while `memories_list` reads them again.
#[tauri::command]
async fn memories_last(b: State<'_, Bridge>, id: String) -> R<Option<Vec<beads::SavedMemory>>> {
    blocking(&b, move |b| Ok(saved_last::last(b.store(), &id))).await
}

/// Save a memory's text and priority in the project's beads, under the host's name; it keeps
/// the human it came from, or names the host if it had none.
#[tauri::command]
async fn memory_save(
    b: State<'_, Bridge>,
    id: String,
    provider: storage::Memories,
    key: String,
    text: String,
    priority: Option<u8>,
) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(b.store().with_memory(&id, provider, || {
            saved_last::change(b.store(), &id, || {
                beads::remember(
                    b,
                    &b.store().get_project(&id)?,
                    &key,
                    &text,
                    priority,
                    &actor,
                    chat::now_ms(),
                )
            })
        })?)
    })
    .await
}

/// Delete a saved memory under the host's name, returning it as it was for Undo.
#[tauri::command]
async fn memory_forget(
    b: State<'_, Bridge>,
    id: String,
    provider: storage::Memories,
    key: String,
) -> R<beads::SavedMemory> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(b.store().with_memory(&id, provider, || {
            saved_last::change(b.store(), &id, || {
                beads::forget(b, &b.store().get_project(&id)?, &key, &actor)
            })
        })?)
    })
    .await
}

/// Undo a delete: put the memory back as it was, unless its key was saved again since.
#[tauri::command]
async fn memory_restore(
    b: State<'_, Bridge>,
    id: String,
    provider: storage::Memories,
    memory: beads::SavedMemory,
) -> R<()> {
    blocking(&b, move |b| {
        let actor = b.host_author().name;
        Ok(b.store().with_memory(&id, provider, || {
            saved_last::change(b.store(), &id, || {
                beads::restore(b, &b.store().get_project(&id)?, &memory, &actor)
            })
        })?)
    })
    .await
}

/// Local per-kind counts across the projects currently opted in.
#[tauri::command]
async fn memory_noise(b: State<'_, Bridge>) -> R<sparkle::Noise> {
    blocking(&b, |b| {
        // The same folder Memory reads from: whoever is signed in, or the Mac's own.
        let (dir, _) = memory_store::current(b.store().dir()).map_err(BridgeError::Invalid)?;
        Ok(sparkle::noise(&dir, &b.config().sparkle_projects))
    })
    .await
}

/// The signed-in account's id, `None` signed out; an unloaded session is refused.
fn memory_me(who: &auth::LocalUser) -> Result<Option<String>, String> {
    match who {
        auth::LocalUser::Known(u) => Ok(Some(u.clone())),
        auth::LocalUser::SignedOut => Ok(None),
        auth::LocalUser::Unresolved => Err(memory_store::UNRESOLVED.into()),
    }
}

/// Accounts other than the signed-in one whose Memory is still on this Mac (one deleted
/// elsewhere, say), for Settings to offer moving it to the Trash.
#[tauri::command]
async fn memory_others(b: State<'_, Bridge>) -> R<Vec<String>> {
    blocking(&b, |b| {
        let (_, who) = memory_store::current(b.store().dir()).map_err(BridgeError::Invalid)?;
        let me = memory_me(&who).map_err(BridgeError::Invalid)?;
        Ok(memory_store::others(b.store().dir(), me.as_deref()))
    })
    .await
}

/// Move the listed accounts' Memory folders to the Trash, never the signed-in person's.
/// Held like Memory's writes, so a sign-in can't change whose folder is whose midway.
#[tauri::command]
async fn memory_trash_others(b: State<'_, Bridge>, users: Vec<String>) -> R<usize> {
    blocking(&b, move |b| {
        let store = b.store().dir().to_path_buf();
        let (_, who) = memory_store::current(&store).map_err(BridgeError::Invalid)?;
        let me = memory_me(&who).map_err(BridgeError::Invalid)?;
        let home = std::env::var("HOME")
            .map_err(|_| BridgeError::Invalid("Yoke couldn't find your Trash folder.".into()))?;
        let trash = std::path::Path::new(&home).join(".Trash");
        let mut moved = 0;
        auth::while_user(&who, &mut || {
            moved = memory_store::trash_others(
                &store,
                me.as_deref(),
                &users,
                &trash,
                limit_move::now_secs(),
            )?;
            Ok(())
        })
        .map_err(|e| BridgeError::Invalid(e.to_string()))?;
        Ok(moved)
    })
    .await
}

/// Hide or restore one found moment, with a durable human-attributed local log.
#[tauri::command]
async fn memory_feedback(
    b: State<'_, Bridge>,
    id: String,
    moment: String,
    dismissed: bool,
    expected: Option<u64>,
) -> R<Vec<moment_noise::Feedback>> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        if !b.config().sparkle_projects.contains(&id) {
            return Err(BridgeError::Invalid("Memory is off for this project.".into()).into());
        }
        let (dir, who) = memory_store::current(b.store().dir()).map_err(BridgeError::Invalid)?;
        // Held like a read's writes: a sign-out or Delete account can't clear this folder
        // while a dismiss is writing into it.
        let hold = |change: &mut dyn FnMut() -> Result<(), String>| {
            auth::while_user(&who, change).map_err(|e| e.to_string())
        };
        Ok(sparkle::feedback_held(
            &dir,
            &id,
            &moment,
            dismissed,
            expected,
            &b.host_author().name,
            &|| b.config().sparkle_projects.contains(&id),
            &hold,
        )
        .map_err(BridgeError::Invalid)?)
    })
    .await
}

/// For an admitted Owner in a project on someone else's Mac: what the host's Memory has found,
/// read from the host's app over the room. Nothing goes to Sparkle for it.
#[tauri::command]
async fn room_memory(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<sparkle::MemoryState> {
    if g.mode_in(&id) == guest::Mode::Host {
        return Err(UiError {
            kind: "invalid".into(),
            message: "This project's Memory is on this Mac.".into(),
        });
    }
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(match g.library(&id, &library_room::Ask::Memory {}, &[]) {
            Ok((library_room::Reply::Memory { moments }, _)) => Ok(sparkle::MemoryState::Ready {
                moments,
                feedback: Vec::new(),
                missing: Vec::new(),
                reading: false,
                notice: None,
                key: None,
                ask_agents: false,
                ask_transcripts: false,
                sessions_unkept: false,
            }),
            Ok(_) => Err(library_room::OTHER_REPLY.into()),
            Err(e) => Err(library_room::memory_refusal(e)),
        })
    })
    .await
}

/// The Memory view's moments for project `id`: nothing is sent unless the project is opted in.
#[tauri::command]
async fn memory_read(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<sparkle::MemoryState> {
    let t = Arc::clone(t.inner());
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        memory_read_for(b, &t, &stop, id, &auth::local_user, |seconds, enabled| {
            let funded = memory_credits::Funded::authorize(seconds, enabled);
            memory_credits::credential(funded, enabled, sparkle::key)
        })
    })
    .await
}

/// `memory_read` for whoever `signed_in` names, paid for by what `credential` gives for a number
/// of seconds while the check it is handed allows it. Every way out of the read passes the one
/// check at the end, so finds kept for someone who has left are never shown to who came next.
fn memory_read_for(
    b: &KitchenBridge,
    t: &Threads,
    stop: &stop::Stop,
    id: String,
    signed_in: &dyn Fn() -> auth::LocalUser,
    credential: impl for<'a> FnOnce(
        u64,
        &'a dyn Fn() -> bool,
    ) -> Result<memory_credits::Credential<'a>, String>,
) -> R<sparkle::MemoryState> {
    if !b.config().sparkle_projects.contains(&id) {
        return Ok(sparkle::MemoryState::Off);
    }
    // Whose cache this read uses, from what this Mac already knows: picking the folder
    // never refreshes a token.
    let (dir, who) = match memory_store::current_for(b.store().dir(), signed_in()) {
        Ok(found) => found,
        Err(message) => return Ok(sparkle::MemoryState::Error { message }),
    };
    let read = || -> R<sparkle::MemoryState> {
        let config = b.config();
        if config.no_ai_enabled {
            let mut state = sparkle::paused(&dir, &id, "AI Enabled is off on this Mac.");
            if let sparkle::MemoryState::Ready {
                ask_agents,
                ask_transcripts,
                ..
            } = &mut state
            {
                *ask_agents = config.sparkle_agents_pending(&id);
                *ask_transcripts = b.sparkle_transcripts_pending(&id);
            }
            return Ok(state);
        }
        let p = b.store().get_project(&id)?;
        let (events, ask_agents) = config.sparkle_events(&id, t.load(&id)?);
        // A sign-out or account change mid-read must not write into, or delete from, the
        // folder it left; the identity is held steady while each change is made.
        let hold = |change: &mut dyn FnMut() -> Result<(), String>| {
            auth::while_user(&who, change).map_err(|e| e.to_string())
        };
        let now = chat::now_ms();
        // The swarm is named by its runtime id once, from this one copy of the project, before
        // any lock and only when the host allowed sessions. Its screens are then read by that id
        // alone, and each check compares it with the saved marks, so a mark saved during the
        // read still holds and a move or a reused name can't swap the swarm that is read.
        let read = if config.sparkle_transcripts_chosen(&id) {
            b.memory_swarm(&p)
        } else {
            None
        };
        let swarm: Vec<String> = read.iter().map(|(swarm, _)| swarm.clone()).collect();
        let allowed = || b.config().sparkle_transcripts_allowed(&id, &swarm);
        let (events, unkept) = match &read {
            Some((swarm, pinned)) => {
                memory_events(&id, events, &dir, now, &hold, &|| b.config(), swarm, || {
                    screens_of(b, pinned, now, &|| stop.is_stopped())
                })
            }
            None => (events, false),
        };
        let ask_transcripts = b.sparkle_transcripts_pending(&id);
        let host = b.host_author().name;
        let asking = |state| memory_asking(state, ask_agents, ask_transcripts, unkept);
        let Some(seconds) = sparkle::needed_seconds(&dir, &id, &events, &host) else {
            return Ok(asking(sparkle::cached(&dir, &id)));
        };
        let enabled = || {
            let config = b.config();
            !config.no_ai_enabled && config.sparkle_projects.contains(&id)
        };
        let credential = match credential(seconds, &enabled) {
            Ok(credential) => credential,
            Err(message) => return Ok(asking(sparkle::paused(&dir, &id, &message))),
        };
        let key = matches!(credential, memory_credits::Credential::Own(_)).then_some("own");
        let state = memory_read_in(
            credential.api(),
            &|| credential.missing(),
            key,
            &dir,
            &id,
            &p.name,
            &events,
            &host,
            sparkle::WAIT,
            &|| b.config().sparkle_projects.contains(&id),
            &allowed,
            &hold,
        );
        Ok(asking(state))
    };
    let state = read()?;
    // What was kept for someone who is no longer signed in is never shown.
    if signed_in() != who {
        return Ok(sparkle::MemoryState::Error {
            message: auth::READER_CHANGED.into(),
        });
    }
    // Read again here, so a message deleted while Sparkle was being read counts too.
    Ok(state.without(&chat::deleted_messages(&t.load(&id)?)))
}

/// `state` with what the host is still to allow, and whether the agents' sessions couldn't be kept.
fn memory_asking(
    mut state: sparkle::MemoryState,
    agents: bool,
    transcripts: bool,
    unkept: bool,
) -> sparkle::MemoryState {
    if let sparkle::MemoryState::Ready {
        ask_agents,
        ask_transcripts,
        sessions_unkept,
        ..
    } = &mut state
    {
        *ask_agents = agents;
        *ask_transcripts = transcripts;
        *sessions_unkept = unkept;
    }
    state
}

/// The events Memory reads for `id`: `events`, plus the agents' terminal sessions of swarm
/// `swarm` (a runtime id) only when its host allowed them and that swarm's lead was never handed
/// the host's iMessage (`sparkle_transcripts_allowed`, asked of the live config `config` reads).
/// Only then, and at most once a minute (`transcripts::due`), are the screens read (`screens`,
/// from that swarm)
/// and taken into the transcript log, while `hold` keeps the signed-in person steady and only if
/// the config still allows them then; the log's chunks from that swarm are added in time order,
/// only if it still allows them after that. True beside them when the host
/// allowed the sessions but their log can't be read or written, so none are kept.
#[allow(clippy::too_many_arguments)]
fn memory_events(
    id: &str,
    mut events: Vec<chat::Event>,
    dir: &std::path::Path,
    now: u64,
    hold: sparkle::Holder,
    config: &dyn Fn() -> store::Config,
    swarm: &str,
    screens: impl FnOnce() -> Result<Vec<(String, Vec<String>)>, String>,
) -> (Vec<chat::Event>, bool) {
    let swarm_ids = [swarm.to_string()];
    let allowed = || config().sparkle_transcripts_allowed(id, &swarm_ids);
    if !allowed() {
        return (events, false);
    }
    let due = transcripts::due(dir, id, now);
    let mut unkept = due.is_err();
    if due == Ok(true) {
        // A read that fails counts too, so an unreachable swarm isn't asked on every open.
        let (read, failed) = match screens() {
            Ok(screens) => (screens, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        let mut read = Some(read);
        let kept = hold(&mut || {
            let screens = read.take().unwrap_or_default();
            // An untick during the read (seconds) already deleted the log: don't write it back.
            // Best effort: one landing between this check and the write still loses that race.
            if !allowed() {
                return Ok(());
            }
            // `capture` tells the app log why.
            unkept = transcripts::capture(dir, id, swarm, screens, now).is_err();
            Ok(())
        });
        if let Some(e) = failed.or(kept.err()) {
            applog::write(&format!(
                "Memory: agents' sessions for {id} weren't read: {e}"
            ));
        }
    }
    // A mark that landed during the read keeps the log, but none of it goes.
    if !allowed() {
        return (events, false);
    }
    events.extend(transcripts::events(dir, id, swarm));
    events.sort_by_key(chat::Event::at);
    (events, unkept)
}

/// After this long, one Memory read starts no more screen reads; the rest wait for the next.
/// A read already under way can take the bridge's own call limit.
const SCREENS_FOR: std::time::Duration = std::time::Duration::from_secs(10);

/// Each of the project's agents and its whole screen, one after another, starting none after
/// `SCREENS_FOR` or once everything is stopped; one not reached is left for the next read.
/// Each minute starts at a different agent, so slow ones early in the list can't keep the rest
/// from ever being read.
fn screens_of(
    b: &KitchenBridge,
    p: &store::Project,
    now: u64,
    stopped: &dyn Fn() -> bool,
) -> Result<Vec<(String, Vec<String>)>, String> {
    let until = std::time::Instant::now() + SCREENS_FOR;
    let mut agents = b.status(p).map_err(|e| e.to_string())?.agents;
    if !agents.is_empty() {
        let start = (now / transcripts::MIN_GAP_MS) as usize % agents.len();
        agents.rotate_left(start);
    }
    Ok(agents
        .iter()
        .take_while(|_| std::time::Instant::now() < until && !stopped())
        .filter_map(|a| {
            agents::peek(b, p, &a.name, true)
                .ok()
                .map(|screen| (a.name.clone(), screen.lines))
        })
        .collect())
}

/// The host's one-time yes to sending a ticked project's agents' conversations to Sparkle.
#[tauri::command]
async fn allow_memory_agents(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        if !b.allow_sparkle_agents(&id)? {
            return Err(BridgeError::Invalid("Memory is off for this project.".into()).into());
        }
        applog::write(&format!(
            "Agents' conversations and terminal-session transcripts allowed to go to Sparkle for project {id}"
        ));
        Ok(())
    })
    .await
}

/// One Memory read through `api`, kept in `dir` (the reader's own cache folder) with every
/// change to it made through `hold`. `key` is `"own"` when `api` uses the person's own key.
/// `sessions` says, just before lines go, whether the agents' terminal sessions still may.
#[allow(clippy::too_many_arguments)]
fn memory_read_in(
    api: &dyn sparkle::Api,
    missing: &dyn Fn() -> Vec<String>,
    key: Option<&'static str>,
    dir: &std::path::Path,
    id: &str,
    name: &str,
    events: &[Event],
    host: &str,
    wait: std::time::Duration,
    still_on: sparkle::StillOn,
    sessions: sparkle::StillOn,
    hold: sparkle::Holder,
) -> sparkle::MemoryState {
    match sparkle::read_held(
        api, dir, id, name, events, host, wait, still_on, sessions, hold,
    ) {
        Ok(sparkle::Read {
            moments,
            reading,
            feedback,
        }) => {
            // A kind with nothing found may be one Sparkle can't find: it builds in none of the
            // catalog's. Asked until each has a find; a check that fails, or a list it can't
            // read whole, says nothing rather than guess.
            let found = |k: &String| moments.iter().any(|m| m.kind == *k);
            let missing = if sparkle::CUSTOM_KINDS.iter().all(found) {
                Vec::new()
            } else {
                missing()
            };
            sparkle::MemoryState::Ready {
                feedback,
                moments,
                missing,
                reading,
                notice: None,
                key,
                ask_agents: false,
                ask_transcripts: false,
                sessions_unkept: false,
            }
        }
        Err(message) => sparkle::paused(dir, id, &message),
    }
}

#[tauri::command]
async fn set_bot_alias(b: State<'_, Bridge>, alias: String, chat: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::set_alias(b.store(), &alias, &chat)?)).await
}

#[tauri::command]
async fn rename_bot_alias(b: State<'_, Bridge>, from: String, to: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::rename_alias(b.store(), &from, &to)?)).await
}

#[tauri::command]
async fn list_plow_chats(b: State<'_, Bridge>) -> R<bots::ChatList> {
    blocking(&b, |b| Ok(bots::chat_list(b)?)).await
}

#[tauri::command]
async fn start_plow_chat(b: State<'_, Bridge>, handle: String, text: String) -> R<bots::Started> {
    blocking(&b, move |b| Ok(bots::start_chat(b, &handle, &text)?)).await
}

#[tauri::command]
async fn remove_bot_alias(b: State<'_, Bridge>, alias: String) -> R<bots::BotSettings> {
    blocking(&b, move |b| Ok(bots::remove_alias(b.store(), &alias)?)).await
}

#[tauri::command]
async fn set_plow_home(b: State<'_, Bridge>, path: Option<String>) -> R<bots::BotSettings> {
    blocking(&b, move |b| {
        Ok(bots::set_plow_home(b.store(), path.as_deref())?)
    })
    .await
}

#[tauri::command]
async fn accounts_list(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<Vec<spend::Listed>> {
    let stopped = s.is_stopped();
    blocking(&b, move |b| {
        let usage = b.cook_usage();
        // Before the list, so a new sign-in's card already says its projects are trusted.
        if !stopped {
            accounts::trust_folders(b.store(), &local_folders(b).unwrap_or_default());
        }
        let views = accounts::list(b.store(), &usage)?;
        let views = accounts::check_sign_ins(b.store(), views, !stopped)?;
        Ok(spend::annotate(views, stopped))
    })
    .await
}

/// The limits of project `id`'s Codex agents on another Mac, by agent; none for this Mac's own.
#[tauri::command]
async fn codex_limits(
    b: State<'_, Bridge>,
    id: String,
) -> R<std::collections::BTreeMap<String, accounts::Meter>> {
    blocking(&b, move |b| {
        Ok(remote_limits::codex(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// Make the account's folder and start its CLI login in Terminal.
#[tauri::command]
async fn account_add(
    b: State<'_, Bridge>,
    provider: String,
    label: String,
) -> R<accounts::Account> {
    blocking(&b, move |b| {
        Ok(accounts::add_with(
            b.store(),
            &provider,
            &label,
            accounts::open_terminal,
        )?)
    })
    .await
}

/// Start an account's CLI login again, in its own folder, in Terminal.
#[tauri::command]
async fn account_sign_in_again(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(accounts::sign_in_again_with(
            b.store(),
            &id,
            accounts::open_terminal,
        )?)
    })
    .await
}

#[tauri::command]
async fn account_remove(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::remove(b.store(), &id)?)).await
}

/// Settings → Accounts' Stop using token: back to the account's folder login.
#[tauri::command]
async fn account_stop_token(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        accounts::stop_token(b.store(), &id)?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn account_meter_on(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::meter_on(b.store(), &id)?)).await
}

/// Add agent: sign in to a new Claude or Codex subscription, with the CLI's own sign-in.
#[tauri::command]
async fn account_signin_start(
    b: State<'_, Bridge>,
    provider: String,
    account: Option<String>,
) -> R<account_signin::Signin> {
    blocking(&b, move |b| {
        let path = b.local_search_path()?;
        Ok(account_signin::start(
            b.store(),
            &provider,
            &path,
            account.as_deref(),
        )?)
    })
    .await
}

#[tauri::command]
async fn account_signin_poll(b: State<'_, Bridge>) -> R<account_signin::Signin> {
    blocking(&b, |b| Ok(account_signin::poll(b.store())?)).await
}

/// The code a sign-in page showed, for Claude's sign-in to finish.
#[tauri::command]
async fn account_signin_code(b: State<'_, Bridge>, code: String) -> R<()> {
    blocking(&b, move |_| Ok(account_signin::code(&code)?)).await
}

/// The name of a signed-in account whose email Yoke couldn't read.
#[tauri::command]
async fn account_signin_name(b: State<'_, Bridge>, label: String) -> R<account_signin::Signin> {
    blocking(&b, move |b| Ok(account_signin::name(b.store(), &label)?)).await
}

#[tauri::command]
async fn account_signin_cancel(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, |_| {
        account_signin::cancel();
        Ok(())
    })
    .await
}

/// Settings → Accounts: the person's other Macs, and how many Claude logins each has.
#[tauri::command]
async fn remote_logins(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
) -> R<Vec<remote_signin::MacLogins>> {
    let s = Arc::clone(&s);
    blocking(&b, move |b| Ok(remote_signin::list(b, &s)?)).await
}

/// Settings → Accounts: sign in to another Claude login on one of the person's other Macs.
#[tauri::command]
async fn remote_signin_start(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    r: State<'_, Arc<remote_signin::RemoteSignins>>,
    host: String,
) -> R<remote_signin::Signin> {
    let (own, s, r) = (Arc::clone(b.inner()), Arc::clone(&s), Arc::clone(&r));
    blocking(&b, move |b| {
        Ok(r.start(own, s, owners::current(b), &host)?)
    })
    .await
}

#[tauri::command]
async fn remote_signin_poll(
    b: State<'_, Bridge>,
    r: State<'_, Arc<remote_signin::RemoteSignins>>,
) -> R<remote_signin::Signin> {
    let r = Arc::clone(&r);
    blocking(&b, move |_| Ok(r.poll())).await
}

/// The code the sign-in page showed, for Claude on that Mac to finish.
#[tauri::command]
async fn remote_signin_code(
    b: State<'_, Bridge>,
    r: State<'_, Arc<remote_signin::RemoteSignins>>,
    code: String,
) -> R<()> {
    let r = Arc::clone(&r);
    blocking(&b, move |_| Ok(r.code(&code)?)).await
}

#[tauri::command]
async fn remote_signin_cancel(r: State<'_, Arc<remote_signin::RemoteSignins>>) -> R<()> {
    r.cancel();
    Ok(())
}

/// Take away a Claude login Yoke signed in on another Mac, unless an agent there is on it.
#[tauri::command]
async fn remote_login_remove(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    host: String,
    id: String,
) -> R<()> {
    let s = Arc::clone(&s);
    blocking(&b, move |b| Ok(remote_signin::remove(b, &s, &host, &id)?)).await
}

/// Give an account a new name.
#[tauri::command]
async fn account_rename(b: State<'_, Bridge>, id: String, label: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::rename(b.store(), &id, &label)?)).await
}

/// Take the email an account's folder logs in as now as the expected one.
#[tauri::command]
async fn account_accept(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::accept(b.store(), &id)?)).await
}

/// Every project folder on this Mac.
fn local_folders(b: &KitchenBridge) -> std::io::Result<Vec<String>> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    Ok(projects
        .into_iter()
        .filter(|p| p.is_local())
        .map(|p| p.folder)
        .collect())
}

/// Whether the sign-in running in Terminal has finished; asked each second while Settings waits.
#[tauri::command]
async fn account_pending_done(b: State<'_, Bridge>, s: State<'_, Arc<stop::Stop>>) -> R<bool> {
    // While everything is stopped no `claude` is started to ask.
    if s.is_stopped() {
        return Ok(false);
    }
    blocking(&b, |b| Ok(accounts::pending_done(b.store())?)).await
}

/// Trust every project folder on this Mac in a Claude login's config, or take Yoke's trust back.
#[tauri::command]
async fn account_trust(b: State<'_, Bridge>, id: String, allow: bool) -> R<()> {
    blocking(&b, move |b| {
        let folders = local_folders(b)?;
        Ok(accounts::set_trust(b.store(), &id, allow, &folders)?)
    })
    .await
}

/// Keep an account that looks like a duplicate of another.
#[tauri::command]
async fn account_keep_duplicate(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| Ok(accounts::keep_duplicate(b.store(), &id)?)).await
}

#[tauri::command]
async fn set_tool_path(
    b: State<'_, Bridge>,
    tool: String,
    path: Option<String>,
) -> R<store::ToolPaths> {
    blocking(&b, move |b| Ok(b.set_tool(&tool, path.as_deref())?)).await
}

#[tauri::command]
async fn bot_send(b: State<'_, Bridge>, alias: String, text: String) -> R<bots::BotSent> {
    blocking(&b, move |b| {
        let (plow, chat) = bots::for_alias(b, &alias)?;
        Ok(plow.send(&chat, &text)?)
    })
    .await
}

#[tauri::command]
async fn bot_poll(
    b: State<'_, Bridge>,
    alias: String,
    after: Vec<String>,
) -> R<Vec<bots::BotMessage>> {
    blocking(&b, move |b| {
        let (plow, chat) = bots::for_alias(b, &alias)?;
        Ok(plow.replies(&chat, &after)?)
    })
    .await
}

/// The read-aloud default voice and speed (`voices.json`).
#[tauri::command]
async fn voices_get(b: State<'_, Bridge>) -> R<voices::Voices> {
    blocking(&b, |b| Ok(voices::load(b.store())?)).await
}

#[tauri::command]
async fn voices_set(b: State<'_, Bridge>, change: voices::Change) -> R<voices::Voices> {
    blocking(&b, move |b| Ok(voices::set(b.store(), change)?)).await
}

#[tauri::command]
async fn agent_aliases(b: State<'_, Bridge>) -> R<agents::Aliases> {
    blocking(&b, |b| Ok(agents::load_aliases(b.store())?)).await
}

#[tauri::command]
async fn set_agent_alias(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    alias: String,
) -> R<agents::Aliases> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        Ok(agents::rename(b, &p, &cook, &alias)?)
    })
    .await
}

/// The sessions from outside the swarm that are connected to a project.
#[tauri::command]
async fn session_members(b: State<'_, Bridge>, id: String) -> R<Vec<session_members::Session>> {
    blocking(&b, move |b| Ok(session_members::list(b.store(), &id)?)).await
}

/// The command that starts session `name` of `project` as a stdio MCP server on this Mac. The
/// helper ships beside the running executable, including in a moved app bundle; for a project on
/// another Mac it runs there, over ssh, or straight from a session `there`, on that Mac.
#[tauri::command]
async fn session_launch(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    project: String,
    name: String,
    there: Option<bool>,
) -> R<String> {
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let p = b.store().get_project(&project)?;
        // Only a project here runs the helper beside this executable.
        let helper = if p.kitchen.host == store::LOCAL {
            std::env::current_exe()?
                .with_file_name("yoke-session")
                .into_os_string()
                .into_string()
                .map_err(|_| failed("Yoke’s session helper path isn't valid text.".into()))?
        } else {
            String::new()
        };
        Ok(session_members::launch(
            b,
            &p,
            &name,
            &helper,
            s.is_stopped(),
            there.unwrap_or(false),
        )?)
    })
    .await
}

/// Connect the session `name` to a project, as the host. Returns the project's sessions.
#[tauri::command]
async fn session_connect(
    b: State<'_, Bridge>,
    id: String,
    name: String,
) -> R<Vec<session_members::Session>> {
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        session_members::connect(b, &project, &name, &b.host_author().name)?;
        Ok(session_members::list(b.store(), &id)?)
    })
    .await
}

/// Disconnect the session `name` from a project, as the host. Returns the ones left.
#[tauri::command]
async fn session_disconnect(
    b: State<'_, Bridge>,
    id: String,
    name: String,
) -> R<Vec<session_members::Session>> {
    blocking(&b, move |b| {
        session_members::disconnect(b.store(), &id, &name, &b.host_author().name)?;
        Ok(session_members::list(b.store(), &id)?)
    })
    .await
}

/// A cook's screen: `kitchen peek` (`full`: with its scrollback).
#[tauri::command]
async fn agent_peek(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    full: bool,
) -> R<agents::Screen> {
    blocking(&b, move |b| {
        Ok(agents::peek(b, &b.store().get_project(&id)?, &cook, full)?)
    })
    .await
}

/// Each agent's newest progress picture; `have` is the stamps the window already holds.
#[tauri::command]
async fn progress_pictures(
    b: State<'_, Bridge>,
    id: String,
    have: std::collections::BTreeMap<String, String>,
) -> R<Vec<progress_pictures::Picture>> {
    blocking(&b, move |b| {
        Ok(progress_pictures::latest(
            b,
            &b.store().get_project(&id)?,
            &have,
            None,
        )?)
    })
    .await
}

/// For an admitted Owner in a project on someone else's Mac: the newest picture of each of its
/// agents, read from the host's app over the room.
#[tauri::command]
async fn room_pictures(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    have: std::collections::BTreeMap<String, String>,
) -> R<Vec<progress_pictures::Picture>> {
    if g.mode_in(&id) == guest::Mode::Host {
        return Err(UiError {
            kind: "invalid".into(),
            message: "This project's agents are on this Mac.".into(),
        });
    }
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        from_room(
            match g.library(&id, &library_room::Ask::Pictures { have }, &[]) {
                Ok((library_room::Reply::Pictures {}, sent)) => progress_pictures::from_host(&sent)
                    .ok_or_else(|| library_room::OTHER_REPLY.into()),
                Ok(_) => Err(library_room::OTHER_REPLY.into()),
                Err(e) => Err(library_room::pictures_refusal(e)),
            },
        )
    })
    .await
}

/// This window has project `id` in front of the person using it: noted here for one this Mac
/// hosts and shares, else told to the host's app.
#[tauri::command]
async fn check_in(r: RoomsState<'_>, g: GuestState<'_>, id: String) -> R<()> {
    let g = Arc::clone(g.inner());
    on_rooms(r, move |r| {
        if g.mode_in(&id) != guest::Mode::Host {
            return g
                .library(&id, &library_room::Ask::CheckIn {}, &[])
                .map(drop);
        }
        if r.view(&id).is_none() {
            return Ok(());
        }
        r.with(&id, |h, _, _| {
            h.host_checked_in(chat::now_ms());
            (Ok(()), Vec::new())
        })
    })
    .await
}

/// How long ago each person in shared project `id` checked in; none for a project that isn't shared.
#[tauri::command]
async fn check_ins(
    r: RoomsState<'_>,
    g: GuestState<'_>,
    id: String,
) -> R<Option<room::CheckInAges>> {
    let g = Arc::clone(g.inner());
    on_rooms(r, move |r| {
        if g.mode_in(&id) != guest::Mode::Host {
            return match g.library(&id, &library_room::Ask::CheckIns {}, &[])? {
                (library_room::Reply::CheckIns { ages }, _) => Ok(Some(ages)),
                _ => Err(library_room::OTHER_REPLY.into()),
            };
        }
        if r.view(&id).is_none() {
            return Ok(None);
        }
        r.with(&id, |h, _, _| {
            (Ok(Some(h.check_in_ages(chat::now_ms()))), Vec::new())
        })
    })
    .await
}

#[tauri::command]
async fn agent_brief(b: State<'_, Bridge>, id: String) -> R<agents::Brief> {
    blocking(&b, move |b| {
        Ok(agents::brief(b, &b.store().get_project(&id)?)?)
    })
    .await
}

// ---- Rooms (multiplayer): the host's side. Guests never reach these. ----

type RoomsState<'a> = State<'a, Arc<rooms::Rooms>>;

async fn on_rooms<T: Send + 'static>(
    r: RoomsState<'_>,
    f: impl FnOnce(&rooms::Rooms) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let r = Arc::clone(r.inner());
    // one-shot: one room call for the window
    tauri::async_runtime::spawn_blocking(move || f(&r))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            // Both block a new room until the host forgets the saved one.
            kind: if message == rooms::UNREADABLE || message == rooms::UNTRUSTED {
                "unreadable_room"
            } else {
                sharing_error_kind(&message)
            }
            .into(),
            message,
        })
}

/// Run `f` on this Mac's copy of project `id`'s direct messages and the signed-in person's member
/// id there once the relay has named it: the host's own room, or a project this Mac joined.
fn with_dms<T>(
    g: &guest::Guest,
    r: &rooms::Rooms,
    id: &str,
    f: impl FnOnce(&dm::Store, Option<&str>) -> T,
) -> Result<T, String> {
    if g.hosts(id) {
        let (store, me) = r.dms(id).ok_or("This project isn't shared with anyone.")?;
        Ok(f(&store, me.as_deref()))
    } else {
        g.with_dms(id, |store, me| f(store, Some(me)))
    }
}

async fn on_dms<T: Send + 'static>(
    g: GuestState<'_>,
    r: RoomsState<'_>,
    f: impl FnOnce(&guest::Guest, &rooms::Rooms) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let (g, r) = (Arc::clone(g.inner()), Arc::clone(r.inner()));
    // one-shot: one direct-message call for the window
    tauri::async_runtime::spawn_blocking(move || f(&g, &r))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            kind: "invalid".into(),
            message,
        })
}

#[derive(Serialize)]
struct DmList {
    /// Who this person is in the project; None until the relay has said, for the host.
    me: Option<String>,
    conversations: Vec<dm::Conversation>,
}

#[derive(Serialize)]
struct DmThread {
    me: Option<String>,
    messages: Vec<dm::Shown>,
}

/// Every direct-message conversation this person has in project `id`, newest first. A project
/// with no one to write to here is refused as `invalid`; a read of this Mac's files that failed
/// is `failed`, so the window keeps what it last read.
#[tauri::command]
async fn dm_conversations(g: GuestState<'_>, r: RoomsState<'_>, id: String) -> R<DmList> {
    on_dms(g, r, move |g, r| {
        with_dms(g, r, &id, |store, me| {
            let conversations = match me {
                Some(me) => store.conversations(me).map_err(|e| e.to_string())?,
                None => Vec::new(),
            };
            Ok(DmList {
                me: me.map(str::to_string),
                conversations,
            })
        })
    })
    .await?
    .map_err(|message| UiError {
        kind: "failed".into(),
        message,
    })
}

/// This person's direct messages with `with` in project `id`, oldest first. Those in `have` come
/// without their pictures, which the window already holds.
#[tauri::command]
async fn dm_conversation(
    g: GuestState<'_>,
    r: RoomsState<'_>,
    id: String,
    with: String,
    have: Vec<String>,
) -> R<DmThread> {
    on_dms(g, r, move |g, r| {
        with_dms(g, r, &id, |store, me| {
            let messages = match me {
                Some(me) => store
                    .conversation_beyond(me, &with, &have)
                    .map_err(|e| e.to_string())?,
                None => Vec::new(),
            };
            Ok(DmThread {
                me: me.map(str::to_string),
                messages,
            })
        })?
    })
    .await
}

/// This person has read their conversation with `with` up to `at`: the `when` of the newest
/// message they saw, by this Mac's clock.
#[tauri::command]
async fn dm_read(g: GuestState<'_>, r: RoomsState<'_>, id: String, with: String, at: u64) -> R<()> {
    on_dms(g, r, move |g, r| {
        with_dms(g, r, &id, |store, _| store.mark_read(&with, at))?.map_err(|e| e.to_string())
    })
    .await
}

/// Send `text`, with `picture` (a data URL) if given, from this person directly to `to` in project `id`. It goes sealed through the
/// project's relay to that person's Mac alone; a sent one can't be recalled.
#[tauri::command]
async fn dm_send(
    g: GuestState<'_>,
    r: RoomsState<'_>,
    id: String,
    to: String,
    text: String,
    picture: Option<String>,
) -> R<()> {
    on_dms(g, r, move |g, r| {
        if g.hosts(&id) {
            r.dm_send(&id, &to, &text, picture)
        } else {
            g.dm_send(&id, &to, &text, picture)
        }
    })
    .await
}

/// Send this person's message `message` to `to` in project `id` again, for one the other Mac
/// hasn't said it has. It keeps it once either way.
#[tauri::command]
async fn dm_resend(
    g: GuestState<'_>,
    r: RoomsState<'_>,
    id: String,
    to: String,
    message: String,
) -> R<()> {
    on_dms(g, r, move |g, r| {
        if g.hosts(&id) {
            r.dm_again(&id, &to, &message)
        } else {
            g.dm_again(&id, &to, &message)
        }
    })
    .await
}

/// Delete this Mac's copy of the conversation with `with` in project `id`; the other person's
/// copy stays on their Mac. It is kept a day for `dm_unforget`.
#[tauri::command]
async fn dm_forget(g: GuestState<'_>, r: RoomsState<'_>, id: String, with: String) -> R<()> {
    on_dms(g, r, move |g, r| {
        match with_dms(g, r, &id, |store, _| store.forget(&with, chat::now_ms()))? {
            Ok(true) => Ok(()),
            Ok(false) => Err(dm::NOTHING_TO_DELETE.into()),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
}

/// Undo: bring back the conversation with `with` deleted from this Mac within the day. False
/// when there is nothing left to bring back.
#[tauri::command]
async fn dm_unforget(g: GuestState<'_>, r: RoomsState<'_>, id: String, with: String) -> R<bool> {
    on_dms(g, r, move |g, r| {
        with_dms(g, r, &id, |store, _| store.unforget(&with, chat::now_ms()))?
            .map_err(|e| e.to_string())
    })
    .await
}

/// The notes `expected_user` writes to themselves, refused once someone else is signed in: two
/// people sharing this Mac never read each other's.
async fn on_self_dms<T: Send + 'static>(
    b: State<'_, Bridge>,
    expected_user: String,
    f: impl FnOnce(&dm::Store, &str) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let dir = b.store().dir().to_path_buf();
    on_auth(move || {
        auth::is_signed_in(&expected_user)?;
        f(&dm::Store::to_self(&dir), &expected_user).map_err(auth::AuthError::Account)
    })
    .await
}

/// The person's notes to themselves on this Mac, oldest first.
#[tauri::command]
async fn self_dm_list(b: State<'_, Bridge>, expected_user: String) -> R<Vec<dm::Shown>> {
    on_self_dms(b, expected_user, |s, me| {
        s.conversation(me, me).map_err(|e| e.to_string())
    })
    .await
}

/// Keep `text` as a note to themselves. It stays on this Mac; nothing is sent.
#[tauri::command]
async fn self_dm_add(b: State<'_, Bridge>, expected_user: String, text: String) -> R<()> {
    on_self_dms(b, expected_user, move |s, me| {
        s.keep_note(me, &text, chat::now_ms())
    })
    .await
}

/// Delete the person's notes to themselves, kept a day for `self_dm_undelete`.
#[tauri::command]
async fn self_dm_delete(b: State<'_, Bridge>, expected_user: String) -> R<()> {
    on_self_dms(b, expected_user, |s, me| {
        match s.forget(me, chat::now_ms()) {
            Ok(true) => Ok(()),
            Ok(false) => Err("There are no notes to delete.".into()),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
}

/// Undo: bring back the notes deleted within the day. False when there is nothing left to bring back.
#[tauri::command]
async fn self_dm_undelete(b: State<'_, Bridge>, expected_user: String) -> R<bool> {
    on_self_dms(b, expected_user, |s, me| {
        s.unforget(me, chat::now_ms()).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn room_view(r: RoomsState<'_>, id: String) -> R<Option<rooms::RoomView>> {
    on_rooms(r, move |r| Ok(r.view(&id))).await
}

/// Canvas parts and the newest cursors from the room's guests since the last call.
#[tauri::command]
async fn room_canvas_take(r: RoomsState<'_>, id: String) -> R<room::HostTake> {
    on_rooms(r, move |r| {
        r.with(&id, |h, sous, _| {
            let (take, settled) = h.offer_canvas(sous);
            (Ok(take), settled)
        })
    })
    .await
}

/// The host's window took the snapshot for a guest's Send to agents: freeze it as that
/// guest, then ticket it to the Concierge as them, with the guest preamble.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn room_canvas_send_for(
    b: State<'_, Bridge>,
    r: RoomsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    member: String,
    ask: String,
    scene: String,
    png: Option<String>,
    brief: String,
) -> R<()> {
    // First, as the ticket is tried only once: at launch and at Resume the window can come before
    // the project's kitchen is up again.
    let (bridge, stop, project) = (Arc::clone(b.inner()), Arc::clone(s.inner()), id.clone());
    let up = blocking(&b, move |b| {
        let project = b.store().get_project(&project)?;
        Ok(kitchen_revive::wait_until_up(&bridge, &stop, &project))
    })
    .await?;
    if let Some(refused) = stopped_refusal(!up, "room_canvas_send_for") {
        return Err(refused);
    }
    let rooms = Arc::clone(r.inner());
    let asked = from_room(rooms.with(&id, |h, _, _| (h.asked(&member, &ask), Vec::new())))?;
    let project = id.clone();
    // Any failure is the guest's answer too, so their Send never waits on nothing.
    let sent = blocking(&b, move |b| {
        let freeze = || {
            let png = decode_png(png)?;
            canvas::send(
                b,
                &b.store().get_project(&project)?,
                &asked.bead,
                &asked.canvas,
                &scene,
                png.as_deref(),
                &brief,
                &asked.name,
                chat::now_ms(),
            )
            .map(|dir| (dir, png.is_some()))
        };
        Ok(freeze().map_err(|e: BridgeError| e.to_string()))
    })
    .await?;
    on_rooms(r, move |r| {
        r.with(&id, |h, sous, _| {
            let (frames, result) = h.canvas_answered(&member, &ask, sent, sous);
            (result, frames)
        })
    })
    .await
}

/// The host's window couldn't take the snapshot for a guest's Send to agents: tell them why.
#[tauri::command]
async fn room_canvas_refuse(
    r: RoomsState<'_>,
    id: String,
    member: String,
    ask: String,
    error: String,
) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, sous, _| {
            let (frames, _) = h.canvas_answered(&member, &ask, Err(error), sous);
            (Ok(()), frames)
        })
    })
    .await
}

/// Send canvas parts from the host's window to every guest.
#[tauri::command]
async fn room_canvas_send(r: RoomsState<'_>, id: String, parts: Vec<canvas_room::Part>) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, _, _| {
            match parts.iter().map(|p| h.canvas_frame(p)).collect() {
                Ok(frames) => (Ok(()), frames),
                Err(e) => (Err(e), Vec::new()),
            }
        })
    })
    .await
}

/// Send the host's cursor to every guest.
#[tauri::command]
async fn room_canvas_cursor(r: RoomsState<'_>, id: String, cursor: canvas_room::Cursor) -> R<()> {
    on_rooms(r, move |r| {
        r.with(&id, |h, _, _| match h.cursor_frame(&cursor) {
            Ok(f) => (Ok(()), vec![f]),
            Err(e) => (Err(e), Vec::new()),
        })
    })
    .await
}

type ControlsState<'a> = State<'a, Arc<control::Controls>>;

async fn on_controls<T: Send + 'static>(
    c: ControlsState<'_>,
    f: impl FnOnce(&control::Controls) -> Result<T, String> + Send + 'static,
) -> R<T> {
    let c = Arc::clone(c.inner());
    // one-shot: one control-room call for the window
    tauri::async_runtime::spawn_blocking(move || f(&c))
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(|message| UiError {
            kind: "failed".into(),
            message,
        })
}

/// Pair a phone: the control room's link and QR code (they carry its key: show, never log).
#[tauri::command]
async fn phone_pair(c: ControlsState<'_>) -> R<control::Pairing> {
    on_controls(c, |c| c.pair()).await
}

/// Whether a phone may hold this Mac's key, and the phones that get its alerts.
#[tauri::command]
async fn phone_devices(c: ControlsState<'_>) -> R<control::Phones> {
    on_controls(c, |c| c.phones()).await
}

/// Cut off every paired phone: the room key is forgotten.
#[tauri::command]
async fn phone_unpair(c: ControlsState<'_>) -> R<()> {
    on_controls(c, |c| c.unpair()).await
}

/// Open a room for project `id` on the relay, so guests can be invited.
#[tauri::command]
async fn room_create(r: RoomsState<'_>, id: String) -> R<rooms::RoomView> {
    on_rooms(r, move |r| r.create(&id)).await
}

/// Move project `id`'s room from Yoke's test server to this app's relay, keeping its members.
#[tauri::command]
async fn room_move(r: RoomsState<'_>, id: String) -> R<rooms::RoomView> {
    on_rooms(r, move |r| r.move_room(&id)).await
}

/// The signed-in person's project rooms on the relay, for Settings to list.
#[tauri::command]
async fn room_owned(r: RoomsState<'_>) -> R<rooms::OwnedRoomsView> {
    on_rooms(r, |r| Ok(r.owned())).await
}

/// Delete one of the signed-in person's rooms on server `relay` for good (a moved project's
/// two rooms together), and forget it here.
#[tauri::command]
async fn room_delete(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    room: String,
    relay: String,
) -> R<bool> {
    let (streams, stop) = (Arc::clone(streams.inner()), Arc::clone(s.inner()));
    on_rooms(r, move |r| {
        Ok(r.delete(&room, &relay).map(|ended| {
            for room in ended.rooms {
                // The relay deleted the room's streams with it; ending them here forgets their keys.
                end_streams(&streams, &stop, streams.end_in_room(&room));
            }
            ended.still_shared
        }))
    })
    .await?
    .map_err(|e| UiError {
        kind: <&str>::from(e.kind).into(),
        message: e.message,
    })
}

/// A single-use invite link for someone who joins as `role`, Collaborator when not given
/// (it lets one person join: show it, never log it).
#[tauri::command]
async fn room_invite(
    r: RoomsState<'_>,
    id: String,
    name: Option<String>,
    bead: Option<String>,
    canvas: Option<String>,
    role: Option<String>,
) -> R<rooms::Invite> {
    let role = invite_role(role.as_deref())?;
    on_rooms(r, move |r| {
        r.invite(
            &id,
            bead.as_deref(),
            canvas.as_deref(),
            role,
            name.as_deref(),
        )
    })
    .await
}

/// The project room's reusable secret link for `role`: anyone who opens it joins with that
/// role at once, until it is revoked or runs out. Made on first ask, working for `lasts`
/// milliseconds (none: until revoked); the same link after while it lasts (it carries the room
/// key: show it, never log it). Its link names the project `name` for the join page.
#[tauri::command]
async fn room_link(
    r: RoomsState<'_>,
    id: String,
    role: String,
    name: Option<String>,
    lasts: Option<u64>,
) -> R<room::LinkView> {
    let role = invite_role(Some(&role))?;
    let name = name.unwrap_or_default();
    on_rooms(r, move |r| r.link(&id, role, lasts).map(|v| v.named(&name))).await
}

/// Make the project room's secret link `link` work for `lasts` milliseconds from now (none:
/// until revoked), renewing one that ran out. Its new expiry.
#[tauri::command]
async fn room_link_lasts(
    r: RoomsState<'_>,
    id: String,
    link: String,
    lasts: Option<u64>,
) -> R<Option<u64>> {
    on_rooms(r, move |r| r.link_lasts(&id, &link, lasts)).await
}

/// The project room's live secret links, to copy, and its invite history: every invite
/// made, newest first, with who made it, its role, expiry, whether it was used or revoked, and
/// who joined through it. One read of the relay's invites, so the two agree. Each link names
/// the project `name` for the join page.
#[tauri::command]
async fn room_invites(r: RoomsState<'_>, id: String, name: Option<String>) -> R<room::SharingView> {
    let name = name.unwrap_or_default();
    on_rooms(r, move |r| r.sharing(&id, &name)).await
}

/// Revoke one of the project room's secret links, or withdraw an invite to it: nobody else joins
/// through it. True for an invite someone had already used: this doesn't take them out.
#[tauri::command]
async fn room_link_revoke(r: RoomsState<'_>, id: String, link: String) -> R<bool> {
    on_rooms(r, move |r| r.revoke_link(&id, &link)).await
}

/// Revoke every secret link of the project room and withdraw every invite to it still open:
/// nobody else joins through any of them. How many of each closed. People already in stay.
#[tauri::command]
async fn room_links_revoke_all(r: RoomsState<'_>, id: String) -> R<rooms::RevokedAll> {
    on_rooms(r, move |r| r.revoke_all_links(&id)).await
}

/// The secret links of the room project `id` moved from that still let people in there.
#[tauri::command]
async fn room_old_links(r: RoomsState<'_>, id: String) -> R<Vec<rooms::OldLink>> {
    on_rooms(r, move |r| r.old_links(&id)).await
}

/// Revoke one of the old room's secret links: nobody joins through it there any more.
#[tauri::command]
async fn room_old_link_revoke(r: RoomsState<'_>, id: String, link: String) -> R<()> {
    on_rooms(r, move |r| r.revoke_old_link(&id, &link)).await
}

type ItemSharesState<'a> = State<'a, Arc<item_shares::Shares>>;

#[tauri::command]
async fn item_share_get(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    id: String,
    target: item_shares::Target,
) -> R<Option<item_shares::LinkView>> {
    let shares = Arc::clone(shares.inner());
    on_rooms(r, move |r| {
        let Some((room, _)) = r.item_share_room(&id, false, &|| false)? else {
            return Ok(None);
        };
        shares.get(&id, &target, &room)
    })
    .await
}

/// The links for anyone made before Hide sensitive data that still show their item's original
/// text, across every project, for the host to revoke. Reads only this Mac's saved links.
#[tauri::command]
async fn item_shares_made_before(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
) -> R<Vec<item_shares::MadeBefore>> {
    let shares = Arc::clone(shares.inner());
    on_rooms(r, move |_| shares.made_before()).await
}

/// Whether the project's links go to a room apart from its own, one only its owner is in.
#[tauri::command]
async fn item_share_members_apart(r: RoomsState<'_>, id: String) -> R<bool> {
    on_rooms(r, move |r| r.item_links_apart(&id)).await
}

/// The project server of project `id`, when this Mac hosts it and it has moved there; none
/// otherwise, since only a project on the server can be open to a domain.
fn domain_server(
    b: &KitchenBridge,
    g: &guest::Guest,
    id: &str,
) -> Result<Option<project_tasks::Project>, String> {
    if !g.hosts(id) {
        return Ok(None);
    }
    let project = b.store().get_project(id).map_err(|e| e.to_string())?;
    if !bd_mirror::kept_here(&project) {
        return Ok(None);
    }
    project_tasks::server_for(b.store().dir(), id).map(Some)
}

/// The email domains project `id` is open to, each with how many joined through it; none when it
/// isn't a project on the server this Mac hosts, so Share shows no Domain row.
#[tauri::command]
async fn room_domains(
    r: RoomsState<'_>,
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Option<domains::Domains>> {
    let (b, guest) = (Arc::clone(b.inner()), Arc::clone(g.inner()));
    on_rooms(r, move |_| match domain_server(&b, &guest, &id)? {
        Some(server) => domains::list(&server).map(Some),
        None => Ok(None),
    })
    .await
}

/// Open project `id` to everyone with a verified mailbox at `domain`, at `role`.
#[tauri::command]
async fn room_domain_add(
    r: RoomsState<'_>,
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    domain: String,
    role: String,
) -> R<domains::Domain> {
    let (b, guest, stop) = (
        Arc::clone(b.inner()),
        Arc::clone(g.inner()),
        Arc::clone(s.inner()),
    );
    on_rooms(r, move |_| {
        let role = room::RoomRole::parse(&role).ok_or("Pick a role for the domain.")?;
        let may_send = || !stop.is_stopped();
        if !may_send() {
            return Err(domains::STOPPED.into());
        }
        let server = domain_server(&b, &guest, &id)?.ok_or(domains::NOT_ON_SERVER)?;
        domains::add(b.store().dir(), &id, &server, &domain, role, &may_send)
    })
    .await
}

/// Close project `id` to `domain`, taking out the people it let in. It only ends access, so it
/// goes while everything is stopped.
#[tauri::command]
async fn room_domain_remove(
    r: RoomsState<'_>,
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    domain: String,
) -> R<domains::Removed> {
    let (b, guest) = (Arc::clone(b.inner()), Arc::clone(g.inner()));
    on_rooms(r, move |_| {
        let server = domain_server(&b, &guest, &id)?.ok_or(domains::NOT_ON_SERVER)?;
        domains::remove(b.store().dir(), &id, &server, &domain)
    })
    .await
}

type StreamsState<'a> = State<'a, Arc<streams::Streams>>;

/// The relay routes of the room stream `id` of `project` was made in.
fn stream_api(
    streams: &streams::Streams,
    project: &str,
    id: &str,
) -> Result<streams::IfTrusted<relay::Api>, String> {
    let (relay, room) = streams
        .place(project, id)?
        .ok_or("That live stream has ended.")?;
    stream_api_at(&relay, &room)
}

/// The relay routes of room `room` on `relay`. It reads nothing of `streams.json`, so it may be
/// called while the streams are locked.
fn stream_api_at(relay: &str, room: &str) -> Result<streams::IfTrusted<relay::Api>, String> {
    Ok(stream_api_with(
        relay,
        room,
        &relay::base(),
        relay::clerk_token(),
    ))
}

/// `stream_api_at`, for an app that uses the relay `base` and signs in with `token`: no routes on
/// a relay it doesn't trust, so the sign-in never goes to one a file names.
fn stream_api_with(
    relay: &str,
    room: &str,
    base: &str,
    token: relay::Token,
) -> streams::IfTrusted<relay::Api> {
    streams::IfTrusted(relay::trusted(relay, base).then(|| relay::Api::at(relay, room, token)))
}

/// Ends the live streams `marked` picks (a project's, or a room's): they are marked in one save,
/// so each is only ever ended from then on, then tried once at once, off the window's wait,
/// through the relay and room each was made in. Like revoking a forgotten project's links, that
/// try runs while everything is stopped: the person asked for it, and it only ends exposure. One
/// the relay doesn't confirm is left to the background retry (its own thread), which keeps
/// trying, while everything is stopped too. An error is only logged, so sharing still stops.
fn end_streams(
    streams: &Arc<streams::Streams>,
    stop: &Arc<stop::Stop>,
    marked: Result<Vec<(String, String)>, String>,
) {
    let marked = match marked {
        Ok(m) if m.is_empty() => return,
        Ok(m) => m,
        // Only an unreadable streams.json: nothing here says which streams there are.
        Err(e) => return eprintln!("yoke: ending live streams: {e}"),
    };
    let (streams, stop) = (Arc::clone(streams), Arc::clone(stop));
    // one-shot: one try at each marked stream's end
    std::thread::spawn(move || {
        if streams.try_ends(&marked, |project, id| stream_api(&streams, project, id)) {
            retry_stream_stops(streams, stop);
        }
    });
}

/// Start a live stream of project `id` in the room its secret links go to, and give the window
/// its link to copy. Anyone with the link always gets Hide sensitive data.
#[tauri::command]
async fn stream_create(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    visibility: item_shares::Visibility,
    hide: Option<bool>,
) -> R<streams::StreamView> {
    let streams = Arc::clone(streams.inner());
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    on_rooms(r, move |r| {
        let may_send = || !stop.is_stopped() && guest.hosts(&id);
        if !may_send() {
            return Err(streams::STREAM_STOPPED.into());
        }
        let (room, api) = r
            .item_share_room(&id, true, &may_send)?
            .ok_or("This project’s sharing is unavailable.")?;
        let place = streams::Place {
            relay: &room.relay,
            room: &room.room,
        };
        let made = streams.create(
            &id,
            place,
            visibility,
            hide.unwrap_or(true),
            &api,
            &may_send,
        );
        // A create with no answer may have landed on the relay: it is ended in the background.
        if made.is_err() && streams.unfinished().is_ok_and(|left| !left.is_empty()) {
            retry_stream_stops(Arc::clone(&streams), Arc::clone(&stop));
        }
        made
    })
    .await
}

/// Stop stream `stream` of project `id`. It ends exposure, so it goes even while everything is
/// stopped; when the server doesn't confirm, it reads as stopping and the background retry keeps
/// trying.
#[tauri::command]
async fn stream_stop(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    stream: String,
) -> R<Option<streams::StreamView>> {
    let streams = Arc::clone(streams.inner());
    let stop = Arc::clone(s.inner());
    on_rooms(r, move |_| {
        let api = stream_api(&streams, &id, &stream)?;
        let left = streams.stop(&id, &stream, &api)?;
        if left.is_some() {
            retry_stream_stops(streams, stop);
        }
        Ok(left)
    })
    .await
}

static STREAM_RETRIES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Set when new work for the retry appears, so it tries soon again instead of at its longest wait.
static STREAM_RETRY_NOW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long the stop retry waits next: 30 s after new work, then twice as long, up to 10 minutes.
fn next_stream_retry(wait: u64, new_work: bool) -> u64 {
    if new_work {
        30
    } else {
        (wait * 2).min(600)
    }
}

/// Ends every stream whose stop the server hasn't confirmed, and any a create left unsure, until
/// each is confirmed, and pauses or resumes each stream as everything being stopped asks. New work
/// is tried within a second, then after 30 s, then less often. Both go while everything is
/// stopped: a pause holds a stream then, and an end only ends exposure.
fn retry_stream_stops(streams: Arc<streams::Streams>, stop: Arc<stop::Stop>) {
    use std::sync::atomic::Ordering;
    STREAM_RETRY_NOW.store(true, Ordering::SeqCst);
    if STREAM_RETRIES.swap(true, Ordering::SeqCst) {
        return;
    }
    stop::spawn("stream-stops", move || {
        let mut wait = 30;
        loop {
            // Slept in short steps, so new work is tried within seconds.
            for _ in 0..wait {
                std::thread::sleep(std::time::Duration::from_secs(1));
                if STREAM_RETRY_NOW.load(Ordering::SeqCst) {
                    break;
                }
            }
            wait = next_stream_retry(wait, STREAM_RETRY_NOW.swap(false, Ordering::SeqCst));
            let stopped = || stop.is_stopped();
            if streams.retry_once(&stopped, stream_api_at) {
                continue;
            }
            STREAM_RETRIES.store(false, Ordering::SeqCst);
            // Work that came while it was finishing starts it again.
            if STREAM_RETRY_NOW.load(Ordering::SeqCst)
                && !STREAM_RETRIES.swap(true, Ordering::SeqCst)
            {
                continue;
            }
            break;
        }
    });
}

/// Change who can open stream `stream`. Narrowing ends exposure and may go while everything is
/// stopped; widening may not.
#[tauri::command]
async fn stream_set_visibility(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    stream: String,
    visibility: item_shares::Visibility,
) -> R<streams::StreamView> {
    let streams = Arc::clone(streams.inner());
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    on_rooms(r, move |_| {
        if !guest.hosts(&id) {
            return Err("Only the project's owner can manage its live streams.".into());
        }
        let api = stream_api(&streams, &id, &stream)?;
        streams.set_visibility(&id, &stream, visibility, &api, &|| stop.is_stopped())
    })
    .await
}

/// Set stream `stream`, which something newer than this Mac's last Stop holds paused, live again.
/// Refused while everything is stopped; one whose answer is lost is set live by the retry.
#[tauri::command]
async fn stream_set_live(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    stream: String,
) -> R<streams::StreamView> {
    let streams = Arc::clone(streams.inner());
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    on_rooms(r, move |_| {
        if !guest.hosts(&id) {
            return Err("Only the project's owner can manage its live streams.".into());
        }
        let api = stream_api(&streams, &id, &stream)?;
        let set = streams.set_live(&id, &stream, &api, &|| stop.is_stopped());
        if set.is_err() && streams.pause_pending(stop.is_stopped()) {
            retry_stream_stops(streams, stop);
        }
        set
    })
    .await
}

/// Project `id`'s live streams, from this Mac's file, with how many watch each. Each room's server
/// is asked that at most every 30 s while a stream runs, never while everything is stopped; a read
/// that fails keeps the last count.
#[tauri::command]
async fn stream_state(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<Vec<streams::StreamView>> {
    let streams = Arc::clone(streams.inner());
    let stop = Arc::clone(s.inner());
    on_rooms(r, move |_| {
        let now = std::time::Instant::now();
        streams.read_due(&id, now, &|| stop.is_stopped(), |stream| {
            stream_api(&streams, &id, stream)
        });
        streams.list(&id)
    })
    .await
}

/// Whether project `id`'s last stream ended by itself, on the server, since the host last
/// dismissed that or started another. Reads this Mac's file alone.
#[tauri::command]
async fn stream_ended(
    r: RoomsState<'_>,
    streams: StreamsState<'_>,
    id: String,
) -> R<Option<streams::Ended>> {
    let streams = Arc::clone(streams.inner());
    on_rooms(r, move |_| Ok(streams.ended(&id))).await
}

/// The host has seen that project `id`'s stream ended by itself.
#[tauri::command]
async fn stream_dismiss_ended(r: RoomsState<'_>, streams: StreamsState<'_>, id: String) -> R<()> {
    let streams = Arc::clone(streams.inner());
    on_rooms(r, move |_| streams.dismiss_ended(&id)).await
}

/// What the window sends to seal an item for a link: a message's own words and sender, and the
/// names the project answers to and its people's full names, for its mentions and Hide sensitive data.
#[derive(Clone)]
struct ItemShareWords {
    title: String,
    text: String,
    who: Option<Vec<item_shares::Mention>>,
    author: Option<String>,
    people: Option<Vec<String>>,
}

/// The snapshot a link to `target` is sealed from: a message from the words the window shows, a
/// task or an epic read again from the tracker. A message's hides everyone this Mac knows of.
fn item_share_snapshot(
    bridge: &KitchenBridge,
    rooms: &rooms::Rooms,
    id: &str,
    target: &item_shares::Target,
    words: ItemShareWords,
) -> Result<item_shares::Snapshot, String> {
    let mut names = words.people.unwrap_or_default();
    if target.kind == item_shares::Kind::Message {
        names = item_share_snapshots::people_known(bridge.store().dir(), id, names, rooms)?;
    }
    let text = words.text.clone();
    let mut snapshot = match target.kind {
        item_shares::Kind::Message => {
            item_share_snapshots::shared_message(bridge, id, target, words.title, words.text)?
        }
        item_shares::Kind::Task | item_shares::Kind::Epic => {
            item_share_snapshots::task_snapshot(bridge, id, target)?
        }
    };
    // The preview masks the tasks and epics the message names, which its snapshot has just read.
    let refs = &snapshot.more.refs;
    let prefixes = snapshot.more.id_prefixes.iter().map(String::as_str);
    let ids = item_share_ids::Ids::new(refs.iter().map(|r| r.id.as_str()), prefixes)
        .or_any(snapshot.more.ids_incomplete)
        .with_epics(refs.iter().filter(|r| r.epic).map(|r| r.id.as_str()));
    snapshot.preview = match target.kind {
        item_shares::Kind::Message => {
            let text = item_share_preview::first_message(&target.id, &text);
            message_preview(bridge, words.author, text, &words.who, names.clone(), &ids)
        }
        _ => None,
    };
    snapshot.who = item_share_mentions::known(words.who.unwrap_or_default());
    snapshot.host = Some(share_host_name(bridge));
    snapshot.names = names;
    Ok(snapshot)
}

/// The host's name as the chat shows it, "Owner" for a host with none (`authorName` in src/thread.ts).
fn share_host_name(bridge: &KitchenBridge) -> String {
    Some(bridge.host_author().name)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Owner".into())
}

/// Make the link to an item. With `address`, only its address, saved on this Mac before the relay
/// has the item, so the window can show and copy it at once; it calls again without to send it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn item_share_create(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    target: item_shares::Target,
    visibility: item_shares::Visibility,
    hide: Option<bool>,
    title: Option<String>,
    text: Option<String>,
    who: Option<Vec<item_shares::Mention>>,
    author: Option<String>,
    people: Option<Vec<String>>,
    address: Option<bool>,
) -> R<item_shares::LinkView> {
    let (shares, bridge) = (Arc::clone(shares.inner()), Arc::clone(b.inner()));
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    let words = ItemShareWords {
        title: title.unwrap_or_default(),
        text: text.unwrap_or_default(),
        who,
        author,
        people,
    };
    on_rooms(r, move |r| {
        let may_send = || !stop.is_stopped() && guest.hosts(&id);
        if !may_send() {
            return Err("Resume Yoke on the owner's Mac to share this item.".into());
        }
        let snapshot = item_share_snapshot(&bridge, r, &id, &target, words)?;
        let (room, api) = r
            .item_share_room(&id, true, &may_send)?
            .ok_or("This project’s sharing is unavailable.")?;
        // Hidden unless the host says otherwise: a missing choice never shows more.
        let hide = hide.unwrap_or(true);
        if address == Some(true) {
            return shares.address(
                &id, &target, &snapshot, visibility, hide, &room, &api, &may_send,
            );
        }
        shares.create(
            &id, &target, &snapshot, visibility, hide, &room, &api, &may_send,
        )
    })
    .await
}

/// The threads whose link takes in what is written in them later, each with its project, for the
/// window to send as they are now. Reads only this Mac's saved links.
#[tauri::command]
async fn item_shares_followed(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
) -> R<Vec<(String, item_shares::Target)>> {
    let shares = Arc::clone(shares.inner());
    on_rooms(r, move |_| shares.followed_threads()).await
}

/// Bring a thread's link up to date with the thread as the window shows it now. Its address, who
/// can open it and what it hides stay.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn item_share_update(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    target: item_shares::Target,
    title: String,
    text: String,
    who: Vec<item_shares::Mention>,
    people: Vec<String>,
) -> R<item_shares::ThreadLink> {
    let (shares, bridge) = (Arc::clone(shares.inner()), Arc::clone(b.inner()));
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    use item_shares::ThreadLink;
    on_rooms(r, move |r| {
        let may_send = || !stop.is_stopped() && guest.hosts(&id);
        if !may_send() {
            return Ok(ThreadLink::Later);
        }
        let words = ItemShareWords {
            title,
            text,
            who: Some(who),
            author: None,
            people: Some(people),
        };
        let snapshot = item_share_snapshot(&bridge, r, &id, &target, words)?;
        // Read after the window's words, so a line of theirs written in private is always seen.
        if !item_share_snapshots::thread_open(bridge.store().dir(), &id, &target)? {
            return Ok(ThreadLink::Private);
        }
        let rooms = (r.item_share_room(&id, false, &may_send)?.into_iter())
            .chain(r.earlier_item_share_room(&id));
        for (room, api) in rooms {
            let stands = shares.follow(
                &id,
                &target,
                &snapshot,
                &snapshot.names,
                &room,
                &api,
                &may_send,
            )?;
            if stands != ThreadLink::Current {
                return Ok(stands);
            }
        }
        Ok(ThreadLink::Current)
    })
    .await
}

/// Makes the secret links agents ask for through the outbox as the Share dialog makes the host's:
/// same room, same sealing, same record on this Mac, so the dialog shows and revokes them.
struct AgentLinks {
    rooms: Arc<rooms::Rooms>,
    shares: Arc<item_shares::Shares>,
    bridge: Arc<KitchenBridge>,
    stop: Arc<stop::Stop>,
    guest: Arc<guest::Guest>,
}

/// Said to an agent whose item has a link that isn't the one asked for: changing the host's own
/// link is the host's to do.
const OTHER_LINK: &str = "it already has a link with other settings, or one still being changed. The owner can see and change it from its Secret link button";

/// Said to an agent whose answer stands where another answer to the same message once did, at a
/// place that has a link.
const OTHER_ANSWER: &str = "another answer to that message was shown in this one's place, and the link there may open that one. The owner can check it, and revoke it, from the answer's Secret link button";
const LINK_NO_LONGER_AVAILABLE: &str =
    "the link for this request is no longer available. Ask the owner for a new request";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct AgentLinkResult {
    attempt: String,
    target: item_shares::Target,
    /// A fingerprint only; the address and its key stay in Shares.
    link: String,
    existing: bool,
}

impl AgentLinks {
    /// A null record keeps an interrupted address preparation from guessing an earlier result.
    /// A complete record binds publication and later delivery to that address alone.
    fn result(&self, ask: &chat::LinkAsk) -> Result<chat::LinkMade, String> {
        let previous: Option<Option<AgentLinkResult>> =
            crate::store::read_json(&self.result_file(ask))
                .map_err(|_| "Yoke can't read the earlier result of this request")?;
        match previous.as_ref() {
            Some(Some(result)) if result.target != ask.target => {
                return Err(LINK_NO_LONGER_AVAILABLE.into());
            }
            Some(None) => return Err("Yoke couldn't confirm the earlier result of this request. Ask the owner for a new request".into()),
            _ => {}
        }
        self.made(ask, previous.as_ref().and_then(|result| result.as_ref()))
    }

    fn result_file(&self, ask: &chat::LinkAsk) -> std::path::PathBuf {
        self.bridge
            .store()
            .dir()
            .join("agent-link-results")
            .join(crate::audit::hash(&ask.request))
    }

    fn save_result(&self, ask: &chat::LinkAsk, value: &serde_json::Value) -> Result<(), String> {
        let file = self.result_file(ask);
        std::fs::create_dir_all(file.parent().unwrap())
            .and_then(|()| setup::write_private(&file, value))
            .map_err(|_| "Yoke couldn't save the result of this request".into())
    }

    fn current(
        &self,
        ask: &chat::LinkAsk,
        target: &item_shares::Target,
        prepared: bool,
    ) -> Result<Option<item_shares::LinkView>, String> {
        let Some((room, _)) = self.rooms.item_share_room(&ask.project, false, &|| {
            !self.stop.is_stopped() && self.guest.hosts(&ask.project)
        })?
        else {
            return Ok(None);
        };
        if prepared {
            self.shares.get_prepared(&ask.project, target, &room)
        } else {
            self.shares.get(&ask.project, target, &room)
        }
    }

    /// What the window would send for the item: who the project's names are now.
    fn words(&self, ask: &chat::LinkAsk) -> ItemShareWords {
        let host = share_host_name(&self.bridge);
        let store = self.bridge.store();
        let project = store.get_project(&ask.project).ok();
        let roster = (project.as_ref())
            .and_then(|p| self.bridge.status(p).ok())
            .map_or(Vec::new(), |s| s.agents);
        let renamed = (agents::load_aliases(store).ok())
            .and_then(|mut a| a.projects.remove(&ask.project))
            .unwrap_or_default();
        let agents = (roster.into_iter())
            .map(|a| {
                let shown = match &project {
                    Some(p) if a.role == "sous" => Some(chat::lead_name(p).to_string()),
                    _ => renamed.get(&a.name).cloned(),
                };
                let names = [Some(a.name), shown].into_iter().flatten().collect();
                (names, a.backend)
            })
            .collect();
        let members: Vec<_> = (self.rooms.members(&ask.project).into_iter())
            .filter(|m| !m.name.trim().is_empty())
            .collect();
        let own = self.bridge.host_author().name;
        let mut handled: Vec<_> = (!own.is_empty())
            .then_some((own, None))
            .into_iter()
            .collect();
        let admitted = members.iter().filter(|m| m.admitted);
        handled.extend(admitted.map(|m| (m.name.clone(), m.photo.clone())));
        ItemShareWords {
            title: format!("Message from {}", ask.author),
            text: ask.text.clone(),
            who: Some(item_share_mentions::table(agents, &handled)),
            author: Some(ask.author.clone()),
            // Everyone the room lists, let in yet or not: Hide sensitive data hides them all.
            people: Some(
                (members.into_iter())
                    .map(|m| m.name)
                    .filter(|n| *n != host)
                    .collect(),
            ),
        }
    }

    fn record_result(
        &self,
        ask: &chat::LinkAsk,
        url: &str,
        existing: bool,
    ) -> Result<AgentLinkResult, String> {
        let result = AgentLinkResult {
            attempt: ask.attempt.clone(),
            target: ask.target.clone(),
            link: crate::audit::hash(url),
            existing,
        };
        self.save_result(
            ask,
            &serde_json::to_value(&result).map_err(|_| "Yoke couldn't save this link's result")?,
        )?;
        Ok(result)
    }

    fn made(
        &self,
        ask: &chat::LinkAsk,
        previous: Option<&AgentLinkResult>,
    ) -> Result<chat::LinkMade, String> {
        let mut chose_address = previous.is_some();
        if !chose_address {
            self.save_result(ask, &serde_json::Value::Null)?;
        }
        let outcome = (|| {
            let (id, target) = (ask.project.as_str(), &ask.target);
            let may_send = || !self.stop.is_stopped() && self.guest.hosts(id);
            if !may_send() {
                return Err(crate::relay::ITEM_SHARE_STOPPED.into());
            }
            let as_asked =
                |link: &item_shares::LinkView| link.is_as_asked(ask.visibility, ask.hide);
            let current = self.current(ask, target, previous.is_some())?;
            let mut hide = ask.hide;
            if let Some(link) = current.as_ref() {
                if !as_asked(link) {
                    return Err(OTHER_LINK.into());
                }
                if ask.answer.as_ref().is_some_and(|a| a.moved) {
                    return Err(OTHER_ANSWER.into());
                }
                hide = link.hide;
            }
            let prepared = match (previous, current.as_ref()) {
                (Some(result), Some(link)) if crate::audit::hash(&link.url) == result.link => {
                    Some((result.clone(), link.url.clone()))
                }
                (Some(_), _) => return Err(LINK_NO_LONGER_AVAILABLE.into()),
                (None, Some(link)) => {
                    chose_address = true;
                    Some((self.record_result(ask, &link.url, true)?, link.url.clone()))
                }
                (None, None) => None,
            };
            // A saved address doesn't waive the item's current eligibility checks.
            let snapshot =
                item_share_snapshot(&self.bridge, &self.rooms, id, target, self.words(ask))?;
            let (room, api) = (self
                .rooms
                .item_share_room(id, prepared.is_none(), &may_send)?)
            .ok_or("this project’s sharing is unavailable")?;
            let (result, url) = match prepared {
                Some(prepared) => prepared,
                None => {
                    let address = self.shares.prepare_address(
                        id,
                        target,
                        &snapshot,
                        ask.visibility,
                        hide,
                        &room,
                        &api,
                        &may_send,
                    )?;
                    if !as_asked(&address) {
                        return Err(OTHER_LINK.into());
                    }
                    chose_address = true;
                    (self.record_result(ask, &address.url, false)?, address.url)
                }
            };
            let link = self.shares.create_with_address(
                id,
                target,
                &snapshot,
                ask.visibility,
                hide,
                &room,
                &api,
                &may_send,
                Some(&url),
            )?;
            if !as_asked(&link) || link.url != url {
                return Err(LINK_NO_LONGER_AVAILABLE.into());
            }
            if !may_send() {
                return Err(crate::relay::ITEM_SHARE_STOPPED.into());
            }
            let mut existing = result.existing;
            if result.attempt != ask.attempt {
                let log = crate::audit::read(self.bridge.store().dir(), id)
                    .map_err(|_| "Yoke couldn’t read the link’s audit record".to_string())?;
                existing |= log.entries.iter().any(|entry| {
                    entry.kind == "secret_link"
                        && entry.input.as_deref() == Some(result.attempt.as_str())
                });
                if !existing {
                    self.record_result(ask, &link.url, false)?;
                }
            }
            Ok(chat::LinkMade {
                url: link.url,
                existing,
                owner_only: self.rooms.item_links_apart(id)?,
            })
        })();
        if outcome.is_err() && !chose_address {
            // No address was obtained and no create POST began, so a known failure can retry.
            if let Err(error) = std::fs::remove_file(self.result_file(ask)) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    return Err("Yoke couldn't save the result of this request".into());
                }
            }
        }
        outcome
    }
}

impl chat::Links for AgentLinks {
    fn find(
        &self,
        project: &str,
        kind: item_shares::Kind,
        named: &str,
    ) -> Result<item_shares::Target, String> {
        item_share_snapshots::find_item(&self.bridge, project, kind, named)
    }

    fn make(&self, ask: &chat::LinkAsk) -> Result<chat::LinkMade, chat::LinkRefusal> {
        if !self.guest.hosts(&ask.project) {
            return Err(chat::LinkRefusal::No(
                "only the project's owner's Mac makes its links".into(),
            ));
        }
        self.result(ask).map_err(|why| {
            if self.stop.is_stopped() {
                chat::LinkRefusal::Stopped
            } else {
                chat::LinkRefusal::No(why)
            }
        })
    }
}

/// The card preview a message's link is made with: its sender and opening words, redacted and cut
/// on this Mac, which the relay keeps in plain text. None when the message has no words.
fn message_preview(
    bridge: &KitchenBridge,
    author: Option<String>,
    text: &str,
    who: &Option<Vec<item_shares::Mention>>,
    people: Vec<String>,
    ids: &item_share_ids::Ids,
) -> Option<item_share_preview::Preview> {
    let who = who.as_deref().unwrap_or_default();
    let people = item_share_preview::people(share_host_name(bridge), who, people);
    item_share_preview::build(author.as_deref().unwrap_or_default(), text, people, ids)
}

/// Change who can open an item's link and whether it hides sensitive data. A message's link that
/// would be sealed at another level for anyone with it is made again, from the words the window
/// sends, and the old one revoked once the new one is published: the Mac keeps no copy of a
/// message's text.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn item_share_visibility(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    target: item_shares::Target,
    visibility: item_shares::Visibility,
    hide: Option<bool>,
    title: Option<String>,
    text: Option<String>,
    who: Option<Vec<item_shares::Mention>>,
    author: Option<String>,
    people: Option<Vec<String>>,
) -> R<item_shares::LinkView> {
    let (shares, bridge) = (Arc::clone(shares.inner()), Arc::clone(b.inner()));
    let (stop, guest) = (Arc::clone(s.inner()), Arc::clone(g.inner()));
    let words = ItemShareWords {
        title: title.unwrap_or_default(),
        text: text.unwrap_or_default(),
        who,
        author,
        people,
    };
    on_rooms(r, move |r| {
        let may_send = || !stop.is_stopped() && guest.hosts(&id);
        if !may_send() {
            return Err("Resume Yoke on the owner's Mac to change link visibility.".into());
        }
        let (room, api) = r
            .item_share_room(&id, false, &may_send)?
            .ok_or("This project’s sharing is unavailable.")?;
        let hide = hide.unwrap_or(true);
        // A link made again earlier whose old one the relay hadn't yet confirmed revoked.
        shares.finish_replaced(&id, &target, &room, &api)?;
        if shares.needs_new_link(&id, &target, visibility, hide, &room)? {
            if words.text.is_empty() {
                return Err(MESSAGE_GONE.into());
            }
            let snapshot = item_share_snapshot(&bridge, r, &id, &target, words)?;
            return shares.replace(
                &id, &target, &snapshot, visibility, hide, &room, &api, &may_send,
            );
        }
        if let Some(people) = &words.people {
            let host = Some(share_host_name(&bridge));
            shares.learn_people(&id, &target, &room, host, people)?;
        }
        // Read from the tracker only when the link is sealed again for its new readers.
        let snapshot = || match target.kind {
            item_shares::Kind::Message => Err(MESSAGE_GONE.to_string()),
            _ => item_share_snapshot(&bridge, r, &id, &target, words.clone()),
        };
        shares.set_visibility(
            &id, &target, visibility, hide, &snapshot, &room, &api, &may_send,
        )
    })
    .await
}

/// A message link that has to be made again when the message isn't on screen to make it from.
const MESSAGE_GONE: &str =
    "This message is no longer here, so its link can't be made again. You can revoke it.";

#[tauri::command]
async fn item_share_revoke(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    id: String,
    target: item_shares::Target,
) -> R<()> {
    let shares = Arc::clone(shares.inner());
    on_rooms(r, move |r| {
        let current = r.item_share_room(&id, false, &|| false);
        let earlier = match r.earlier_item_share_room(&id) {
            Some((room, api)) => shares.revoke(&id, &target, &room, &api),
            None => Ok(()),
        };
        let current = current.and_then(|current| match current {
            Some((room, api)) => shares.revoke(&id, &target, &room, &api),
            None => Ok(()),
        });
        current.and(earlier)
    })
    .await
}

/// The role the window asked an invite for, Collaborator when it named none.
pub(crate) fn invite_role(role: Option<&str>) -> Result<room::RoomRole, UiError> {
    match role {
        None => Ok(room::RoomRole::default()),
        Some(r) => room::RoomRole::parse(r).ok_or_else(|| {
            BridgeError::Invalid("pick Admin, Team lead, Collaborator or Viewer".into()).into()
        }),
    }
}

/// Have Yoke's relay email a single-use invite for `role` to `email`: the invite's id, for
/// `room_link_revoke` to withdraw it by. One that doesn't go is withdrawn, and the error says so.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn room_invite_email(
    r: RoomsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    name: String,
    email: String,
    bead: Option<String>,
    canvas: Option<String>,
    role: Option<String>,
) -> R<String> {
    let email = email.trim().to_string();
    if !links::is_email(&email) {
        return Err(BridgeError::Invalid("That isn't an email address.".into()).into());
    }
    let role = invite_role(role.as_deref())?;
    let stop = Arc::clone(&s);
    on_rooms(r, move |r| {
        r.invite_by_email(
            &id,
            &email,
            bead.as_deref(),
            canvas.as_deref(),
            role,
            &name,
            || stop.is_stopped(),
        )
    })
    .await
    .map_err(|e| unsent_refusal(s.is_stopped(), "room_invite_email", e))
}

/// Answer someone's request to join project `id` from a shared item: `admit` has the relay email
/// them a single-use Viewer invite that lets them in once they use it (one that doesn't go is
/// withdrawn, the request stays open, and the error says so); `dismiss`, `reopen`, or `uninvite`
/// to undo Admit.
#[tauri::command]
async fn room_join_request(
    r: RoomsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    member: String,
    act: String,
    name: String,
) -> R<()> {
    let stop = Arc::clone(&s);
    on_rooms(r, move |r| {
        if act != "admit" {
            return r.answer_request(&id, &member, &act);
        }
        r.admit_request(&id, &member, &name, || stop.is_stopped())
    })
    .await
    .map_err(|e| unsent_refusal(s.is_stopped(), "room_join_request", e))
}

/// Export a canvas for someone outside Yoke: a picture (`png`, base64) or the
/// `.excalidraw` scene (`scene`), written where the person picks in the save panel,
/// which opens here so only their choice names the file. None when they cancel.
#[tauri::command]
async fn canvas_export(
    app: tauri::AppHandle,
    b: State<'_, Bridge>,
    name: String,
    png: Option<String>,
    scene: Option<String>,
) -> R<Option<String>> {
    blocking(&b, move |_| {
        use tauri_plugin_dialog::DialogExt;
        let (ext, bytes) = export_bytes(png, scene)?;
        let label = if ext == "png" {
            "PNG picture"
        } else {
            "Excalidraw"
        };
        let Some(picked) = app
            .dialog()
            .file()
            .set_file_name(name)
            .add_filter(label, &[ext])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|_| BridgeError::Invalid("pick a folder on this Mac".into()))?;
        Ok(Some(export_to(&path, ext, &bytes)?))
    })
    .await
}

/// The file an export writes, checked: a PNG, or an Excalidraw scene.
fn export_bytes(
    png: Option<String>,
    scene: Option<String>,
) -> Result<(&'static str, Vec<u8>), BridgeError> {
    match (png, scene) {
        (Some(p), None) => {
            let png = decode_png(Some(p))?.unwrap_or_default();
            canvas::check_png(&png)?;
            Ok(("png", png))
        }
        (None, Some(s)) => {
            canvas::check_scene(&s)?;
            Ok(("excalidraw", s.into_bytes()))
        }
        _ => Err(BridgeError::Invalid(
            "a canvas exports as a .png picture or a .excalidraw file".into(),
        )),
    }
}

/// Write `bytes` at `path`, ending in `.ext` (added when the name typed lacks it); the path written.
fn export_to(path: &std::path::Path, ext: &str, bytes: &[u8]) -> Result<String, BridgeError> {
    if !path.is_absolute() {
        return Err(BridgeError::Invalid("pick where to save it".into()));
    }
    let has = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(ext));
    let mut path = path.as_os_str().to_owned();
    if !has {
        path.push(format!(".{ext}"));
    }
    let path = std::path::PathBuf::from(path);
    let written = (|| -> std::io::Result<()> {
        use std::io::Write;
        // Finish writing beside the destination before replacing anything.
        let mut builder = tempfile::Builder::new();
        builder.prefix(".yoke-export-");
        // New exports use the same permissions and umask as an ordinary file save.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o666));
        }
        let mut file = builder.tempfile_in(path.parent().unwrap_or(&path))?;
        file.write_all(bytes)?;
        if has {
            match std::fs::metadata(&path) {
                Ok(original) => file.as_file().set_permissions(original.permissions())?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
        file.as_file().sync_all()?;
        if has {
            file.persist(&path)?;
        } else {
            // The save panel only confirmed replacement of the name it showed.
            file.persist_noclobber(&path)?;
        }
        Ok(())
    })();
    written.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            return BridgeError::Invalid(format!(
                "there's already a file named {}: pick another name",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
        BridgeError::Invalid(format!(
            "couldn't save it in {}",
            path.parent().unwrap_or(&path).display()
        ))
    })?;
    Ok(path.display().to_string())
}

/// What the host can do to a room: `refresh` members, `admit`/`revoke` one,
/// `approve`/`discard` (deny) a held message, `remove_agent` an Owner's approved `agent`,
/// `stop_agent` what the project's messages have one doing, or
/// `close` the room.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn room_act(
    r: RoomsState<'_>,
    shares: ItemSharesState<'_>,
    streams: StreamsState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    act: String,
    member: Option<String>,
    msg: Option<String>,
    agent: Option<String>,
) -> R<Option<rooms::RoomView>> {
    let (streams, stop) = (Arc::clone(streams.inner()), Arc::clone(s.inner()));
    let shares = Arc::clone(shares.inner());
    on_rooms(r, move |r| {
        let (m, msg) = (member.unwrap_or_default(), msg.unwrap_or_default());
        if act == "close" {
            end_streams(&streams, &stop, streams.end_project(&id));
            r.close(&id, false, &shares)?;
            return Ok(None);
        }
        r.with(&id, |h, sous, api| match act.as_str() {
            "refresh" => (h.refresh(api), Vec::new()),
            "admit" => {
                let (frames, done) = h.admit(&m, sous, api);
                (done, frames)
            }
            "revoke" => (h.revoke(&m, api), Vec::new()),
            "approve" => {
                let (frames, done) = h.approve(&m, &msg, sous);
                (done, frames)
            }
            "discard" => {
                let (frames, done) = h.discard(&m, &msg, sous);
                (done, frames)
            }
            "remove_agent" => (
                h.remove_agent(&m, agent.as_deref().unwrap_or_default()),
                Vec::new(),
            ),
            "stop_agent" => {
                match h.stop_owner_agent(&m, agent.as_deref().unwrap_or_default(), sous) {
                    Ok(frames) => (Ok(()), frames),
                    Err(e) => (Err(e), Vec::new()),
                }
            }
            other => (Err(format!("unknown room action {other:?}")), Vec::new()),
        })?;
        Ok(r.view(&id))
    })
    .await
}

/// The live view's box: type one line into a cook and press Enter.
#[tauri::command]
async fn agent_type(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    text: String,
) -> R<agents::Typed> {
    blocking(&b, move |b| {
        Ok(agents::type_line(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
            agents::Typing::Seen,
        )?)
    })
    .await
}

/// Restart an agent that kitchen holds for a turn it never saw end, keeping its conversation.
/// Answers once it is back, or after a minute.
#[tauri::command]
async fn agent_restart(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    cook: String,
) -> R<agent_restart::End> {
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(agent_restart::restart(b, &stop, &project, &cook)?)
    })
    .await
}

/// Retire a cook (`kitchen clock-out`). `warned`: the human was told what it
/// loses. The sous is never retired.
#[tauri::command]
async fn agent_retire(b: State<'_, Bridge>, id: String, cook: String, warned: bool) -> R<()> {
    blocking(&b, move |b| {
        agents::clock_out(b, &b.store().get_project(&id)?, &cook, warned)?;
        forget_retired(b, &id, &cook);
        Ok(())
    })
    .await
}

/// Auto-retire's look at an agent whose idle time is up (`retire_finished`).
#[tauri::command]
async fn agent_retire_finished(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    cook: String,
    idle: u64,
) -> R<retire_finished::Look> {
    let t = Arc::clone(&t);
    let stop = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let stopped = || stop.is_stopped();
        let prs = &pull_requests::open_in;
        let look = retire_finished::look(b, &t, &project, &cook, idle, &stopped, prs)?;
        if look == retire_finished::Look::Retired {
            forget_retired(b, &id, &cook);
        }
        Ok(look)
    })
    .await
}

/// Drops what Yoke kept for `cook`, which has just left the swarm.
fn forget_retired(b: &KitchenBridge, id: &str, cook: &str) {
    // The cook is gone either way: a failed owner write mustn't say it isn't.
    if let Err(e) = owners::retired(b.store(), id, cook) {
        eprintln!("yoke: couldn't move {cook}'s owner to the past: {e}");
    }
    if let Err(e) = hired_on::retired(b.store(), id, cook) {
        eprintln!("yoke: couldn't forget {cook}'s account: {e}");
    }
    // Its autonomy goes with it: a later agent of its name follows Settings.
    if let Err(e) = agent_autonomy::forget(b.store().dir(), id, cook) {
        eprintln!("yoke: couldn't clear {cook}'s autonomy: {e}");
    }
}

/// The red banner's button: move every agent paused on a usage limit to another signed-in
/// account of the same person, one after another. Returns the moves made.
#[tauri::command]
async fn agent_move_paused(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    t: State<'_, Arc<Threads>>,
) -> R<Vec<limit_move::Move>> {
    let (s, t) = (Arc::clone(&s), Arc::clone(&t));
    blocking(&b, move |b| {
        let live = limit_move::Live {
            b,
            stop: &s,
            threads: Some(&t),
        };
        let mut moved = limit_move::move_all(&live, limit_move::now_secs(), 50)?;
        // Then each other Mac's kitchens, among their own accounts.
        let me = owners::current(b);
        let hosts = limit_move::remote_hosts(b).unwrap_or_else(|e| {
            applog::write(&format!(
                "Listing the other Macs for moving agents failed: {e}"
            ));
            Default::default()
        });
        for host in hosts {
            let remote = limit_move::Remote::new(b, &s, &host, me.clone()).with_threads(&t);
            match limit_move::move_all(&remote, limit_move::now_secs(), 50) {
                Ok(more) => moved.extend(more),
                Err(e) => {
                    applog::write(&format!("Moving limit-paused agents on {host} failed: {e}"))
                }
            }
        }
        Ok(moved)
    })
    .await
}

/// The latest move for Move back, the agents the watcher leaves alone, and when it moves running agents.
#[tauri::command]
async fn agent_last_move(b: State<'_, Bridge>) -> R<limit_move::MoveState> {
    blocking(&b, |b| {
        let c = b.config();
        Ok(limit_move::move_state(
            b.store(),
            c.switch_at().unwrap_or(0),
            c.move_paused,
            limit_move::now_secs(),
        )?)
    })
    .await
}

/// The limit banner's list of which agents a move would take, how, and which stay.
#[tauri::command]
async fn agent_move_plan(b: State<'_, Bridge>) -> R<Vec<limit_move::Planned>> {
    blocking(&b, |b| Ok(limit_move::move_plan(b)?)).await
}

/// Keep an agent paused on its limit, so no move takes it, or let it move again (its ⋯ menu).
#[tauri::command]
async fn agent_keep_paused(
    b: State<'_, Bridge>,
    project: String,
    cook: String,
    keep: bool,
) -> R<bool> {
    blocking(&b, move |b| {
        Ok(limit_move::set_kept(b.store(), &project, &cook, keep)?)
    })
    .await
}

/// The agents Yoke took as the signed-in person's without asking; see `owners::assumed`.
#[tauri::command]
async fn agent_owner_assumed(b: State<'_, Bridge>) -> R<Vec<owners::Assumed>> {
    blocking(&b, |b| Ok(owners::assumed(b.store())?)).await
}

/// The person's answer to whether the agents recorded under account `was` are theirs, or with no
/// `yours`, that answer taken back; see `owners::claim`.
#[tauri::command]
async fn agent_owner_claim(
    b: State<'_, Bridge>,
    me: String,
    was: String,
    yours: Option<bool>,
) -> R<()> {
    blocking(&b, move |b| Ok(owners::claim(b.store(), &me, &was, yours)?)).await
}

/// Move back: undo the latest move, if it is still the one the window showed.
#[tauri::command]
async fn agent_move_back(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    t: State<'_, Arc<Threads>>,
    project: String,
    cook: String,
) -> R<limit_move::Outcome> {
    let (s, t) = (Arc::clone(&s), Arc::clone(&t));
    blocking(&b, move |b| {
        Ok(limit_move::undo_last(b, &s, Some(&t), &project, &cook)?)
    })
    .await
}

/// Add agent: start a new cook in the project's kitchen.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn agent_hire(
    b: State<'_, Bridge>,
    id: String,
    name: String,
    folder: String,
    backend: String,
    account: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> R<agents::Hire> {
    blocking(&b, move |b| {
        let profile = agent_models::profile(&backend, &agent_models::Choice { model, effort })?;
        let hire = agents::hire(
            b,
            &b.store().get_project(&id)?,
            &name,
            &folder,
            &backend,
            account.as_deref(),
            &profile,
        )?;
        // The cook is hired either way: a failed owner write mustn't say it wasn't.
        if hire == agents::Hire::Hired {
            if let Err(e) = agent_models::remember(b.store(), &id, &backend, &profile) {
                eprintln!("yoke: couldn't remember {name}'s model: {e}");
            }
            if let Err(e) = owners::hired(b.store(), &id, &name, owners::current(b)) {
                eprintln!("yoke: couldn't record {name}'s owner: {e}");
            }
            if let Err(e) = hired_on::hired(
                b.store(),
                &id,
                &name,
                accounts::saved_id(account.as_deref()),
            ) {
                eprintln!("yoke: couldn't record {name}'s account: {e}");
            }
        }
        Ok(hire)
    })
    .await
}

/// The runtime, model, effort and account an agent on this Mac's node is asked to start with.
type NodeChoice<'a> = (
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
    Option<&'a str>,
);

/// What this Mac's node is asked, to start `name` for project `id` in `folder` with the default
/// instructions, on `backend` (Claude Code when none is named).
fn node_start(
    b: &KitchenBridge,
    id: &str,
    name: &str,
    folder: &str,
    (backend, model, effort, account): NodeChoice,
) -> R<serde_json::Value> {
    let prompt = instructions::default_text(b.store())?;
    // What the agent may do without asking follows its level here, never its runtime's
    // own settings; risk levels that can't be read start nothing.
    let defs = risk::for_ticket(b.store().dir()).map_err(BridgeError::Failed)?;
    let level = agent_autonomy::node_level(b.store().dir(), &defs, id, name)?;
    let agent = serde_json::json!({"name": name, "project": id, "folder": folder, "prompt": prompt, "autonomy": level});
    let (runtime, account) = (backend.unwrap_or("claude"), accounts::saved_id(account));
    Ok(
        node_local::start_params(agent, runtime, model, effort, account)
            .map_err(BridgeError::Failed)?,
    )
}

/// Start `name` through this Mac's node, as [`node_start`] asks, and log it: the agent's id.
fn start_on_node(
    b: &KitchenBridge,
    id: &str,
    name: &str,
    folder: &str,
    on: NodeChoice,
    by: audit::Actor,
    unstopped: &dyn Fn() -> bool,
) -> R<String> {
    let params = node_start(b, id, name, folder, on)?;
    let started =
        node_local::start_agent(&store::home(), params, unstopped).map_err(BridgeError::Failed)?;
    let mut fact = audit::Fact::now(
        "start",
        format!("Started {name} on this Mac's node; Stop it ends it"),
        by,
    );
    fact.agent = Some(name.to_string());
    fact.workspace = Some(folder.to_string());
    fact.link = Some(format!("node-agent:{started}"));
    if let Err(e) = audit::record(b.store().dir(), id, &[fact]) {
        applog::write(&format!("audit log for {id} not written: {e}"));
    }
    Ok(started)
}

/// Which saved Codex accounts Add agent can offer in a project.
#[tauri::command]
async fn codex_accounts(b: State<'_, Bridge>, id: String) -> R<agents::CodexAccounts> {
    blocking(&b, move |b| {
        Ok(agents::codex_accounts(b, &b.store().get_project(&id)?)?)
    })
    .await
}

/// Add agent on this Mac's node: start an agent on `backend` (Claude Code when none is named) in a
/// local project's folder through the node, without kitchen, with the default instructions. The
/// agent's id.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn node_agent_start(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    name: String,
    folder: String,
    backend: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    account: Option<String>,
) -> R<String> {
    let unstopped = s.unstopped_since();
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        let invalid = |m: &str| -> R<String> { Err(BridgeError::Invalid(m.into()).into()) };
        preamble::refuse_help(&name).map_err(BridgeError::from)?;
        if !project.is_local() {
            return invalid("Only a project on this Mac runs agents on this Mac's node.");
        }
        let folder = folder.trim();
        if !node_local::inside(
            std::path::Path::new(folder),
            std::path::Path::new(&project.folder),
        ) {
            return invalid("Choose the project's folder or a folder inside it.");
        }
        start_on_node(
            b,
            &id,
            &name,
            folder,
            (
                backend.as_deref(),
                model.as_deref(),
                effort.as_deref(),
                account.as_deref(),
            ),
            host_actor(b),
            &unstopped,
        )
    })
    .await
}

/// Held while this Mac pairs or unpairs its node: one at a time, so a second press can't raise a
/// second prompt or revoke a key a pairing is using.
static NODE_PAIRING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// [`NODE_PAIRING`], or why it can't be had now. A pairing that panicked holds nothing.
fn node_pairing_held() -> Result<std::sync::MutexGuard<'static, ()>, BridgeError> {
    match NODE_PAIRING.try_lock() {
        Ok(held) => Ok(held),
        Err(std::sync::TryLockError::Poisoned(e)) => Ok(e.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => {
            Err(BridgeError::Invalid("This Mac is already pairing.".into()))
        }
    }
}

/// Why a node command has no sign-in to use. One that couldn't be checked (offline, or the
/// Keychain refused) isn't signed out: signing in again wouldn't help. One that isn't for the
/// server says so.
fn node_sign_in(e: auth::AuthError) -> BridgeError {
    match e {
        auth::AuthError::SignedOut | auth::AuthError::NotConfigured(_) => {
            BridgeError::Invalid(node_server::SIGN_IN_FIRST.into())
        }
        auth::AuthError::NotCovered(_) => BridgeError::Invalid(e.to_string()),
        _ => BridgeError::Refused(format!("{SIGN_IN_UNCHECKED} Try again.")),
    }
}

/// Run `ask` with the person's access token. Its error reaches the window with no "command
/// failed: " before it; the window leaves out one that holds the system's own text.
fn with_node_sign_in<T>(
    token: Result<String, auth::AuthError>,
    ask: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, BridgeError> {
    ask(&token.map_err(node_sign_in)?).map_err(BridgeError::Refused)
}

/// Pair this Mac's node with the signed-in person on Yoke's server, after they confirm with
/// Touch ID or their password at the node's prompt: the server's id for it. Undo is
/// [`node_unpair`].
#[tauri::command]
async fn node_pair(b: State<'_, Bridge>) -> R<String> {
    blocking(&b, move |b| {
        let _held = node_pairing_held()?;
        let person = auth::person()
            .and_then(|p| p.ok_or(auth::AuthError::SignedOut))
            .map_err(node_sign_in)?;
        let (base, home) = (relay::base(), store::home());
        let node = with_node_sign_in(auth::access_token_for(&base), |token| {
            let ends = node_server::Live {
                base: &base,
                token,
                home: &home,
            };
            node_server::pair(&ends, &person.user_id)
        })?;
        if let Err(e) = node_server::record(b.store().dir(), "paired", &person.user_id, &node) {
            applog::write(&format!("pairing not noted in node-pairing.jsonl: {e}"));
        }
        // Paired, the node follows this Mac's projects on that server.
        if let Err(e) = node_server::follow(b.store().dir(), &home) {
            applog::write(&format!(
                "the node wasn't told which projects to follow: {e}"
            ));
        }
        Ok(node)
    })
    .await
}

/// Undo of [`node_pair`]: the server revokes this Mac's node key, and the node forgets the
/// server and makes a new key, so it can be paired again.
#[tauri::command]
async fn node_unpair(b: State<'_, Bridge>) -> R<()> {
    blocking(&b, move |b| {
        let _held = node_pairing_held()?;
        let person = auth::person()
            .and_then(|p| p.ok_or(auth::AuthError::SignedOut))
            .map_err(node_sign_in)?;
        let home = store::home();
        // The node's own pairing, which it read with its signature check: server.json alone
        // could name another of the person's Macs, and Unpair would revoke that one.
        let start = || node_local::ensure(&home);
        let (server, node) =
            node_local::to_unpair(&yoked::contract::dir(&home), &person.user_id, start)
                .map_err(BridgeError::Refused)?
                .ok_or_else(|| BridgeError::Invalid("This Mac isn't paired.".into()))?;
        // The person's sign-in goes only to a relay the app trusts, never to one a file names.
        if !relay::trusted(&server, &relay::base()) {
            return Err(BridgeError::Invalid(
                "This Mac is paired with a server Yoke doesn't use.".into(),
            )
            .into());
        }
        let token = auth::access_token_for(&server).map_err(node_sign_in)?;
        node_server::unpair(&server, &token, &home, &node, &person.user_id)
            .map_err(BridgeError::Refused)?;
        if let Err(e) = node_server::record(b.store().dir(), "unpaired", &person.user_id, &node) {
            applog::write(&format!("unpairing not noted in node-pairing.jsonl: {e}"));
        }
        Ok(())
    })
    .await
}

/// Removes another of the signed-in person's Macs from Yoke's server after they confirm in
/// Settings: the server revokes that node's key, and only if their account paired it. `account`
/// is who the row was listed for and confirmed by; a sign-in to anyone else since removes
/// nothing. Logged in `node-pairing.jsonl`; there is no undo on the server, so that Mac comes
/// back by pairing again.
#[tauri::command]
async fn node_revoke(b: State<'_, Bridge>, id: String, account: Option<String>) -> R<()> {
    blocking(&b, move |b| {
        // One at a time with Pair and Unpair, which change this Mac's key and pairing.
        let _held = node_pairing_held()?;
        let base = relay::base();
        let token = auth::access_token_for(&base).map_err(node_sign_in)?;
        // The account the server acts for is the one this token names.
        let user = auth::sub_claim(&token)
            .ok_or_else(|| BridgeError::Invalid(node_server::SIGN_IN_FIRST.into()))?;
        if account.as_deref() != Some(user.as_str()) {
            return Err(BridgeError::Refused(node_server::ACCOUNT_CHANGED.into()).into());
        }
        let home = store::home();
        let this_key =
            node_local::this_key(&yoked::contract::dir(&home), || node_local::ensure(&home))
                .map_err(BridgeError::Refused)?;
        node_server::revoke(&base, &token, &id, &this_key).map_err(BridgeError::Refused)?;
        if let Err(e) = node_server::record(b.store().dir(), "revoked", &user, &id) {
            applog::write(&format!(
                "a removed Mac not noted in node-pairing.jsonl: {e}"
            ));
        }
        Ok(())
    })
    .await
}

/// Whether this Mac's node keeps a pairing with a server, for Sign out and Remove this Mac to say
/// so: None when that can't be read. Read from the node's file, so the node needn't run.
#[tauri::command]
fn node_paired() -> Option<bool> {
    yoked::pairing::Paired::kept(&yoked::contract::dir(&store::home()))
}

/// The signed-in person's Macs on Yoke's server, each online or not; this Mac's marked.
#[tauri::command]
async fn node_macs(b: State<'_, Bridge>) -> R<Vec<node_server::Mac>> {
    blocking(&b, move |_| {
        let base = relay::base();
        let macs = with_node_sign_in(auth::access_token_for(&base), |token| {
            let dir = yoked::contract::dir(&store::home());
            let this = match auth::local_user() {
                auth::LocalUser::Known(user) => node_local::this_node(&dir, &user),
                _ => None,
            };
            node_server::macs(&base, token, this.as_deref())
        })?;
        Ok(macs)
    })
    .await
}

/// The project's agents on this Mac's node, for the Agents panel: each that may still run, then
/// the latest that ended.
#[tauri::command]
async fn node_agents(b: State<'_, Bridge>, id: String) -> R<Vec<serde_json::Value>> {
    blocking(&b, move |_| {
        node_local::list_agents(&store::home(), &id).map_err(|e| BridgeError::Failed(e).into())
    })
    .await
}

/// What a moved project's bd copy found, for the Board: the loop's last pass when it is recent,
/// else one run now (`bd_mirror::for_board`). None for a project whose bd isn't a copy of a server
/// this Mac keeps. While a pass is already under way, or everything is stopped, the copy is as the
/// last pass left it.
#[tauri::command]
async fn bd_mirror_now(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
) -> R<Option<bd_mirror::Copy>> {
    if !g.hosts(&id) {
        return Ok(None);
    }
    let s = Arc::clone(s.inner());
    blocking(&b, move |b| {
        let project = b.store().get_project(&id).map_err(BridgeError::from)?;
        if !bd_mirror::kept_here(&project) {
            return Ok(None);
        }
        let dir = b.store().dir();
        let path = b.local_search_path()?;
        let running = || !s.is_stopped();
        Ok(Some(bd_mirror::for_board(
            dir,
            &project,
            path,
            &bd_mirror::server_of(dir),
            &running,
            &chat::now_ms,
        )?))
    })
    .await
}

/// The host has seen that `ids` were put back to what the server says.
#[tauri::command]
async fn bd_mirror_seen(b: State<'_, Bridge>, id: String, ids: Vec<String>) -> R<bd_mirror::Copy> {
    blocking(&b, move |b| {
        Ok(bd_mirror::seen(b.store().dir(), &id, &ids)?)
    })
    .await
}

/// Where [`guest_own_agent_start`] started an agent.
#[derive(Serialize)]
struct OwnStarted {
    agent: String,
    folder: String,
}

/// An Owner's own agent for joined project `id`: started through this Mac's node, on this person's
/// own Claude or, when `backend` says so, Codex login (the saved `account`, else this Mac's own), in
/// the `folder` they picked or a new one named after the project. The project hears of it only once they offer it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn guest_own_agent_start(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    name: String,
    folder: String,
    backend: Option<String>,
    account: Option<String>,
) -> R<OwnStarted> {
    let unstopped = s.unstopped_since();
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let me = from_room(g.with(&id, own_actor))?;
        let _held = g.own_agents();
        let folder = from_room(g.work_in(&id, &store::home(), &folder))?;
        let on = (backend.as_deref(), None, None, account.as_deref());
        let agent = start_on_node(b, &id, &name, &folder, on, me, &unstopped)?;
        from_room(g.with(&id, |r| r.worked_in()))?;
        Ok(OwnStarted { agent, folder })
    })
    .await
}

/// This person's own agents on this Mac's node for joined project `id`, as [`node_agents`] lists a
/// project's.
#[tauri::command]
async fn guest_own_agents(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Vec<serde_json::Value>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |_| {
        let projects = from_room(g.own_agent_projects(&id))?;
        node_local::list_agents_in(&store::home(), &projects)
            .map_err(|e| BridgeError::Failed(e).into())
    })
    .await
}

/// Undo of [`guest_own_agent_start`]: end `agent`, one [`guest_own_agents`] lists, as
/// [`node_agent_stop`] does.
#[tauri::command]
async fn guest_own_agent_stop(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    agent: String,
) -> R<String> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let me = from_room(g.with(&id, own_actor))?;
        let projects = from_room(g.own_agent_projects(&id))?;
        node_local::must_be_in_projects(&store::home(), &projects, &agent)
            .map_err(BridgeError::Invalid)?;
        stop_on_node(b, &id, &agent, me)
    })
    .await
}

/// Undo of [`node_agent_start`]: end that agent's whole process tree on this Mac's node. The
/// node's outcome: cancelled, already_finished, not_found or unconfirmed.
#[tauri::command]
async fn node_agent_stop(b: State<'_, Bridge>, id: String, agent: String) -> R<String> {
    blocking(&b, move |b| stop_on_node(b, &id, &agent, host_actor(b))).await
}

/// End `agent`'s whole process tree on this Mac's node, and log it in project `id`: the outcome.
fn stop_on_node(b: &KitchenBridge, id: &str, agent: &str, by: audit::Actor) -> R<String> {
    let outcome = node_local::stop_agent(&store::home(), agent).map_err(BridgeError::Failed)?;
    let mut fact = audit::Fact::now(
        "stop",
        format!("Stopped an agent on this Mac's node ({outcome})"),
        by,
    );
    fact.link = Some(format!("node-agent:{agent}"));
    if let Err(e) = audit::record(b.store().dir(), id, &[fact]) {
        applog::write(&format!("audit log for {id} not written: {e}"));
    }
    Ok(outcome)
}

/// The models and efforts Add agent offers for `backend`, and the project's last choice.
#[tauri::command]
async fn agent_models(b: State<'_, Bridge>, id: String, backend: String) -> R<agent_models::Offer> {
    blocking(&b, move |b| {
        Ok(agent_models::offer(b.store(), &id, &backend)?)
    })
    .await
}

/// The instructions new agents start with.
#[tauri::command]
async fn set_default_instructions(b: State<'_, Bridge>, text: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::set_default(b.store(), &text)?)
    })
    .await
}

/// Recommended updates from the weekly instructions scan, for Settings → Agents.
#[tauri::command]
async fn instruction_updates(b: State<'_, Bridge>) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, |b| Ok(instruction_updates::list(b.store())?)).await
}

#[tauri::command]
async fn instruction_update_accept(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| {
        Ok(instruction_updates::accept(b.store(), &id)?)
    })
    .await
}

#[tauri::command]
async fn instruction_update_skip(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| Ok(instruction_updates::skip(b.store(), &id)?)).await
}

#[tauri::command]
async fn instruction_update_undo(
    b: State<'_, Bridge>,
    id: String,
) -> R<Vec<instruction_updates::UpdateView>> {
    blocking(&b, move |b| Ok(instruction_updates::undo(b.store(), &id)?)).await
}

/// An agent's own instructions, or the default to start from (its ⋯ menu).
#[tauri::command]
async fn agent_instructions(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
) -> R<instructions::AgentInstructions> {
    blocking(&b, move |b| {
        Ok(instructions::get(b, &b.store().get_project(&id)?, &cook)?)
    })
    .await
}

/// Refused unless `cook` is the signed-in person's own agent (or has no recorded owner): only
/// an agent's owner sets how freely it takes others' requests. One recorded under an earlier
/// account of theirs is their own when the usage-limit mover counts it so (`owners::stamp_mine`).
/// `me` is `owners::current`: with no account when nobody is signed in, `None` when it can't tell.
fn own_agent(
    b: &bridge::KitchenBridge,
    me: Option<owners::Who>,
    id: &str,
    cook: &str,
) -> bridge::Result<()> {
    let mut st = bridge::KitchenStatus {
        awaiting_release: None,
        kitchen_id: String::new(),
        agents: vec![bridge::AgentState {
            name: cook.into(),
            ..Default::default()
        }],
    };
    owners::stamp_mine(b.store(), id, &mut st)?;
    let Some(owner) = st.agents.pop().and_then(|a| a.owner) else {
        return Ok(());
    };
    let mine = me
        .as_ref()
        .is_some_and(|me| match (&owner.user_id, &me.user_id) {
            (Some(x), Some(y)) => x == y,
            (None, None) => owner.name == me.name,
            _ => false,
        });
    if mine {
        Ok(())
    } else {
        let log_in = match me {
            Some(me) if me.user_id.is_none() && owner.user_id.is_some() => {
                "Log in to Yoke to change this. "
            }
            _ => "",
        };
        Err(bridge::BridgeError::Refused(format!(
            "{log_in}Only {}, whose agent {cook} is, can change its autonomy.",
            owner.name
        )))
    }
}

/// An agent's own autonomy: its level, what it follows without one, and whose requests go
/// ahead without the owner's Approve.
#[tauri::command]
async fn agent_autonomy(b: State<'_, Bridge>, id: String, cook: String) -> R<agent_autonomy::View> {
    blocking(&b, move |b| {
        let dir = b.store().dir();
        Ok(agent_autonomy::view(
            dir,
            &risk::for_settings(dir).0,
            &id,
            &cook,
        )?)
    })
    .await
}

/// Save an agent's autonomy, if it has had `expect` changes. YOLO takes `responsible`: the
/// owner ticked that they stay responsible for what it runs.
#[tauri::command]
async fn agent_autonomy_set(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    setting: agent_autonomy::Setting,
    responsible: bool,
    expect: usize,
) -> R<agent_autonomy::View> {
    blocking(&b, move |b| {
        own_agent(b, owners::current(b), &id, &cook)?;
        let dir = b.store().dir();
        let by = b.host_author().name;
        let defs = risk::for_settings(dir).0;
        Ok(agent_autonomy::set(
            dir,
            &defs,
            &id,
            &cook,
            setting,
            &by,
            responsible,
            expect,
        )?)
    })
    .await
}

/// Undo an agent's last autonomy change, if it has had `expect` changes.
#[tauri::command]
async fn agent_autonomy_undo(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    expect: usize,
) -> R<agent_autonomy::View> {
    blocking(&b, move |b| {
        own_agent(b, owners::current(b), &id, &cook)?;
        let dir = b.store().dir();
        let by = b.host_author().name;
        let defs = risk::for_settings(dir).0;
        Ok(agent_autonomy::undo(dir, &defs, &id, &cook, &by, expect)?)
    })
    .await
}

/// Only the host, whose agents they are, reads or changes a project's limit on other people's
/// requests to them.
fn request_cap_host(g: &guest::Guest, project: &str) -> Result<(), UiError> {
    if g.hosts(project) {
        return Ok(());
    }
    Err(UiError {
        kind: "invalid".into(),
        message: "Only the owner, whose agents these are, can change this limit.".into(),
    })
}

/// `project`'s limits on the requests each agent on the host's own subscription takes a day from
/// people with each role, for Settings.
#[tauri::command]
async fn request_cap(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
) -> R<request_cap::View> {
    request_cap_host(&g, &project)?;
    blocking(&b, move |b| {
        Ok(request_cap::view(b.store().dir(), &project).map_err(bridge::BridgeError::from)?)
    })
    .await
}

/// Save those limits, if they have had `expect` changes.
#[tauri::command]
async fn request_cap_set(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    limit: request_cap::Limit,
    expect: usize,
) -> R<request_cap::View> {
    request_cap_host(&g, &project)?;
    blocking(&b, move |b| {
        let by = b.host_author().name;
        request_cap::set(b.store().dir(), &project, limit, &by, expect)
            .map_err(|e| bridge::BridgeError::Refused(e).into())
    })
    .await
}

/// Put those limits back as they were before their last change, if they have had `expect` changes.
#[tauri::command]
async fn request_cap_undo(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    expect: usize,
) -> R<request_cap::View> {
    request_cap_host(&g, &project)?;
    blocking(&b, move |b| {
        let by = b.host_author().name;
        request_cap::undo(b.store().dir(), &project, &by, expect)
            .map_err(|e| bridge::BridgeError::Refused(e).into())
    })
    .await
}

/// Make `change` to the links of this Mac's projects, given the Owner's name, and answer with what
/// `project` shows after it.
async fn change_links(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    change: impl FnOnce(&project_links::ProjectLinks, &str, &str) -> Result<(), project_links::Refused>
        + Send
        + 'static,
) -> R<serde_json::Value> {
    let joined = !g.projects().is_empty();
    blocking(&b, move |b| {
        let links = project_links::ProjectLinks::new(b);
        links
            .change(|links| change(links, &project, &b.host_author().name))
            .and_then(|_| links.view(&project, "", joined))
            .map_err(|r| BridgeError::from(r).into())
    })
    .await
}

/// `change_links` in a project this Mac joined: its Owner's app answers `ask`.
async fn ask_links(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    ask: room::OwnerAsk,
) -> R<serde_json::Value> {
    if !project_links::on() {
        return Err(BridgeError::from(project_links::Refused::Off).into());
    }
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let own = b.store().load_projects().ok().flatten();
        from_room(g.project_links(&project, ask, own.is_some_and(|p| !p.is_empty())))
    })
    .await
}

/// `project`'s links to its Owner's other projects, and who may share its data that way.
#[tauri::command]
async fn project_links(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
) -> R<serde_json::Value> {
    if !g.hosts(&project) && project_links::on() {
        return ask_links(b, g, project, room::OwnerAsk::ProjectLinks).await;
    }
    change_links(b, g, project, |_, _, _| Ok(())).await
}

/// Set who may share `project`'s data with other projects.
#[tauri::command(rename_all = "snake_case")]
async fn project_links_set(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    share_data: String,
) -> R<serde_json::Value> {
    change_links(b, g, project, move |l, p, by| l.set(p, &share_data, by)).await
}

/// Let `project`'s agents read `source`, which the same Mac runs.
#[tauri::command]
async fn project_link_add(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    source: String,
) -> R<serde_json::Value> {
    if !g.hosts(&project) {
        return ask_links(b, g, project, room::OwnerAsk::LinkProject { source }).await;
    }
    change_links(b, g, project, move |l, p, by| l.add(p, &source, "", by)).await
}

/// Remove the link `id` of `project`, whichever way it goes.
#[tauri::command]
async fn project_link_remove(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    project: String,
    id: String,
) -> R<serde_json::Value> {
    if !g.hosts(&project) {
        return ask_links(b, g, project, room::OwnerAsk::UnlinkProject { id }).await;
    }
    change_links(b, g, project, move |l, p, by| l.remove(p, &id, by)).await
}

#[tauri::command]
async fn agent_instructions_set(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    text: String,
) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::set(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
        )?)
    })
    .await
}

#[tauri::command]
async fn agent_instructions_reset(b: State<'_, Bridge>, id: String, cook: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(instructions::reset(b, &b.store().get_project(&id)?, &cook)?)
    })
    .await
}

/// Make a file the person picked readable by `id`'s agents; returns where they can read it.
#[tauri::command]
async fn chat_attach(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    path: String,
) -> R<capture::Attachment> {
    if g.mode_in(&id) != guest::Mode::Host {
        return blocking(&b, move |_| {
            Ok(capture::local_picture(std::path::Path::new(&path))?)
        })
        .await;
    }
    blocking(&b, move |b| {
        Ok(capture::attach(
            b,
            &b.store().get_project(&id)?,
            std::path::Path::new(&path),
        )?)
    })
    .await
}

/// Where the files called `names`, just dropped on project `id`'s message box, are on this Mac.
#[tauri::command]
fn dropped_paths(g: GuestState<'_>, id: String, names: Vec<String>) -> Vec<Option<String>> {
    drops::take(g.hosts(&id), &names)
}

/// Pages `from`..`from + count` of the PDF at `path` on this Mac, drawn for the attachment viewer.
#[tauri::command]
async fn pdf_pages(
    b: State<'_, Bridge>,
    path: String,
    from: u32,
    count: u32,
) -> R<capture::PdfPages> {
    blocking(&b, move |_| {
        Ok(capture::pdf_pages(
            std::path::Path::new(&path),
            from,
            count,
        )?)
    })
    .await
}

/// A document in project `id`'s folder that a message links to, by the path the message gives.
#[tauri::command]
async fn document_read(b: State<'_, Bridge>, id: String, path: String) -> R<document::Document> {
    blocking(&b, move |b| {
        let p = b.store().get_project(&id)?;
        if !p.is_local() {
            return Err(BridgeError::Refused(
                "This document is on the Mac that runs the project, so it can't be opened here."
                    .into(),
            )
            .into());
        }
        Ok(document::read(std::path::Path::new(&p.folder), &path)?)
    })
    .await
}

/// Show an attachment's file at `path` selected in Finder.
#[tauri::command]
async fn reveal_file(b: State<'_, Bridge>, path: String) -> R<()> {
    blocking(&b, move |_| {
        Ok(desktop::reveal(
            std::path::Path::new(&path),
            desktop::system_open,
        )?)
    })
    .await
}

/// Whether Yoke may capture the screen: "granted", "not_granted" or "unavailable".
#[tauri::command]
fn screenshot_access() -> &'static str {
    capture::screen_access()
}

/// Ask macOS for Screen Recording, which lists Yoke in System Settings; the same three words.
#[tauri::command]
async fn screenshot_request_access() -> &'static str {
    // one-shot: one Screen Recording request
    tauri::async_runtime::spawn_blocking(capture::request_screen_access)
        .await
        .unwrap_or("not_granted")
}

/// Let the person pick a region of the screen; its picture's path, or null if they cancelled.
/// Fails with kind "screen-denied" when macOS blanked it for want of Screen Recording.
/// A window in front steps aside first, so the region can be in any app, and Yoke comes
/// forward again with the picture.
#[tauri::command]
async fn screenshot_take(window: tauri::WebviewWindow) -> R<Option<String>> {
    let stepped_aside = window.is_focused().unwrap_or(false) && window.hide().is_ok();
    let back = capture::Comeback::new(stepped_aside, || bring_forward(&window));
    // one-shot: takes one screenshot
    let shot = tauri::async_runtime::spawn_blocking(capture::take_screenshot)
        .await
        .unwrap_or_else(|e| Err(BridgeError::Failed(e.to_string())));
    drop(back);
    if !stepped_aside && capture::forward_unless_cancelled(&shot) {
        bring_forward(&window);
    }
    match shot? {
        capture::Shot::Taken(p) => Ok(Some(p.to_string_lossy().into_owned())),
        capture::Shot::Cancelled => Ok(None),
        capture::Shot::Blank => Err(BridgeError::ScreenDenied.into()),
    }
}

/// Record a short vertical video of the middle of this window, `seconds` long, as an MP4 in a
/// private temp folder; its path, or null when Stop ended it. Fails with kind "screen-denied"
/// when Yoke lacks Screen Recording, which macOS needs before it records anything.
#[tauri::command]
async fn short_clip_record(
    window: tauri::WebviewWindow,
    s: State<'_, Arc<stop::Stop>>,
    seconds: u32,
) -> R<Option<String>> {
    if capture::screen_access() == "not_granted" {
        return Err(BridgeError::ScreenDenied.into());
    }
    let failed = |e: tauri::Error| BridgeError::Failed(format!("window: {e}"));
    // It records that part of the screen, so Yoke has to be showing there.
    if window.is_minimized().map_err(failed)? || !window.is_visible().map_err(failed)? {
        return Err(BridgeError::Invalid(
            "Bring Yoke's window back on screen to record a short.".into(),
        )
        .into());
    }
    let scale = window.scale_factor().map_err(failed)?;
    let at = window
        .inner_position()
        .map_err(failed)?
        .to_logical::<f64>(scale);
    let size = window
        .inner_size()
        .map_err(failed)?
        .to_logical::<f64>(scale);
    let rect = short_clip::vertical(at.x, at.y, size.width, size.height)
        .ok_or_else(|| BridgeError::Invalid("The window is too small to record.".into()))?;
    let stop = s.inner().clone();
    // one-shot: records one clip, which Stop ends early
    let clip = tauri::async_runtime::spawn_blocking(move || {
        short_clip::record(rect, seconds, &|| stop.is_stopped())
    })
    .await
    .unwrap_or_else(|e| Err(BridgeError::Failed(e.to_string())))?;
    Ok(match clip {
        short_clip::Clip::Made(p) => Some(p.to_string_lossy().into_owned()),
        short_clip::Clip::Stopped => None,
    })
}

/// What a screen video needs before the camera comes on: Screen Recording, and an answer about the
/// microphone, whose prompt can stay up a while.
#[tauri::command]
async fn screen_video_prepare(s: State<'_, Arc<stop::Stop>>) -> R<()> {
    screen_video_access()?;
    // one-shot: one microphone question
    tauri::async_runtime::spawn_blocking(screen_video::ask_for_sound)
        .await
        .map_err(|e| BridgeError::Failed(format!("screen video: {e}")))?;
    // Everything may have been stopped while the prompt was up.
    stopped_refusal(s.is_stopped(), "screen_video_prepare").map_or(Ok(()), Err)
}

fn screen_video_access() -> R<()> {
    if capture::screen_access() == "not_granted" {
        return Err(BridgeError::ScreenDenied.into());
    }
    Ok(())
}

/// Record Yoke's own windows in the dragged area, with the microphone, until
/// `screen_video_stop` or the cap. Answers the cap in seconds, so the window can count down to
/// it, and whether the video has sound.
#[tauri::command]
async fn screen_video_start(
    window: tauri::WebviewWindow,
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    videos: State<'_, Arc<screen_video::Videos>>,
    rect: screen_video::PageRect,
) -> R<screen_video::Started> {
    screen_video_access()?;
    let sound = screen_video::sound_allowed();
    if let Some(refused) = stopped_refusal(s.is_stopped(), "screen_video_start") {
        return Err(refused);
    }
    let failed = |e: tauri::Error| BridgeError::Failed(format!("window: {e}"));
    // It records Yoke's windows on that part of the screen, so Yoke has to be showing there.
    if window.is_minimized().map_err(failed)? || !window.is_visible().map_err(failed)? {
        return Err(BridgeError::Invalid(
            "Bring Yoke's window back on screen to record a video.".into(),
        )
        .into());
    }
    let scale = window.scale_factor().map_err(failed)?;
    let at = window
        .inner_position()
        .map_err(failed)?
        .to_logical::<f64>(scale);
    let size = window
        .inner_size()
        .map_err(failed)?
        .to_logical::<f64>(scale);
    let area = screen_video::on_screen(rect, at.x, at.y, size.width, size.height)
        .ok_or_else(|| BridgeError::Invalid("Drag out a larger area to record.".into()))?;
    let dir = b.store().dir().join("screen-videos");
    let stop = s.inner().clone();
    let videos = videos.inner().clone();
    // Starting waits on ScreenCaptureKit, so it runs off the async workers.
    // one-shot: one start of a screen video
    tauri::async_runtime::spawn_blocking(move || {
        videos.start(
            &dir,
            area,
            std::time::Duration::from_secs(screen_video::MAX_SECS),
            Arc::new(move || stop.is_stopped()),
            move |area, path| screen_video::begin(area, path, sound),
        )
    })
    .await
    .map_err(|e| BridgeError::Failed(format!("screen video: {e}")))??;
    Ok(screen_video::Started {
        cap: screen_video::MAX_SECS,
        x: at.x,
        y: at.y,
        sound,
    })
}

/// Whether a video is still recording; false once the cap, the global Stop or a failure ended it.
#[tauri::command]
fn screen_video_recording(videos: State<'_, Arc<screen_video::Videos>>) -> bool {
    videos.recording()
}

/// Show a saved screen video in Finder: only a file this feature saved, so it serves any window.
#[tauri::command]
async fn screen_video_reveal(b: State<'_, Bridge>, path: String) -> R<()> {
    blocking(&b, move |b| {
        let path = std::path::Path::new(&path);
        if !screen_video::is_video_in(&b.store().dir().join("screen-videos"), path) {
            return Err(BridgeError::Invalid("That isn't a saved screen video.".into()).into());
        }
        Ok(desktop::reveal(path, desktop::system_open)?)
    })
    .await
}

/// End the video: the saved file, or None when everything was stopped and nothing kept.
#[tauri::command]
async fn screen_video_stop(
    videos: State<'_, Arc<screen_video::Videos>>,
) -> R<Option<screen_video::Saved>> {
    let videos = videos.inner().clone();
    // Saving waits for the file to be finished, so it runs off the async workers.
    // one-shot: one stop of a screen video
    let ended = tauri::async_runtime::spawn_blocking(move || videos.stop())
        .await
        .map_err(|e| BridgeError::Failed(format!("screen video: {e}")))??;
    Ok(match ended {
        screen_video::Ended::Saved { path, early } => Some(screen_video::Saved {
            path: path.to_string_lossy().into_owned(),
            early,
        }),
        screen_video::Ended::Stopped => None,
    })
}

/// Read the selected rectangle of this window's web content as a PNG data URL.
#[tauri::command]
async fn selection_capture(window: tauri::WebviewWindow, rect: selection_image::Rect) -> R<String> {
    Ok(selection_image::capture(window, rect).await?)
}

/// The blogs connected on this Mac, without their keys.
#[tauri::command]
async fn blog_list(b: State<'_, Bridge>) -> R<Vec<blog_share::Blog>> {
    blocking(&b, move |b| Ok(blog_share::list(b.store()))).await
}

/// Connect a blog through its MCP server; its key goes to the Keychain.
#[tauri::command]
async fn blog_connect(
    b: State<'_, Bridge>,
    name: String,
    url: String,
    key: String,
) -> R<blog_share::Blog> {
    blocking(&b, move |b| {
        Ok(blog_share::connect(
            b.store(),
            &blog_share::Keychain,
            &name,
            &url,
            &key,
            limit_move::now_secs(),
        )?)
    })
    .await
}

/// Forget a blog and its key.
#[tauri::command]
async fn blog_disconnect(b: State<'_, Bridge>, id: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(blog_share::disconnect(
            b.store(),
            &blog_share::Keychain,
            &id,
            limit_move::now_secs(),
        )?)
    })
    .await
}

/// Save a draft with the shown picture on a connected blog. Never publishes.
#[tauri::command]
async fn blog_draft(
    b: State<'_, Bridge>,
    id: String,
    title: String,
    html: String,
    picture: String,
) -> R<blog_share::Entry> {
    blocking(&b, move |b| {
        Ok(blog_share::draft(
            b.store(),
            &blog_share::Keychain,
            &id,
            &title,
            &html,
            &picture,
            limit_move::now_secs(),
        )?)
    })
    .await
}

/// Undo a draft Yoke saved: delete it on the blog.
#[tauri::command]
async fn blog_undo(b: State<'_, Bridge>, id: String, content: String) -> R<blog_share::Entry> {
    blocking(&b, move |b| {
        Ok(blog_share::undo(
            b.store(),
            &blog_share::Keychain,
            &id,
            &content,
            limit_move::now_secs(),
        )?)
    })
    .await
}

/// Present the Mac's share sheet with the image shown in this window, and its caption.
#[tauri::command]
async fn share_image(
    window: tauri::WebviewWindow,
    picture: String,
    caption: String,
    rect: selection_image::Rect,
) -> R<()> {
    Ok(share_image::show(window, picture, caption, rect).await?)
}

/// Float the "press ⌘V" panel over the browser once a site's post box was opened.
#[tauri::command]
async fn share_hint(
    app: tauri::AppHandle,
    s: State<'_, Arc<stop::Stop>>,
    site: share_hint::Site,
    picture: String,
    caption: String,
    url: String,
) -> R<()> {
    let (_, picture) = share_image::image_parts(&picture)?;
    Ok(share_hint::show(app, s.inner().clone(), site, picture, caption, url).await?)
}

/// Keep a drawing from the composer's canvas, sent as base64 PNG; its path, to attach like a screenshot.
#[tauri::command]
async fn drawing_save(b: State<'_, Bridge>, png: String, scene: Option<String>) -> R<String> {
    use base64::Engine;
    if capture::drawing_too_big(png.len()) {
        return Err(UiError {
            kind: "invalid".into(),
            message: format!(
                "That drawing is too big to attach: at most {} MB.",
                capture::MAX_DRAWING >> 20
            ),
        });
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png.as_bytes())
        .map_err(|_| UiError {
            kind: "invalid".into(),
            message: "That drawing couldn't be read.".into(),
        })?;
    let root = b.store().dir().to_path_buf();
    // one-shot: saves one picture and its optional editable scene
    let path = tauri::async_runtime::spawn_blocking(move || match scene {
        Some(scene) => sketch::save(&root, &bytes, &scene),
        None => capture::save_drawing(&bytes),
    })
    .await
    .map_err(|e| UiError {
        kind: "failed".into(),
        message: e.to_string(),
    })??;
    Ok(path.to_string_lossy().into_owned())
}

/// The address of a sandboxed frame showing `url`, a page that project `id` names.
#[tauri::command]
fn page_preview_open(
    window: tauri::WebviewWindow,
    previews: State<'_, Arc<page_preview::Previews>>,
    stop: State<'_, Arc<stop::Stop>>,
    g: GuestState<'_>,
    id: String,
    url: String,
) -> R<String> {
    if stop.is_stopped() {
        return Err(UiError {
            kind: "stopped".into(),
            message: "Resume before loading a page.".into(),
        });
    }
    page_preview::viewer_may_open(!g.hosts(&id), &url)?;
    let own = window.url().map_err(|_| UiError {
        kind: "failed".into(),
        message: "Couldn't identify this window.".into(),
    })?;
    Ok(page_preview::frame_url(
        &previews.open(&url, &own.origin().ascii_serialization())?,
    ))
}

/// The id of the project a sketch command names: the project this Mac joined, when its room is
/// `id`, which isn't kept with this Mac's own projects; else one of those. Not found otherwise.
fn sketch_project(store: &Store, g: &guest::Guest, id: &str) -> std::io::Result<String> {
    if !id.is_empty() && g.with(id, |_| ()).is_ok() {
        return Ok(id.to_string());
    }
    Ok(store.get_project(id)?.id)
}

#[tauri::command]
async fn sketch_draft(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    draft: Option<sketch::Draft>,
    clear: bool,
) -> R<Option<sketch::Draft>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        Ok(sketch::draft(b.store().dir(), &project, draft, clear)?)
    })
    .await
}

/// Project `id`'s kept and attached sketches, newest first, each with its thumbnail.
#[tauri::command]
async fn sketch_history(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Vec<sketch_history::Listed>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        Ok(sketch_history::list(b.store().dir(), &project)?)
    })
    .await
}

/// Keep a sketch in project `id`'s history, with `thumb`, a small PNG of it, in base64.
#[tauri::command]
async fn sketch_history_keep(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    keep: sketch_history::Keep,
    thumb: String,
) -> R<sketch_history::Entry> {
    use base64::Engine;
    let thumb = base64::engine::general_purpose::STANDARD
        .decode(thumb.as_bytes())
        .map_err(|_| UiError {
            kind: "invalid".into(),
            message: "That sketch thumbnail couldn't be read.".into(),
        })?;
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        Ok(sketch_history::put(
            b.store().dir(),
            &project,
            keep,
            &thumb,
            chat::now_ms(),
        )?)
    })
    .await
}

/// Take entry `entry` out of project `id`'s sketch history. Undo within a day is
/// `sketch_history_restore`.
#[tauri::command]
async fn sketch_history_remove(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    entry: String,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        let by = b.host_author().name;
        sketch_history::remove(b.store().dir(), &project, &entry, &by, chat::now_ms())?;
        Ok(())
    })
    .await
}

/// Undo a removal from project `id`'s sketch history.
#[tauri::command]
async fn sketch_history_restore(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    entry: String,
) -> R<()> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        let by = b.host_author().name;
        sketch_history::restore(b.store().dir(), &project, &entry, &by, chat::now_ms())?;
        Ok(())
    })
    .await
}

/// The sketches removed from project `id`'s history that Undo can still bring back, last removed
/// first.
#[tauri::command]
async fn sketch_history_removed(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
) -> R<Vec<sketch_history::Entry>> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        Ok(sketch_history::removed(
            b.store().dir(),
            &project,
            chat::now_ms(),
        )?)
    })
    .await
}

/// The editable scene of entry `entry` in project `id`'s sketch history.
#[tauri::command]
async fn sketch_history_scene(
    b: State<'_, Bridge>,
    g: GuestState<'_>,
    id: String,
    entry: String,
) -> R<String> {
    let g = Arc::clone(g.inner());
    blocking(&b, move |b| {
        let project = sketch_project(b.store(), &g, &id)?;
        Ok(sketch_history::scene(b.store().dir(), &project, &entry)?)
    })
    .await
}

/// The drawing of the sketch attached as `sketch`, to edit it again.
#[tauri::command]
async fn sketch_scene(b: State<'_, Bridge>, id: String, sketch: String) -> R<String> {
    blocking(&b, move |b| {
        b.store().get_project(&id)?;
        Ok(sketch::scene(b.store().dir(), &sketch)?)
    })
    .await
}

#[tauri::command]
async fn screenshot_open_settings() -> R<()> {
    // one-shot: opens System Settings
    tauri::async_runtime::spawn_blocking(capture::open_screen_settings)
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })?
        .map_err(UiError::from)
}

/// Save a pasted image where `cook` runs; returns its path, to type into the agent.
#[tauri::command]
async fn agent_paste_image(
    b: State<'_, Bridge>,
    id: String,
    cook: String,
    base64: String,
    ext: String,
) -> R<String> {
    blocking(&b, move |b| {
        Ok(agents::save_image(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &base64,
            &ext,
        )?)
    })
    .await
}

/// The numbered choice each named cook's screen is stopped at, if any, and the cooks whose
/// screens couldn't be read.
#[tauri::command]
async fn agent_prompts(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    cooks: Vec<String>,
) -> R<agents::PromptRead> {
    let s = Arc::clone(&s);
    blocking(&b, move |b| {
        let project = b.store().get_project(&id)?;
        Ok(prompt_route::read(b, &project, &cooks, &|| s.is_stopped())?)
    })
    .await
}
/// Press one option of a prompt `agent_prompts` found, if it is still the one on screen.
#[tauri::command]
async fn agent_answer(
    b: State<'_, Bridge>,
    s: State<'_, Arc<stop::Stop>>,
    id: String,
    cook: String,
    ask: String,
    option: usize,
) -> R<agents::Answered> {
    let s = Arc::clone(&s);
    blocking(&b, move |b| {
        Ok(agents::answer_click(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &ask,
            option,
            &|| !s.is_stopped(),
        )?)
    })
    .await
}

/// The `kitchen attach` line for `cook`, for the live view to paste into the person's terminal.
#[tauri::command]
async fn agent_attach_command(b: State<'_, Bridge>, id: String, cook: String) -> R<String> {
    blocking(&b, move |b| {
        Ok(agents::attach_command(
            b,
            &b.store().get_project(&id)?,
            &cook,
        )?)
    })
    .await
}

/// Press Enter in a cook: finishes a typed line whose Enter failed.
#[tauri::command]
async fn agent_press(b: State<'_, Bridge>, id: String, cook: String, text: String) -> R<()> {
    blocking(&b, move |b| {
        Ok(agents::press_enter(
            b,
            &b.store().get_project(&id)?,
            &cook,
            &text,
        )?)
    })
    .await
}

/// An error in the window (an uncaught exception or a rejected promise), into the log as one line.
#[tauri::command]
fn log_ui(line: String) {
    report::record(&ui_line(&line));
}

fn ui_line(line: &str) -> String {
    format!(
        "yoke ui: {}",
        line.chars()
            .take(2000)
            .collect::<String>()
            .replace(['\r', '\n'], " | ")
    )
}

pub fn run() {
    let context = tauri::generate_context!();
    // Before anything opens a window or touches the app's data.
    if tauri::is_dev() {
        if let Some(why) = context.config().build.dev_url.as_ref().and_then(|u| {
            devserver::missing(
                u,
                std::time::Duration::from_secs(2),
                devserver::CHECKOUT.as_ref(),
            )
        }) {
            eprintln!("{why}");
            std::process::exit(1);
        }
    }
    applog::start();
    report::capture_stderr();
    let store = Store::new(Store::default_dir());
    // Before anything writes there: a folder with no Yoke data in it is a new install.
    let usage = Arc::new(usage::Usage::open(
        store.dir(),
        &store::home(),
        env!("CARGO_PKG_VERSION"),
    ));
    let threads = Arc::new(Threads::new(store.dir()));
    threads.ask_again_on_its_own();
    let store_dir = store.dir().to_path_buf();
    // Before any Memory read, so no cache made after the upgrade is mistaken for an earlier one.
    // A failure is logged, tried again next launch, and reported by a later clear.
    let _ = memory_store::drop_legacy(&store_dir);
    // Before anything reads a thread.
    help_tickets::clean_threads(&store_dir);
    let presence = Arc::new(presence::Presence::new(store_dir.clone()));
    let bridge = Arc::new(KitchenBridge::open_unresolved(store));
    let guest = Arc::new(guest::Guest::new(store_dir.clone()));
    let host = tools_at_launch(&guest, &bridge);
    if host {
        // The tool lookup can take seconds (a login shell); the window shouldn't wait.
        let b = Arc::clone(&bridge);
        // one-shot: looks up the tools once, and gets the Kitchen this Yoke names
        std::thread::spawn(move || {
            b.resolve_tools();
            if let Err(e) = setup::update_kitchen(&b) {
                applog::write(&format!("Getting this Yoke's Kitchen: {e}"));
            }
        });
    }
    let joined = Arc::clone(&guest);
    let modes_of = Arc::clone(&guest);
    let hooks_guest = Arc::clone(&guest);
    let rooms = Arc::new(rooms::Rooms::new(
        store_dir.clone(),
        Arc::clone(&bridge),
        Arc::clone(&threads),
    ));
    let started = Arc::clone(&rooms);
    let stop = Arc::new(stop::Stop::load(&Store::default_dir()));
    bridge.merge_queues.stopped_by(Arc::clone(&stop));
    storage::watch_stop(&stop);
    let item_shares = Arc::new(item_shares::Shares::new(store_dir.clone()));
    threads.make_links_with(Arc::new(AgentLinks {
        rooms: Arc::clone(&rooms),
        shares: Arc::clone(&item_shares),
        bridge: Arc::clone(&bridge),
        stop: Arc::clone(&stop),
        guest: Arc::clone(&guest),
    }));
    let live_streams = Arc::new(streams::Streams::new(store_dir.clone()));
    let link_store = Arc::new(log_link::LogLinks::new(store_dir.clone()));
    // A stop the server never confirmed before Yoke quit, or a start a crash left half made, ends
    // now; a pause owed by a Stop made while offline goes too.
    if live_streams.unfinished().is_ok_and(|left| !left.is_empty())
        || live_streams.pause_pending(stop.is_stopped())
    {
        retry_stream_stops(Arc::clone(&live_streams), Arc::clone(&stop));
    }
    {
        // The global Stop pauses every live stream on its server, and Resume sets them live: a
        // stream is served without this Mac, so nothing else would hold it.
        let (streams, resumed) = (Arc::clone(&live_streams), Arc::clone(&stop));
        stop.subscribe(move |_| {
            let (streams, stop) = (Arc::clone(&streams), Arc::clone(&resumed));
            // It reads whether everything is stopped when it runs, so a Stop and a Resume close
            // together leave the streams as the later one asks.
            // one-shot: one try at each stream's pause or resume, and at each stop still owed
            std::thread::spawn(move || {
                let stopped = || stop.is_stopped();
                if streams.retry_once(&stopped, stream_api_at) {
                    retry_stream_stops(streams, stop);
                }
            });
        });
    }
    // Counts and sends only while the person shares usage; each step checks.
    usage::start(Arc::clone(&usage), Arc::clone(&stop));
    // Reports only while the person has it on in Settings → Integrations; each cycle checks.
    builder_index_report::start(Arc::clone(&bridge), Arc::clone(&stop), agent_sessions_homes);
    // Looks only while the host has it on in Settings; each look checks.
    commit_sessions::start(
        Arc::clone(&bridge),
        Arc::clone(&stop),
        every_agent_sessions_home,
    );
    let (forgetting, forgetting_store) = (Arc::clone(&item_shares), Arc::clone(&bridge));
    let forgetting_stop = Arc::clone(&stop);
    let item_share_refresh = {
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        item_share_snapshots::Refresh::new(
            Arc::clone(&item_shares),
            Arc::clone(&rooms),
            Arc::clone(&bridge),
            Arc::new(move || !host_work_paused(&s, &g)),
        )
    };
    stop.set_kitchens(Arc::clone(&bridge) as Arc<dyn stop::Kitchens>);
    // This Mac's node runs agents of its own: one key stops them too, from launch on.
    // A dev build leaves the installed app's node as it is until it starts an agent itself, and a
    // Stop the node didn't take shows on Stop's own bar until it does.
    let told = Arc::downgrade(&stop);
    let follower = node_local::Follower::new(
        yoked::contract::dir(&store::home()),
        || tauri::is_dev() || node_local::update(&store::home()),
        move |missed| {
            if let Some(stop) = told.upgrade() {
                stop.set_node_unconfirmed(missed);
            }
        },
    );
    if stop.is_stopped() {
        follower.set(true);
    }
    stop.subscribe(move |stopped| follower.set(stopped));
    node_server::follow_each_node(store_dir.clone());
    let cleanup_bridge = Arc::clone(&bridge);
    let cleanup_stop = Arc::downgrade(&stop);
    stop.subscribe(move |stopped| {
        if !stopped {
            if let Some(stop) = cleanup_stop.upgrade() {
                preview_cleanup::start(Arc::clone(&cleanup_bridge), stop);
            }
        }
    });
    preview_cleanup::start(Arc::clone(&bridge), Arc::clone(&stop));
    // Away copies and automatic Away tick here rather than on the window's timer, which a
    // hidden or napping window throttles. A failing tick is logged once until its error changes.
    // Moves one agent paused on a usage limit per tick to another account of the same person.
    let autoscaler = Arc::new(autoscale::Runner::new(bridge.store().dir()));
    let autoscale_watch = {
        let (b, s, g, r) = (
            Arc::clone(&bridge),
            Arc::clone(&stop),
            Arc::clone(&guest),
            Arc::clone(&autoscaler),
        );
        presence::PresenceLoop::new(autoscale::EVERY, move || {
            let paused = || host_work_paused(&s, &g);
            if let Err(e) = r.tick(
                &autoscale::Live {
                    b: &b,
                    paused: &paused,
                },
                limit_move::now_secs(),
            ) {
                applog::write(&format!("Automatic staffing: {e}"));
            }
        })
    };
    let build_cleanup_watch = {
        let (b, s, g) = (Arc::clone(&bridge), Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(build_cleanup::EVERY, move || {
            let dir = b.store().dir();
            let paused =
                || host_work_paused(&s, &g) || build_cleanup::pause(s.is_stopped(), dir).is_some();
            if let Err(e) = build_cleanup::tick(
                &build_cleanup::BUSY,
                &build_cleanup::Live(&b),
                dir,
                limit_move::now_secs(),
                &paused,
            ) {
                applog::write(&format!("Clearing finished build output: {e}"));
            }
        })
    };
    // Agents that crash start again while the window is hidden too, when it reads no status.
    let restart_watch = {
        let (b, s, g) = (Arc::clone(&bridge), Arc::clone(&stop), Arc::clone(&guest));
        let hosting = move || g.mode() == guest::Mode::Host;
        move || kitchen_revive::watch(&b, &s, kitchen_revive::LOOK_EVERY, hosting)
    };
    // The host's iMessages into the thread and to the Concierge, once each, while turned on.
    let imessage_watch = {
        let (b, g) = (Arc::clone(&bridge), Arc::clone(&guest));
        let t = Arc::clone(&threads);
        presence::PresenceLoop::new(imessage_inbound::EVERY, move || {
            let dir = b.store().dir().to_path_buf();
            let Some(on) = imessage_inbound::setting(&dir) else {
                return;
            };
            if !g.hosts(&on.project) {
                return;
            }
            let project = match b.store().get_project(&on.project) {
                Ok(p) => p,
                Err(e) => {
                    applog::write(&format!("The owner's iMessages: {e}"));
                    return;
                }
            };
            let source = imessage_inbound::PlowSource { b: &b };
            let mut deliver = |from: &chat::FromImessage, body: &str| {
                t.send_from_host(
                    &b,
                    &project.id,
                    &project,
                    None,
                    &chat::imessage_text(from, body),
                    None,
                    None,
                    &[],
                    false,
                    None,
                )
                .map(drop)
            };
            // The host is told in the thread, without the message's words, which only Yoke's own
            // refusals explain.
            let mut gave_up = |from: &chat::FromImessage, e: &BridgeError| {
                let why = match e {
                    BridgeError::Refused(why) => Some(why.as_str()),
                    _ => None,
                };
                let note = chat::imessage_undelivered_text(from.sent.as_deref(), why);
                if let Err(e) = t.record_notice(&project, None, None, &note) {
                    applog::write(&format!(
                        "The owner's iMessage {} couldn't be noted as undelivered: {e}",
                        from.message
                    ));
                }
            };
            if let Err(e) = imessage_inbound::tick(&dir, &source, &mut deliver, &mut gave_up) {
                applog::write(&format!("The owner's iMessages: {e}"));
            }
        })
    };
    let limit_watch = {
        let (b, s, g) = (Arc::clone(&bridge), Arc::clone(&stop), Arc::clone(&guest));
        let t = Arc::clone(&threads);
        presence::PresenceLoop::new(limit_move::WATCH_EVERY, move || {
            if g.mode() != guest::Mode::Host {
                return;
            }
            let live = limit_move::Live {
                b: &b,
                stop: &s,
                threads: Some(&t),
            };
            if let Err(e) = limit_move::move_next(&live, limit_move::now_secs(), "auto") {
                applog::write(&format!("Moving a limit-paused agent failed: {e}"));
            }
            // Each other Mac's kitchens move among that Mac's own accounts.
            let me = owners::current(&b);
            for host in limit_move::remote_hosts(&b).unwrap_or_default() {
                let remote = limit_move::Remote::new(&b, &s, &host, me.clone()).with_threads(&t);
                if let Err(e) = limit_move::move_next(&remote, limit_move::now_secs(), "auto") {
                    applog::write(&format!(
                        "Moving a limit-paused agent on {host} failed: {e}"
                    ));
                }
            }
        })
    };
    // Reviews new PR heads of Automatic projects with the local Knightwatch CLI.
    let knightwatch_runner = Arc::new(knightwatch_runner::Runner::new(bridge.store().dir()));
    let knightwatch_loop = {
        let (b, s, g) = (Arc::clone(&bridge), Arc::clone(&stop), Arc::clone(&guest));
        let runner = Arc::clone(&knightwatch_runner);
        presence::PresenceLoop::new(knightwatch_runner::EVERY, move || {
            if g.mode() != guest::Mode::Host {
                return;
            }
            let paused = || host_work_paused(&s, &g);
            runner.tick(&knightwatch_runner::Live {
                bridge: &b,
                paused: &paused,
            });
        })
    };
    // Notes when each task's block began, and tells the agents on a task's Informed list when it
    // becomes blocked or done.
    let informed_loop = {
        let (b, t, r) = (
            Arc::clone(&bridge),
            Arc::clone(&threads),
            Arc::clone(&rooms),
        );
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(task_informed::EVERY, move || {
            // Whether this Mac hosts a project is asked of each project, in the tick.
            let running = || !s.is_stopped();
            if !running() {
                return;
            }
            // Only this Mac's own: a remote project's list costs a `bd` run over SSH each time, so
            // its tasks are looked at when the window reads them.
            let read = |p: &store::Project| {
                let here = p.is_local() && g.hosts(&p.id) && running();
                here.then(|| beads::list_in_turn(&b, p).ok().map(ideas::without))
                    .flatten()
            };
            if let Err(e) = block_starts::tick(b.store(), read) {
                applog::write(&format!("when tasks were blocked: {e}"));
            }
            if let Err(e) = task_informed::tick(&b, &t, &r, &|id| g.hosts(id), &running) {
                applog::write(&format!("Informed agents: {e}"));
            }
        })
    };
    // Once an hour, has one of each project's agents audit the Concierge's answers to the host.
    let lead_audit_loop = {
        let (b, t) = (Arc::clone(&bridge), Arc::clone(&threads));
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(lead_audit::EVERY, move || {
            let running = || !s.is_stopped() && !b.config().no_ai_enabled;
            if !running() {
                return;
            }
            let projects: Vec<_> = match b.store().load_projects() {
                Ok(p) => p.unwrap_or_default(),
                Err(e) => return applog::write(&format!("Lead audit: {e}")),
            };
            let hosted: Vec<_> = projects.into_iter().filter(|p| g.hosts(&p.id)).collect();
            let live = lead_audit::Live {
                bridge: &b,
                threads: &t,
            };
            let path = lead_audit::path(b.store().dir());
            let on = b.config().lead_audit;
            if let Err(e) = lead_audit::tick(&live, &path, &hosted, on, &running, chat::now_ms()) {
                applog::write(&format!("Lead audit: {e}"));
            }
        })
    };
    // Tells each project's Concierge its project id and how to answer in Yoke, once per engine.
    let brief_loop = {
        let b = Arc::clone(&bridge);
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(concierge_brief::EVERY, move || {
            let running = || !s.is_stopped();
            if !running() {
                return;
            }
            if let Err(e) = concierge_brief::tick(&b, &|id| g.hosts(id), &running) {
                applog::write(&format!("Concierge briefs: {e}"));
            }
        })
    };
    // Tells each person in the chat when what they asked for there is out.
    let shipped_loop = {
        let (b, t) = (Arc::clone(&bridge), Arc::clone(&threads));
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(shipped_asks::EVERY, move || {
            let running = || !s.is_stopped();
            if !running() {
                return;
            }
            if let Err(e) = shipped_asks::tick(&b, &t, &|id| g.hosts(id), &running) {
                applog::write(&format!("Shipped asks: {e}"));
            }
        })
    };
    // Sends the lead of each project its agents' permission prompts, whatever the window shows.
    let prompt_loop = {
        let b = Arc::clone(&bridge);
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(prompt_route::EVERY, move || {
            let running = || !s.is_stopped();
            if let Err(e) = prompt_route::tick(&b, &|id| g.hosts(id), &running) {
                applog::write(&format!("Prompts for leads: {e}"));
            }
        })
    };
    // Keeps the bd copy of each moved project current from its project server.
    let bd_mirror_loop = {
        let b = Arc::clone(&bridge);
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(bd_mirror::EVERY, move || {
            let running = || !s.is_stopped();
            if !running() {
                return;
            }
            if let Err(e) = bd_mirror::tick(&b, &|id| g.hosts(id), &running) {
                applog::write(&format!("bd copies: {e}"));
            }
        })
    };
    // Keeps each hosted project's task store small enough for bd to open quickly.
    let tracker_upkeep_loop = {
        let b = Arc::clone(&bridge);
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        let upkeep = tracker_upkeep::Upkeep::default();
        presence::PresenceLoop::new(tracker_upkeep::EVERY, move || {
            let running = || !s.is_stopped();
            if !running() {
                return;
            }
            if let Err(e) = upkeep.tick(&b, &|id| g.hosts(id), &running) {
                applog::write(&format!("Task store upkeep: {e}"));
            }
        })
    };
    // Posts and reads the chat of each moved project on its project server, and tells the window,
    // once there is one, when its channels change.
    let chat_window = Arc::new(std::sync::OnceLock::<tauri::AppHandle>::new());
    let project_chat_loop = {
        let window = Arc::clone(&chat_window);
        let (b, t) = (Arc::clone(&bridge), Arc::clone(&threads));
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        presence::PresenceLoop::new(project_chat::EVERY, move || {
            let running = || !s.is_stopped();
            let changed = |project: &str| {
                if let Some(app) = window.get() {
                    use tauri::Emitter;
                    drop(app.emit("channels-changed", project));
                }
            };
            if let Err(e) = project_chat::tick(&b, &t, &|id| g.hosts(id), &running, &changed) {
                applog::write(&format!("chats on project servers: {e}"));
            }
        })
    };
    let presence_loop = {
        let (b, t, p) = (
            Arc::clone(&bridge),
            Arc::clone(&threads),
            Arc::clone(&presence),
        );
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        let last = std::sync::Mutex::new(String::new());
        presence::PresenceLoop::new(presence::TICK_EVERY, move || {
            if g.mode() != guest::Mode::Host {
                return;
            }
            let host = || !host_work_paused(&s, &g);
            let error = match p.tick(&b, &t, chat::now_ms(), &host) {
                Ok(_) => String::new(),
                Err(e) => e.to_string(),
            };
            let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
            if !error.is_empty() && *last != error {
                applog::write(&format!("Here/Away: {error}"));
            }
            *last = error;
        })
    };
    // Agents read Here/Away, and whose PRs may merge as the host's own do, from
    // `~/.yoke/presence.json` on their own Mac; its own loop, so an
    // asleep Mac's SSH timeout never delays an Away copy.
    let presence_for_agents = {
        let (b, p) = (Arc::clone(&bridge), Arc::clone(&presence));
        let (s, g) = (Arc::clone(&stop), Arc::clone(&guest));
        let copies = presence::AgentCopies::default();
        let logged = std::sync::Mutex::new(std::collections::BTreeMap::<String, String>::new());
        // The idle check and backlog drain scripts go to each agent Mac once a launch and
        // when the kitchen the app runs there changes, a failed write again after `AGENT_RETRY`.
        let scripts = std::sync::Mutex::new(std::collections::BTreeMap::<
            String,
            (bool, std::time::Instant),
        >::new());
        presence::PresenceLoop::new(presence::TICK_EVERY, move || {
            if host_work_paused(&s, &g) {
                return;
            }
            let go = || !host_work_paused(&s, &g);
            let Some((hosts, outcomes)) = b.publish_for_agents(&p, &copies, go) else {
                return;
            };
            let mut scripts = scripts.lock().unwrap_or_else(|e| e.into_inner());
            for h in &hosts {
                let done = b.keep_busy_is_current(h)
                    || scripts
                        .get(h)
                        .is_some_and(|(ok, at)| !*ok && at.elapsed() < presence::AGENT_RETRY);
                if done || !go() {
                    continue;
                }
                let wrote = b.publish_keep_busy(h);
                if let Err(e) = &wrote {
                    applog::write(&format!("Idle check scripts on {h}: {e}"));
                }
                scripts.insert(h.to_string(), (wrote.is_ok(), std::time::Instant::now()));
            }
            // Logged once until that Mac's error changes, it is written again or it leaves the
            // projects, not on every retry.
            let mut logged = logged.lock().unwrap_or_else(|e| e.into_inner());
            logged.retain(|h, _| hosts.contains(h));
            for (host, outcome) in outcomes {
                match outcome {
                    Ok(()) => {
                        logged.remove(&host);
                    }
                    Err(e) => {
                        let e = e.to_string();
                        if logged.get(&host) != Some(&e) {
                            applog::write(&format!("Here/Away for agents on {host}: {e}"));
                            logged.insert(host, e);
                        }
                    }
                }
            }
        })
    };
    let controls = Arc::new(control::Controls::new(
        store_dir,
        Arc::clone(&bridge),
        Arc::clone(&threads),
        Arc::clone(&stop),
    ));
    let paired = Arc::clone(&controls);
    let terminals = Arc::new(terminal::Terminals::new(terminal::Shell::login()));
    onepassword::follow(&stop, &onepassword::GATE);
    let gate = Arc::clone(&stop);
    let closing = Arc::clone(&terminals);
    let quitting = Arc::clone(&knightwatch_runner);
    let previews = Arc::new(page_preview::Previews::default());
    let stopping_previews = Arc::clone(&previews);
    stop.subscribe(move |stopped| {
        if stopped {
            stopping_previews.clear();
        }
    });
    let builder = tauri::Builder::default()
        .manage(autoscaler)
        .manage(usage)
        .manage(previews)
        .register_uri_scheme_protocol("yoke-preview", |context, request| {
            use tauri::Manager;
            let app = context.app_handle();
            let previews = app.state::<Arc<page_preview::Previews>>();
            let stopped = app.state::<Arc<stop::Stop>>().is_stopped();
            previews.response(request.uri().path().trim_start_matches('/'), stopped)
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .manage(JoinLink::default())
        .manage(Arc::new(remote_signin::RemoteSignins::default()))
        .manage(Arc::new(screen_video::Videos::default()))
        .manage(SharedItemLink::default())
        .manage(bridge)
        .manage(threads)
        .manage(presence)
        .manage(rooms)
        .manage(item_shares)
        .manage(live_streams)
        .manage(link_store)
        .manage(controls)
        .manage(guest)
        .manage(updater::Staged::default())
        .manage(Arc::new(repair_tools::Repairs::default()))
        .manage(Arc::clone(&terminals))
        .manage(Arc::clone(&stop))
        .manage(Arc::clone(&knightwatch_runner))
        .setup(move |app| {
            use tauri::{Emitter, Manager};
            use tauri_plugin_deep_link::DeepLinkExt;
            // A link opened Yoke, or reached it while it runs.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                keep_opened_links(app.handle(), &urls);
            }
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                drops::watch(&window)?;
            }
            let opened = app.handle().clone();
            app.deep_link()
                .on_open_url(move |e| keep_opened_links(&opened, &e.urls()));
            let b = Arc::clone(app.state::<Arc<KitchenBridge>>().inner());
            // A first launch can become a host without restarting. The listener
            // checks host mode, Stop and the opt-in file before binding.
            local_web::start(
                app.handle().clone(),
                Arc::clone(&b),
                Arc::clone(app.state::<Arc<guest::Guest>>().inner()),
                Arc::clone(app.state::<Arc<Threads>>().inner()),
                Arc::clone(&stop),
            );
            let held = Arc::clone(&stop);
            updater::spawn_checks(
                app.handle().clone(),
                move || !b.config().no_auto_update,
                move || held.is_stopped(),
            );
            stop_key_and_menu(app, &stop);
            capture_anywhere_key(app, &stop);
            match unblocker::Controller::new(
                Arc::clone(app.state::<Bridge>().inner()),
                Arc::clone(app.state::<Arc<Threads>>().inner()),
                Arc::clone(&joined),
                Arc::clone(&stop),
            ) {
                Ok(reviews) => {
                    let reviews = Arc::new(reviews);
                    reviews.begin(&stop);
                    app.manage(reviews);
                }
                Err(e) => eprintln!("yoke: automatic unblock reviews disabled: {e}"),
            }
            // Before anything connects, so a launch while stopped connects nothing.
            stop.govern(Arc::clone(&started) as Arc<dyn stop::Halt>);
            stop.govern(Arc::clone(&paired) as Arc<dyn stop::Halt>);
            stop.govern(Arc::clone(&joined) as Arc<dyn stop::Halt>);
            stop.govern(Arc::clone(&presence_loop) as Arc<dyn stop::Halt>);
            presence_loop.start();
            stop.govern(Arc::clone(&presence_for_agents) as Arc<dyn stop::Halt>);
            presence_for_agents.start();
            stop.govern(Arc::clone(&informed_loop) as Arc<dyn stop::Halt>);
            informed_loop.start();
            stop.govern(Arc::clone(&lead_audit_loop) as Arc<dyn stop::Halt>);
            lead_audit_loop.start();
            stop.govern(Arc::clone(&brief_loop) as Arc<dyn stop::Halt>);
            brief_loop.start();
            stop.govern(Arc::clone(&shipped_loop) as Arc<dyn stop::Halt>);
            shipped_loop.start();
            stop.govern(Arc::clone(&prompt_loop) as Arc<dyn stop::Halt>);
            prompt_loop.start();
            stop.govern(Arc::clone(&bd_mirror_loop) as Arc<dyn stop::Halt>);
            bd_mirror_loop.start();
            stop.govern(Arc::clone(&tracker_upkeep_loop) as Arc<dyn stop::Halt>);
            tracker_upkeep_loop.start();
            stop.govern(Arc::clone(&project_chat_loop) as Arc<dyn stop::Halt>);
            drop(chat_window.set(app.handle().clone()));
            project_chat_loop.start();
            let outbox_loop = outbox_loop(app.handle(), &stop);
            stop.govern(Arc::clone(&outbox_loop) as Arc<dyn stop::Halt>);
            outbox_loop.start();
            let shares = Arc::clone(app.state::<Bridge>().inner());
            stop.govern(
                Arc::new(bridge::ShareNotices(Arc::clone(&shares), Arc::clone(&stop)))
                    as Arc<dyn stop::Halt>,
            );
            if !stop.is_stopped() {
                let stop = Arc::clone(&stop);
                // one-shot: tells each Concierge once that its old share of agents is gone
                std::thread::spawn(move || shares.retire_shares(&|| stop.is_stopped()));
            }
            let accounts_bridge = Arc::clone(app.state::<Bridge>().inner());
            let tokens = Arc::clone(&accounts_bridge);
            // one-shot: deletes tokens no account has, then says whose the others are
            std::thread::spawn(move || {
                let root = account_launch::kitchen_root();
                let delete = account_launch::delete_token;
                account_signin::drop_leftover_tokens(tokens.store(), &root, delete);
                accounts::identify_tokens(tokens.store(), &root)
            });
            if !stop.is_stopped() {
                // one-shot: saved accounts trust the projects added since Yoke last looked
                std::thread::spawn(move || {
                    let folders = local_folders(&accounts_bridge).unwrap_or_default();
                    accounts::trust_folders(accounts_bridge.store(), &folders);
                });
            }
            let told = app.handle().clone();
            app.state::<Bridge>()
                .store()
                .on_action(move |project| drop(told.emit("project-action", project)));
            if !stop.is_stopped() {
                let b = Arc::clone(app.state::<Bridge>().inner());
                let (s, g) = (Arc::clone(&stop), Arc::clone(&hooks_guest));
                // one-shot: looks once at each project's folder, and ends early on Stop
                std::thread::spawn(move || {
                    codex_hooks::clean_all(&b, &|id| g.hosts(id), &|| !s.is_stopped())
                });
            }
            let sketches = Arc::clone(app.state::<Bridge>().inner());
            // one-shot: deletes the sketches removed over a day ago, whose Undo has ended
            std::thread::spawn(move || {
                sketch_history::drop_all_expired(sketches.store().dir(), chat::now_ms());
            });
            stop.govern(Arc::clone(&item_share_refresh) as Arc<dyn stop::Halt>);
            item_share_refresh.start();
            // Reads nothing until something watches a project.
            let facts = front_facts::Facts::new(
                Arc::clone(app.state::<Bridge>().inner()),
                Arc::clone(app.state::<Arc<Threads>>().inner()),
            );
            stop.govern(Arc::new(front_facts::Governed(Arc::clone(&facts))) as Arc<dyn stop::Halt>);
            app.manage(chat::InstantReplies::start(
                Arc::clone(app.state::<Bridge>().inner()),
                Arc::clone(app.state::<Arc<Threads>>().inner()),
                Arc::clone(&facts),
                Arc::clone(&stop),
            ));
            app.manage(facts);
            stop.govern(Arc::clone(&limit_watch) as Arc<dyn stop::Halt>);
            limit_watch.start();
            stop.govern(Arc::clone(&imessage_watch) as Arc<dyn stop::Halt>);
            imessage_watch.start();
            stop.govern(Arc::clone(&autoscale_watch) as Arc<dyn stop::Halt>);
            autoscale_watch.start();
            stop.govern(Arc::clone(&build_cleanup_watch) as Arc<dyn stop::Halt>);
            // One a quit or a crash left going hears of no Stop, so it is ended even while stopped.
            let cleaned = Arc::clone(app.state::<Bridge>().inner());
            if let Err(e) = build_cleanup::log_quit(cleaned.store().dir()) {
                applog::write(&format!("Clearing finished build output: {e}"));
            }
            match build_cleanup::unfinished(cleaned.store().dir(), limit_move::now_secs()) {
                Ok(left) if !left.is_empty() => {
                    // one-shot: ends once each is told, or an hour on
                    std::thread::spawn(move || {
                        let live = build_cleanup::Live(&cleaned);
                        build_cleanup::end(left, &live, cleaned.store().dir())
                    });
                }
                Ok(_) => {}
                Err(e) => applog::write(&format!("Clearing finished build output: {e}")),
            }
            build_cleanup_watch.start();
            // Not governed by Stop, on purpose: see `watch`.
            restart_watch();
            let review = Arc::clone(&knightwatch_runner);
            stop.set_cleanup(move || stop::Halt::halt(review.as_ref()));
            stop.govern(Arc::clone(&knightwatch_loop) as Arc<dyn stop::Halt>);
            knightwatch_loop.start();
            #[cfg(feature = "voice")]
            stop.govern(
                Arc::clone(app.state::<Arc<voice::VoiceState>>().inner()) as Arc<dyn stop::Halt>
            );
            #[cfg(all(feature = "voice", target_os = "macos"))]
            stop.govern(
                Arc::clone(app.state::<Arc<speech::Speech>>().inner()) as Arc<dyn stop::Halt>
            );
            #[cfg(all(feature = "voice", target_os = "macos"))]
            voice::watch_lock_and_sleep(app.handle().clone());
            #[cfg(all(feature = "voice", target_os = "macos"))]
            voice::talk_key::watch(app.handle().clone());
            // one-shot: connects the saved control room, whose loop stop::spawn runs
            std::thread::spawn(move || paired.start_saved());
            let app = app.handle().clone();
            let told = app.clone();
            stop.watch(move || drop(told.emit("stop-changed", "")));
            let told = app.clone();
            let repairs = Arc::clone(app.state::<Arc<repair_tools::Repairs>>().inner());
            repairs.on_change(move || drop(told.emit("repair-asks", "")));
            repairs.follow(&stop);
            let told = app.clone();
            app.state::<Arc<Threads>>()
                .on_front_text(move |piece| drop(told.emit("front-line-text", piece)));
            let told = app.clone();
            app.state::<Arc<Threads>>()
                .on_change(move |thread| drop(told.emit("thread-changed", thread)));
            let told = app.clone();
            readings::start(
                Arc::clone(app.state::<Bridge>().inner()),
                Arc::clone(app.state::<Arc<Threads>>().inner()),
                &stop,
                Arc::new(move || drop(told.emit("readings-changed", ""))),
            );
            let a = app.clone();
            let c = app.clone();
            joined.start(
                Arc::new(move |id| drop(a.emit("guest-changed", id))),
                Arc::new(move || drop(c.emit("guest-canvas", ""))),
            );
            // Whatever the mode: a guest who leaves, or a first launch, may host in
            // this same run, and its rooms need the callback. A Mac that only joined has
            // no projects or saved rooms, so this starts nothing for one.
            // one-shot: connects the saved rooms, whose loops stop::spawn runs
            std::thread::spawn(move || {
                let c = app.clone();
                started.start_saved(
                    Arc::new(move |project: &str| drop(app.emit("room-changed", project))),
                    Arc::new(move |project: &str| drop(c.emit("room-canvas", project))),
                );
                // Finish revoking the shared links of projects removed before. While everything is
                // stopped this waits for the next launch.
                let projects = || {
                    let list = forgetting_store.store().load_projects().ok().flatten()?;
                    (!forgetting_stop.is_stopped())
                        .then(|| list.into_iter().map(|p| p.id).collect())
                };
                if let Err(e) =
                    forgetting.forget_removed(projects, &relay::base(), &relay::clerk_token())
                {
                    eprintln!("yoke: revoking removed projects' shared links: {e}");
                }
            });
            Ok(())
        });
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(page_crash::crashed);
    #[cfg(feature = "voice")]
    let (builder, voice_handler) = (builder.manage(voice::state()), voice::handler());
    #[cfg(all(feature = "voice", target_os = "macos"))]
    let (builder, speech_handler) = (builder.manage(speech::state()), speech::handler());
    // A new command here must also be listed in HOST_ONLY or GUEST_SAFE (above) and in
    // stop::REFUSED or stop::SAFE_WHILE_STOPPED; tests fail until it is.
    let core_handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            dm_conversations,
            dm_conversation,
            dm_read,
            dm_send,
            support_dm_block,
            support_dm_list,
            support_dm_send,
            support_dm_team,
            support_ticket_updates,
            dm_resend,
            dm_forget,
            dm_unforget,
            self_dm_list,
            self_dm_add,
            self_dm_delete,
            self_dm_undelete,
            deploy_inspect,
            merge_queue,
            merge_queue_jump,
            merge_queue_undo,
            deploy_note_read,
            deploy_note_save,
            deploy_merged_count,
            site_deploy_state,
            site_product_plan,
            site_access_set,
            worker_key_remove,
            worker_key_set,
            worker_keys,
            site_preview_open,
            site_deploy,
            page_preview_share,
            site_take_down,
            orphan_previews,
            orphan_take_down,
            fleet_read,
            site_roll_back,
            products,
            product_thumbnail,
            product_links,
            product_link_close,
            product_link_email,
            product_link_make,
            product_link_person_remove,
            product_link_remove,
            starter_ci_state,
            starter_ci_open,
            starter_ci_close,
            stop_state,
            stop_all,
            resume_all,
            stop_retry_reopen,
            stop_suspended_kitchens,
            relay_up,
            phone_pair,
            phone_devices,
            phone_unpair,
            auth_person,
            auth_available,
            auth_sign_in,
            auth_sign_out,
            auth_remove_mac,
            auth_delete_account,
            auth_projects,
            auth_project_read,
            auth_save_export,
            auth_photo,
            auth_set_name,
            auth_set_photo,
            auth_remove_photo,
            person_photo,
            auth_cancel_sign_in,
            attention::set_badge,
            attention::set_theme,
            attention::set_title,
            attention::notify,
            list_projects,
            add_project,
            change_memory_provider,
            open_local_web,
            sync_project_tasks,
            change_task_tracker,
            ensure_project_swarms,
            rename_project,
            set_chief,
            front_desks,
            set_front_desk,
            concierge_model,
            set_concierge_model,
            set_improving,
            remove_project,
            list_kitchens,
            kitchen_status,
            agents_can_start,
            start_agents,
            hand_out_work,
            repair_asks,
            repair_answer,
            has_beads,
            bd_init,
            kitchens_overview,
            machine_pair,
            machine_state,
            machine_unpair,
            machine_update,
            worker_setup,
            worker_contact,
            worker_trust,
            worker_authorize,
            worker_contact_undo,
            nearby_macs,
            worker_folders,
            worker_default_folder,
            team_offer,
            give_own_team,
            claude_pointer_offer,
            point_claude_md,
            last_project_action,
            team_shared_choice,
            undo_project_action,
            dismiss_project_action,
            chat_history,
            chat_image,
            picture_download,
            chat_send,
            chat_interrupt,
            hands_list,
            hands_refresh,
            hands_set_done,
            presence_state,
            presence_set,
            presence_configure,
            presence_destinations,
            presence_retry,
            chat_poll,
            chat_outbox,
            chat_record,
            chat_cancel,
            chat_ask_again,
            chat_react,
            chat_agent_action,
            agent_thread_post,
            beads_list,
            ideas_list,
            idea_create,
            idea_set_aside,
            idea_reopen,
            idea_undo,
            bead_show,
            bead_activity,
            bead_blocked_comments,
            bead_comments,
            bead_create,
            bead_set_priority,
            bead_write,
            accountable_list,
            accountable_set,
            epic_deploy_targets,
            epic_deploy_target_set,
            project_accountable,
            project_accountable_set,
            jobs_list,
            jobs_set,
            readings_list,
            reading_answer,
            reading_undo,
            urgent_look,
            urgent_lower,
            urgent_keep,
            urgent_undo,
            reading_retry,
            channels_latest,
            channels_list,
            message_timing_read,
            channel_add,
            channel_agents,
            channel_people,
            channel_remove,
            thread_move,
            thread_rename,
            jobs_start_over,
            jobs_status,
            jobs_accept,
            room_task_changes,
            room_accountable,
            arci_lists,
            arci_list_set,
            accountable_history,
            audit_download,
            audit_log,
            audit_message,
            audit_page,
            bead_field_changes,
            host_name,
            canvas_load,
            canvas_stamp,
            canvas_save,
            canvas_picture,
            canvas_send,
            canvas_export,
            open_url,
            calendar_open,
            pull_request,
            pull_request_stage,
            ship_board,
            open_spoken_content,
            open_storage,
            open_in_app,
            get_settings,
            capacity_estimate,
            autoscale_state,
            build_cleanup_state,
            autoscale_set,
            autoscale_kept,
            autoscale_undo,
            ai_status,
            set_ai_enabled,
            forget_builder_index,
            set_builder_index,
            set_builder_index_account,
            voices_get,
            voices_set,
            set_guidelines,
            set_risk_levels,
            set_autonomy_instructions,
            knightwatch_settings,
            set_knightwatch_mode,
            knightwatch_setup,
            install_knightwatch,
            knightwatch_pulls,
            knightwatch_review,
            set_replacements,
            set_bot_alias,
            set_sparkle,
            set_sparkle_key,
            allow_memory_agents,
            op_status,
            op_vaults,
            op_choose,
            env_list,
            env_backup,
            env_undo_backup,
            env_restore,
            env_undo_restore,
            env_delete_replaced,
            library_list,
            library_add,
            library_content,
            library_preview,
            library_open,
            library_add_attachment,
            library_add_sketch,
            library_download,
            library_edit,
            library_remove,
            library_restore,
            library_memory_available,
            library_make_memories,
            memory_read,
            room_memory,
            memories_last,
            memories_list,
            memory_save,
            memory_forget,
            memory_restore,
            memory_feedback,
            memory_noise,
            memory_others,
            memory_trash_others,
            remove_bot_alias,
            rename_bot_alias,
            list_plow_chats,
            start_plow_chat,
            set_plow_home,
            set_tool_path,
            accounts_list,
            codex_limits,
            account_add,
            account_sign_in_again,
            account_remove,
            account_stop_token,
            account_meter_on,
            account_trust,
            account_pending_done,
            account_accept,
            account_rename,
            account_keep_duplicate,
            account_signin_start,
            account_signin_poll,
            account_signin_code,
            account_signin_name,
            account_signin_cancel,
            remote_login_remove,
            remote_logins,
            remote_signin_start,
            remote_signin_poll,
            remote_signin_code,
            remote_signin_cancel,
            set_auto_update,
            set_switch_at,
            set_move_paused,
            set_backlog_sweep,
            set_lead_audit,
            agent_sessions,
            set_agent_sessions,
            set_commit_sessions,
            updater::app_version,
            report::help_tickets,
            report::report_preview,
            log_copy_text,
            log_link_delete,
            log_link_make,
            log_links,
            report::report_send,
            support_ticket_create,
            support_ticket_read,
            support_ticket_send,
            support_tickets_mine,
            support_team,
            log_ui,
            updater::update_schedule,
            updater::update_check,
            updater::update_restart,
            usage_count,
            usage_day,
            usage_noted,
            usage_sent_show,
            usage_set,
            usage_view,
            whatsnew::whats_new,
            whatsnew::whats_new_seen,
            bot_send,
            bot_poll,
            agent_aliases,
            set_agent_alias,
            session_members,
            session_launch,
            session_connect,
            session_disconnect,
            agent_peek,
            progress_pictures,
            room_pictures,
            check_in,
            check_ins,
            agent_brief,
            agent_type,
            agent_press,
            agent_prompts,
            agent_answer,
            agent_restart,
            agent_retire,
            agent_retire_finished,
            agent_hire,
            codex_accounts,
            node_agent_start,
            node_macs,
            node_pair,
            node_paired,
            node_revoke,
            node_unpair,
            node_agent_stop,
            node_agents,
            bd_mirror_now,
            bd_mirror_seen,
            agent_models,
            agent_move_paused,
            agent_last_move,
            agent_move_plan,
            agent_move_back,
            agent_keep_paused,
            agent_owner_assumed,
            agent_owner_claim,
            agent_instructions,
            agent_instructions_set,
            agent_autonomy,
            agent_autonomy_set,
            agent_autonomy_undo,
            project_link_add,
            project_link_remove,
            project_links,
            project_links_set,
            request_cap,
            request_cap_set,
            request_cap_undo,
            agent_instructions_reset,
            set_default_instructions,
            instruction_updates,
            instruction_update_accept,
            instruction_update_skip,
            instruction_update_undo,
            agent_paste_image,
            agent_attach_command,
            room_view,
            room_canvas_take,
            room_canvas_send,
            room_canvas_send_for,
            room_canvas_refuse,
            room_canvas_cursor,
            room_create,
            room_move,
            item_share_get,
            item_share_members_apart,
            item_share_create,
            stream_create,
            stream_dismiss_ended,
            stream_ended,
            stream_set_live,
            stream_set_visibility,
            stream_state,
            stream_stop,
            item_share_visibility,
            item_share_revoke,
            item_shares_made_before,
            item_shares_followed,
            item_share_update,
            room_owned,
            room_delete,
            room_invite,
            room_invite_email,
            room_join_request,
            room_link,
            room_invites,
            room_link_revoke,
            room_link_lasts,
            room_links_revoke_all,
            room_old_link_revoke,
            room_domains,
            room_domain_add,
            room_domain_remove,
            room_old_links,
            room_act,
            app_mode,
            choose_host,
            setup_status,
            setup_install,
            setup_open,
            guest_join,
            guest_view,
            guest_leave,
            guest_dismiss,
            guest_invite,
            guest_members,
            guest_channel_join,
            guest_hire,
            guest_answer_agent_ask,
            guest_offer_agent,
            guest_own_agent_start,
            guest_own_agent_stop,
            guest_own_agents,
            owner_agent_ask,
            guest_withdraw_agent,
            own_agents_here,
            guest_link,
            guest_links,
            guest_link_revoke,
            guest_canvas_take,
            guest_canvas_send,
            guest_canvas_ask,
            guest_canvas_cursor,
            take_join_link,
            take_shared_item_link,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            chat_attach,
            dropped_paths,
            pdf_pages,
            document_read,
            reveal_file,
            screenshot_access,
            screenshot_request_access,
            screenshot_take,
            selection_capture,
            share_hint,
            share_image,
            short_clip_record,
            screen_video_prepare,
            screen_video_recording,
            screen_video_reveal,
            screen_video_start,
            screen_video_stop,
            blog_list,
            blog_connect,
            blog_disconnect,
            blog_draft,
            blog_undo,
            drawing_save,
            sketch_draft,
            sketch_history,
            sketch_history_keep,
            sketch_history_remove,
            sketch_history_removed,
            sketch_history_restore,
            sketch_history_scene,
            sketch_scene,
            page_preview_open,
            screenshot_open_settings,
        ]);
    let modes = Arc::clone(&modes_of);
    builder
        .invoke_handler(move |invoke| {
            if let Some(e) =
                host_only_refusal(&modes, invoke.message.command(), invoke.message.payload())
            {
                invoke.resolver.reject(e);
                return true;
            }
            if let Some(e) = stopped_refusal(gate.is_stopped(), invoke.message.command()) {
                invoke.resolver.reject(e);
                return true;
            }
            #[cfg(feature = "voice")]
            if invoke.message.command().starts_with("voice_") {
                return voice_handler(invoke);
            }
            #[cfg(all(feature = "voice", target_os = "macos"))]
            if invoke.message.command().starts_with("tts_") {
                return speech_handler(invoke);
            }
            core_handler(invoke)
        })
        // A window's terminals end with it.
        .on_window_event(move |w, e| {
            if let tauri::WindowEvent::Destroyed = e {
                closing.close_window(w.label());
            }
        })
        .build(context)
        .expect("error while running Yoke")
        .run(move |_, event| {
            // A review the CLI is running would outlive Yoke; it runs again at the next launch.
            if let tauri::RunEvent::Exit = event {
                quitting.quit();
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_start_on_this_macs_node_names_the_saved_account_it_was_given() {
        let rig = crate::bridge::tests::Rig::new();
        let sent = |account| {
            let on = (Some("codex"), None, Some("high"), account);
            super::node_start(&rig.bridge, "p1", "scout", "/garden", on).unwrap()
        };
        let params = sent(Some("acc-9"));
        let got = ["account", "runtime", "effort", "project"].map(|k| params[k].as_str().unwrap());
        assert_eq!(got, ["acc-9", "codex", "high", "p1"]);
        // This Mac's own login is what a start that names no account runs on.
        for own in [None, Some("codex-default")] {
            assert!(sent(own).get("account").is_none(), "{own:?}");
        }
    }

    #[test]
    fn a_kitchen_that_is_down_reaches_the_window_by_kind() {
        use super::{kitchen_revive::Down, BridgeError};
        let kind = |down| super::revive_error(down).kind;
        let hint = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open";
        assert_eq!(
            [
                kind(Down::NotRunning(format!("{hint} --resume in /x"))),
                kind(Down::Error(BridgeError::Failed(format!("{hint} in /x")))),
                kind(Down::Error(BridgeError::Failed("ERR_KITCHEN busy".into()))),
            ],
            ["not_running", "kitchen_closed", "failed"]
        );
    }

    #[test]
    fn tasks_a_host_hasnt_sent_reach_the_window_as_not_ready() {
        for why in [super::guest::TASKS_NOT_SENT, super::guest::TASKS_LEFT_OUT] {
            let told = super::from_room::<()>(Err(why.into())).unwrap_err();
            assert_eq!(
                (told.kind.as_str(), told.message.as_str()),
                ("not_ready", why)
            );
        }
        let other = super::from_room::<()>(Err("not this project".into())).unwrap_err();
        assert_eq!(other.kind, "failed");
    }

    #[test]
    fn a_shared_project_with_no_agents_running_is_not_an_empty_list() {
        let open = serde_json::json!({"kitchen_id": "k", "agents": []});
        assert_eq!(super::shared_status(open.clone()), open);
        let fern = serde_json::json!([{"name": "fern", "runtime": "codex"}]);
        let closed = serde_json::json!({"agents": [], "closed": true, "owner_agents": fern});
        let told = super::shared_status(closed);
        assert_eq!(told["kind"], "agents_closed");
        assert_eq!(told["owner_agents"], fern);
        assert!(told.get("agents").is_none());
    }

    #[test]
    fn a_sign_in_refused_for_its_server_reaches_the_window_in_its_own_words() {
        let e = super::UiError::from(super::auth::AuthError::NotCovered(
            "https://my.server".into(),
        ));
        assert_eq!(e.kind, "account");
        assert!(
            e.message.contains("isn't for https://my.server"),
            "{}",
            e.message
        );
    }

    #[test]
    fn support_names_a_server_the_sign_in_is_not_for_and_has_no_one_when_signed_out() {
        use super::{auth::AuthError, support_answer};
        let refused = AuthError::NotCovered("https://yoke.is".into());
        assert_eq!(
            support_answer(Err(refused.clone())),
            Err(refused.to_string())
        );
        assert_eq!(support_answer(Err(AuthError::SignedOut)), Ok(None));
    }

    #[test]
    fn a_node_action_refused_for_its_server_names_it() {
        use super::{auth::AuthError, node_sign_in, BridgeError};
        let named = node_sign_in(AuthError::NotCovered("https://my.server".into()));
        assert!(
            matches!(&named, BridgeError::Invalid(m) if m.contains("https://my.server")),
            "{named:?}"
        );
    }

    #[test]
    fn an_agents_autonomy_is_its_persons_who_may_have_said_an_earlier_account_was_theirs() {
        use crate::owners::{claim, hired, tests::SIGNED_IN, Who};
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let who = || crate::owners::current(&rig.bridge);
        let may = |cook: &str| match super::own_agent(&rig.bridge, who(), "p", cook) {
            Ok(()) => true,
            Err(e) => {
                assert!(e.to_string().contains("can change its autonomy"), "{e}");
                false
            }
        };
        // `old` is under their earlier account, the same address verified; `named` and `twin` are
        // under accounts that only go by their address or name.
        let me = crate::owners::tests::sign_in_again(store, "p", "old", "named");
        let account = |id: &str| Who {
            user_id: Some(id.into()),
            ..me.clone()
        };
        hired(store, "p", "now", Some(me.clone())).unwrap();
        hired(store, "p", "twin", Some(account("user_twin"))).unwrap();
        let pat = Who {
            name: "Pat".into(),
            user_id: Some("user_pat".into()),
        };
        hired(store, "p", "pat", Some(pat)).unwrap();
        let mac = Who {
            user_id: None,
            ..me.clone()
        };
        hired(store, "p", "mac", Some(mac)).unwrap();
        assert!(may("now") && may("old") && may("unrecorded"));
        assert!(!may("pat") && !may("mac"));

        assert!(!may("named"), "not answered yet");
        let answer = |yours| claim(store, "user_now", "user_other", yours).unwrap();
        answer(Some(false));
        assert!(!may("named"), "they said it isn't theirs");
        // Their no stands though the same address is verified for that account later.
        let file = store.dir().join("owners.json");
        let before = crate::owners::load(store).unwrap();
        let mut verified = before.clone();
        let address = ("user_other".to_string(), "dro@example.com".to_string());
        verified.accounts.extend([address]);
        crate::store::write_json(&file, &verified).unwrap();
        assert!(may("old") && !may("named"));
        crate::store::write_json(&file, &before).unwrap();
        answer(None);
        assert!(!may("named"), "they took the answer back");
        answer(Some(true));
        assert!(may("named"));
        assert!(!may("twin"), "a yes covers one account");
        // The record still says which account it was.
        let kept = crate::owners::load(store).unwrap().projects["p"]["named"].clone();
        assert_eq!(kept.who.user_id.as_deref(), Some("user_other"));

        // With an unverified address, the shared address proves nothing.
        let edit = |change: &dyn Fn(&mut crate::auth::Person)| {
            SIGNED_IN.with(|p| change(p.borrow_mut().as_mut().unwrap()));
        };
        edit(&|p| p.email_verified = false);
        assert!(may("now") && !may("old"));

        // Someone else of the same name signs in here: that yes was the first person's.
        edit(&|p| {
            p.user_id = "user_ana".into();
            p.email = "ana@example.com".into();
            p.email_verified = true;
        });
        assert!(!may("now") && !may("old") && !may("named"));
        SIGNED_IN.with(|p| *p.borrow_mut() = None);

        // With nobody signed in, only agents recorded so under this Mac's name.
        for (cook, name) in [
            ("this-mac", rig.bridge.host_author().name),
            ("other-mac", "Someone else".into()),
        ] {
            let who = Who {
                name,
                user_id: None,
            };
            hired(store, "p", cook, Some(who)).unwrap();
        }
        assert!(may("this-mac") && !may("other-mac"));
        assert!(!may("now") && !may("named"));

        // Only then does the refusal say to log in, and only where an account is what's missing.
        let refused = |me: Option<Who>, cook: &str| {
            let e = super::own_agent(&rig.bridge, me, "p", cook).unwrap_err();
            e.to_string()
        };
        let only = "Only DROdio, whose agent now is, can change its autonomy.";
        let log_in = format!("Log in to Yoke to change this. {only}");
        assert_eq!(refused(who(), "now"), log_in);
        assert!(refused(who(), "other-mac").starts_with("Only Someone else,"));
        assert_eq!(refused(Some(account("user_ana")), "now"), only);
        assert_eq!(refused(None, "now"), only, "a sign-in that can't be read");
    }

    #[test]
    fn the_stream_stop_retry_backs_off_and_starts_over_for_new_work() {
        let waits: Vec<u64> =
            std::iter::successors(Some(30), |w| Some(super::next_stream_retry(*w, false)))
                .take(7)
                .collect();
        assert_eq!(waits, vec![30, 60, 120, 240, 480, 600, 600]);
        assert_eq!(super::next_stream_retry(600, true), 30);
    }

    #[test]
    fn a_live_stream_on_an_untrusted_relay_is_forgotten_without_asking_it() {
        use crate::streams::{StreamApi, StreamState, Streams};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let d = tempfile::tempdir().unwrap();
        // Well-formed ids, so nothing but the trust check keeps a request back.
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let saved: Vec<_> = [&a, &b]
            .iter()
            .map(|id| {
                serde_json::json!({
                    "id": id, "project": "p", "relay": relay, "room": "r", "token": "00",
                    "visibility": "anyone", "hide": true, "stopping": false, "confirmed": true,
                    "paused": false,
                })
            })
            .collect();
        std::fs::write(
            d.path().join(crate::streams::FILE),
            serde_json::to_string(&saved).unwrap(),
        )
        .unwrap();
        let streams = Streams::new(d.path().to_path_buf());
        let asked = std::sync::Arc::new(AtomicUsize::new(0));
        let token: crate::relay::Token = {
            let asked = std::sync::Arc::clone(&asked);
            std::sync::Arc::new(move |_| {
                asked.fetch_add(1, Ordering::SeqCst);
                Ok("tok".into())
            })
        };
        let api_at = |relay: &str, room: &str| {
            Ok(super::stream_api_with(
                relay,
                room,
                "https://yoke.is",
                token.clone(),
            ))
        };
        let quiet = |when: &str| {
            assert_eq!(
                l.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock,
                "nothing reached the relay: {when}"
            );
            assert_eq!(asked.load(Ordering::SeqCst), 0, "no sign-in read: {when}");
        };
        let states = || -> Vec<(String, StreamState)> {
            let views = streams.list("p").unwrap();
            views.into_iter().map(|v| (v.id, v.state)).collect()
        };

        // The global Stop can't pause them, so they still read as live and nothing is owed.
        let owed = streams.retry_once(&|| true, api_at);
        quiet("everything stopped");
        assert!(!owed);
        assert_eq!(
            states(),
            [
                (a.clone(), StreamState::Live),
                (b.clone(), StreamState::Live)
            ]
        );

        assert!(streams.list("p").unwrap().iter().all(|v| v.other_server));

        // Who can watch can't be changed, and nothing is left saying a change is unconfirmed.
        let file = || std::fs::read_to_string(d.path().join(crate::streams::FILE)).unwrap();
        let before = file();
        let api = api_at(&relay, "r").unwrap();
        let members = crate::item_shares::Visibility::Members;
        assert_eq!(
            streams.set_visibility("p", &a, members, &api, &|| false),
            Err("This live stream is on a server Yoke doesn't use. Stop it to forget it on this Mac.".into())
        );
        quiet("who can watch");
        assert_eq!(file(), before);

        // Stop forgets the one it is for.
        assert_eq!(streams.stop("p", &a, &api).unwrap(), None);
        quiet("stop");
        assert_eq!(states(), [(b.clone(), StreamState::Live)]);

        // One marked to be ended is forgotten by the retry, which then has nothing left to do.
        streams.end_project("p").unwrap();
        let owed = streams.retry_once(&|| false, api_at);
        quiet("retry");
        assert!(!owed);
        assert_eq!(states(), []);

        let log = std::fs::read_to_string(d.path().join(crate::rooms::LINK_LOG)).unwrap();
        let actions: Vec<_> = log
            .lines()
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["action"].clone())
            .collect();
        assert_eq!(actions, ["stream_forget", "stream_forget"]);

        // The app's own lookup makes the same check.
        assert!(!super::stream_api_at(&relay, "r").unwrap().may_ask());
        assert!(super::stream_api_at("https://yoke.is", "r")
            .unwrap()
            .may_ask());
    }

    use super::{guest_may, UiError, GUEST_SAFE, HOST_ONLY};

    /// A hosted project with a room on a stand-in relay, whose agents' links the app makes.
    struct LinkDesk {
        home: tempfile::TempDir,
        bridge: std::sync::Arc<crate::bridge::KitchenBridge>,
        threads: crate::chat::Threads,
        shares: std::sync::Arc<crate::item_shares::Shares>,
        p: crate::store::Project,
        room: crate::room::Room,
        relay: String,
        requests: std::sync::mpsc::Receiver<String>,
        fail_next_post: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl LinkDesk {
        const ROOM: &'static str = "0123456789abcdef0123456789abcdef";

        /// `members` are who the room lists, let in.
        fn new(members: &[&str]) -> LinkDesk {
            use std::io::Write as _;
            use std::sync::{mpsc, Arc};
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let relay = format!("http://{}", l.local_addr().unwrap());
            let (seen, requests) = mpsc::channel();
            let fail_next_post = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let fail = Arc::clone(&fail_next_post);
            std::thread::spawn(move || {
                for socket in l.incoming() {
                    let mut socket = socket.unwrap();
                    let request = crate::relay::read_whole(&mut socket);
                    let status = if request.starts_with("DELETE ") {
                        "204 No Content"
                    } else if fail.swap(false, std::sync::atomic::Ordering::SeqCst) {
                        "503 Service Unavailable"
                    } else {
                        "201 Created"
                    };
                    let reply = crate::relay::json_reply(status, "");
                    let _ = socket.write_all(reply.as_bytes());
                    if seen.send(request).is_err() {
                        return;
                    }
                }
            });
            let rig = crate::bridge::tests::Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[
                    {"name":"sous","role":"sous","state":"idle","backend":"claude"},
                    {"name":"eng1","role":"eng","state":"idle","backend":"codex"}]}"#,
            );
            // Its tasks are what `list.json` beside it says.
            let folder = rig.dir.path().join("project");
            std::fs::create_dir_all(folder.join(".beads")).unwrap();
            std::fs::write(rig.dir.path().join("list.json"), "[]").unwrap();
            let folder = folder.to_str().unwrap();
            let p = rig.project(crate::store::LOCAL, "ad", folder);
            let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
            let crate::bridge::tests::Rig { dir: home, bridge } = rig;
            let bridge = Arc::new(bridge);
            let dir = bridge.store().dir().to_path_buf();
            let mut room = crate::room::new_room(&p.id, &relay, Self::ROOM, "org_1", 0);
            room.members = (members.iter())
                .map(|name| crate::room::Member {
                    id: format!("user_{}", name.len()),
                    name: name.to_string(),
                    admitted: true,
                    ..Default::default()
                })
                .collect();
            crate::room::HostRoom::new(&dir, room.clone()).unwrap();
            let shares = Arc::new(crate::item_shares::Shares::new(dir.clone()));
            let threads = crate::chat::Threads::new(&dir);
            threads.make_links_with(Arc::new(super::AgentLinks {
                rooms: Arc::new(crate::rooms::Rooms::at(&dir, Arc::clone(&bridge), &relay)),
                shares: Arc::clone(&shares),
                bridge: Arc::clone(&bridge),
                stop: Arc::new(crate::stop::Stop::load(&dir)),
                guest: Arc::new(crate::guest::Guest::new(dir)),
            }));
            LinkDesk {
                home,
                bridge,
                threads,
                shares,
                p,
                room,
                relay,
                requests,
                fail_next_post,
            }
        }

        /// The owner, Pat, writes `text` as message `id`.
        fn say(&self, id: &str, text: &str) {
            let event = serde_json::json!({
                "type": "sent", "id": id, "at": crate::chat::now_ms(), "text": text,
                "to": self.p.id, "label": "AD",
                "author": crate::chat::Author { name: "Pat".into(), ..Default::default() },
            });
            let event = serde_json::from_value(event).unwrap();
            self.threads.append(&self.p.id, &[event]).unwrap();
        }

        /// What an agent finds beside its request `file` for `what`, asked for in message `m2`: the
        /// link's note, and why there is none.
        fn ask(&self, file: &str, what: &str) -> (Option<String>, Option<String>) {
            self.ask_after("m2", file, what)
        }

        fn ask_after(
            &self,
            asked: &str,
            file: &str,
            what: &str,
        ) -> (Option<String>, Option<String>) {
            let outbox = self.home.path().join(".yoke/outbox").join(&self.p.id);
            std::fs::create_dir_all(&outbox).unwrap();
            let body = format!(r#"{{"from":"AD","asked":"msg-{asked}",{what}}}"#);
            let text = format!("<!-- yoke:secret-link -->\n{body}");
            std::fs::write(outbox.join(file), text).unwrap();
            self.threads.outbox(&self.bridge, &self.p.id).unwrap();
            let beside = |kind: &str| {
                std::fs::read_to_string(outbox.join("sent").join(format!("{file}.{kind}"))).ok()
            };
            (beside("link"), beside("why"))
        }

        fn ask_reopened(&self, file: &str, what: &str) -> (Option<String>, Option<String>) {
            let outbox = self.home.path().join(".yoke/outbox").join(&self.p.id);
            let text = format!(
                "<!-- yoke:secret-link -->\n{{\"from\":\"AD\",\"asked\":\"msg-m2\",{what}}}"
            );
            std::fs::write(outbox.join(file), text).unwrap();
            self.reopened_threads()
                .outbox(&self.bridge, &self.p.id)
                .unwrap();
            let left = |kind: &str| {
                std::fs::read_to_string(outbox.join(format!("sent/{file}.{kind}"))).ok()
            };
            (left("link"), left("why"))
        }

        fn request(&self) -> String {
            let soon = std::time::Duration::from_secs(4);
            self.requests.recv_timeout(soon).unwrap()
        }

        fn link_maker(&self) -> super::AgentLinks {
            let dir = self.bridge.store().dir();
            super::AgentLinks {
                rooms: std::sync::Arc::new(crate::rooms::Rooms::at(
                    dir,
                    std::sync::Arc::clone(&self.bridge),
                    &self.relay,
                )),
                shares: std::sync::Arc::new(crate::item_shares::Shares::new(dir.to_path_buf())),
                bridge: std::sync::Arc::clone(&self.bridge),
                stop: std::sync::Arc::new(crate::stop::Stop::load(dir)),
                guest: std::sync::Arc::new(crate::guest::Guest::new(dir.to_path_buf())),
            }
        }

        fn reopened_threads(&self) -> crate::chat::Threads {
            let threads = crate::chat::Threads::new(self.bridge.store().dir());
            threads.make_links_with(std::sync::Arc::new(self.link_maker()));
            threads
        }
    }

    /// The JSON the relay was sent in `request`.
    fn sent_to_relay(request: &str) -> serde_json::Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    /// The snapshot in what the relay was sent, opened with the key of `url`.
    fn opened_with(url: &str, sent: &serde_json::Value) -> serde_json::Value {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
        use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
        let key = B64.decode(url.split_once("#k=").unwrap().1).unwrap();
        let mut sealed = B64.decode(sent["sealed"].as_str().unwrap()).unwrap();
        let nonce = Nonce::try_assume_unique_for_key(&sealed[..12]).unwrap();
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).unwrap());
        let plain = key.open_in_place(nonce, Aad::empty(), &mut sealed[12..]);
        serde_json::from_slice(plain.unwrap()).unwrap()
    }

    /// An agent's outbox file, read by the app's own code, puts one sealed message on the relay for
    /// members only and gives the agent the link that opens it: the one the Share dialog then shows.
    #[test]
    fn an_agents_outbox_file_makes_the_link_the_share_dialog_shows() {
        use crate::item_shares::{Kind, Target, Visibility};
        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that anyone can open");
        let (link, why) = d.ask("a.md", r#""message":"msg-m1""#);
        assert_eq!(why, None);
        let url = link.unwrap().lines().next().unwrap().to_string();
        let room = LinkDesk::ROOM;
        assert!(url.starts_with(&format!("{}/s/{room}/", d.relay)));
        let request = d.request();
        assert!(request.starts_with(&format!("POST /api/rooms/{room}/shares/")));
        let key = url.split_once("#k=").unwrap().1;
        assert!(!request.contains(key), "the key stays here");
        let sent = sent_to_relay(&request);
        assert_eq!(sent["visibility"], "members");
        let plain = opened_with(&url, &sent);
        assert_eq!(plain["text"], "Ship it on Friday");
        assert_eq!(plain["title"], "Message from Pat");

        // What the Share dialog reads for that message.
        let target = Target {
            kind: Kind::Message,
            id: "m1".into(),
        };
        let shown = || d.shares.get(&d.p.id, &target, &d.room).unwrap().unwrap();
        assert!(shown().url == url && shown().visibility == Visibility::Members);

        // Asked again, the same link; asked wider, the host's link is left as it is.
        let (again, _) = d.ask("b.md", r#""message":"msg-m1""#);
        assert_eq!(again.unwrap().lines().next(), Some(url.as_str()));
        let (wider, why) = d.ask("c.md", r#""message":"msg-m1","visibility":"anyone""#);
        assert_eq!(wider, None);
        assert!(why
            .unwrap()
            .contains("already has a link with other settings"));
        assert!(shown().url == url && shown().visibility == Visibility::Members);
        assert!(
            d.requests.try_recv().is_err(),
            "nothing more went to the relay"
        );
        let log = d
            .bridge
            .store()
            .dir()
            .join(format!("audit/{}.jsonl", d.p.id));
        let log = std::fs::read_to_string(log).unwrap();
        assert_eq!(log.matches("made a secret link to msg-m1").count(), 1);
        assert_eq!(
            log.matches("was given the secret link to msg-m1").count(),
            1
        );
        assert!(!log.contains("#k="));
    }

    #[test]
    fn a_resumed_link_request_stays_with_its_first_result() {
        use crate::item_shares::{Kind, Target, Visibility};
        for replaced in [false, true] {
            let d = LinkDesk::new(&[]);
            d.say("m1", "Ship it on Friday");
            d.say("m2", "Make me a link to that");
            let target = Target {
                kind: Kind::Message,
                id: "m1".into(),
            };
            let live = || d.shares.get(&d.p.id, &target, &d.room).unwrap();
            let outbox = d.home.path().join(".yoke/outbox").join(&d.p.id);
            std::fs::create_dir_all(&outbox).unwrap();
            std::fs::write(outbox.join("a.md"),
                "<!-- yoke:secret-link -->\n{\"from\":\"AD\",\"asked\":\"msg-m2\",\"message\":\"msg-m1\"}").unwrap();
            d.threads
                .outbox_while(&d.bridge, &d.p.id, &|| live().is_none())
                .unwrap();
            let original = live().expect("the first link was made").url;
            assert!(d.request().starts_with("POST "));
            assert!(outbox.join("claimed/a.md").exists());
            assert!(!outbox.join("sent/a.md.link").exists());
            let api = crate::relay::Api::with_token(
                &d.room,
                std::sync::Arc::new(|_| Ok("host-token".into())),
            );
            d.shares.revoke(&d.p.id, &target, &d.room, &api).unwrap();
            assert!(d.request().starts_with("DELETE "));
            assert!(live().is_none());
            if replaced {
                let snapshot = crate::item_share_snapshots::message_snapshot(
                    &target,
                    "Message from Pat".into(),
                    "Ship it on Friday".into(),
                )
                .unwrap();
                d.shares
                    .create(
                        &d.p.id,
                        &target,
                        &snapshot,
                        Visibility::Members,
                        true,
                        &d.room,
                        &api,
                        &|| true,
                    )
                    .unwrap();
                assert!(d.request().starts_with("POST "));
                assert_ne!(live().unwrap().url, original);
            }
            let before_resume = live().map(|l| l.url);
            let reopened = d.reopened_threads();
            reopened.outbox(&d.bridge, &d.p.id).unwrap();
            assert!(
                !outbox.join("sent/a.md.link").exists(),
                "no different result is given"
            );
            let why = std::fs::read_to_string(outbox.join("sent/a.md.why")).unwrap();
            assert_eq!(why, "No link was given: the link for this request is no longer available. Ask the owner for a new request.\n");
            assert!(!outbox.join("claimed/a.md").exists());
            assert_eq!(live().map(|l| l.url), before_resume);
            reopened.outbox(&d.bridge, &d.p.id).unwrap();
            assert!(d.requests.try_recv().is_err(), "Resume creates nothing");
            let log = crate::audit::read(d.bridge.store().dir(), &d.p.id).unwrap();
            assert!(log.entries.iter().all(|e| e.kind != "secret_link"));
            let records = d.bridge.store().dir().join("agent-link-results");
            let record = std::fs::read_dir(records)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let saved = std::fs::read_to_string(&record).unwrap();
            assert!(!saved.contains(&original) && !saved.contains("#k="));
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(record).unwrap().permissions().mode() & 0o777,
                0o600
            );

            // A different file still answers the same request by the owner.
            let (link, why) = d.ask("b.md", r#" "message": "msg-m1" "#);
            assert!(link.is_none());
            assert!(why
                .unwrap()
                .contains("the link for this request is no longer available"));
            assert!(d.requests.try_recv().is_err());

            // The owner can ask again, and the new request has its own result.
            d.say("m3", "Make me a link to that");
            std::fs::write(outbox.join("c.md"), "<!-- yoke:secret-link -->\n{\"from\":\"AD\",\"asked\":\"msg-m3\",\"message\":\"msg-m1\"}").unwrap();
            reopened.outbox(&d.bridge, &d.p.id).unwrap();
            let link = std::fs::read_to_string(outbox.join("sent/c.md.link")).unwrap();
            assert_ne!(link.lines().next(), Some(original.as_str()));
            if !replaced {
                assert!(d.request().starts_with("POST "));
            }
            assert!(d.requests.try_recv().is_err());
        }
    }

    /// Stop as an agent's link is made leaves the agent and the audit log nothing. After Resume the
    /// agent gets that link, or, if its request was cancelled meanwhile, a reason that is true
    /// though the link is live.
    #[test]
    fn a_link_made_as_stop_comes_is_given_and_logged_only_after_resume() {
        use crate::item_shares::{Kind, Target};
        for cancelled in [false, true] {
            let d = LinkDesk::new(&[]);
            d.say("m1", "Ship it on Friday");
            d.say("m2", "Make me a link to that");
            let target = Target {
                kind: Kind::Message,
                id: "m1".into(),
            };
            let live = || d.shares.get(&d.p.id, &target, &d.room).unwrap();
            let outbox = d.home.path().join(".yoke/outbox").join(&d.p.id);
            std::fs::create_dir_all(&outbox).unwrap();
            let body = r#"{"from":"AD","asked":"msg-m2","message":"msg-m1"}"#;
            let text = format!("<!-- yoke:secret-link -->\n{body}");
            std::fs::write(outbox.join("a.md"), text).unwrap();
            let left = |file: &str| std::fs::read_to_string(outbox.join(file)).ok();
            let log = d.bridge.store().dir().join("audit");
            let log = log.join(format!("{}.jsonl", d.p.id));
            let logged = || std::fs::read_to_string(&log).unwrap_or_default();

            // Everything is stopped from the moment the link is there.
            let running = || live().is_none();
            (d.threads.outbox_while(&d.bridge, &d.p.id, &running)).unwrap();
            let url = live().expect("the link was made").url;
            assert!(left("claimed/a.md").is_some());
            assert!(left("claimed/a.md.link").is_none() && left("sent/a.md.link").is_none());
            assert!(!logged().contains("secret link"));

            if cancelled {
                let event = serde_json::json!({ "type": "cancelled", "id": "m2", "at": 1 });
                let event = serde_json::from_value(event).unwrap();
                d.threads.append(&d.p.id, &[event]).unwrap();
            }
            d.reopened_threads().outbox(&d.bridge, &d.p.id).unwrap();
            let (link, why) = (left("sent/a.md.link"), left("sent/a.md.why"));
            let given = logged().matches("made a secret link to msg-m1").count();
            if cancelled {
                let said =
                    "No link was given: the owner cancelled the message that asked for it.\n";
                assert_eq!((link, why.as_deref(), given), (None, Some(said), 0));
            } else {
                assert_eq!(link.unwrap().lines().next(), Some(url.as_str()));
                assert_eq!((why, given), (None, 1));
            }
            assert_eq!(live().unwrap().url, url);
            d.request();
            assert!(d.requests.try_recv().is_err(), "one link in all");
            assert!(!logged().contains("#k="));
        }

        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that");
        assert!(d.ask("a.md", r#""message":"msg-m1""#).0.is_some());
        d.request();
        let key = crate::audit::hash(
            &serde_json::json!([d.p.id, "msg-m2", "message", "m1", null,]).to_string(),
        );
        assert!(d
            .bridge
            .store()
            .dir()
            .join("agent-link-results")
            .join(crate::audit::hash(&key))
            .exists());
        let links = d.link_maker();
        links.stop.stop("test");
        assert!(links.stop.is_stopped());
        let ask = crate::chat::LinkAsk {
            request: key,
            attempt: "another-attempt".into(),
            project: d.p.id.clone(),
            target: Target {
                kind: Kind::Message,
                id: "m1".into(),
            },
            visibility: crate::item_shares::Visibility::Members,
            hide: true,
            author: "Pat".into(),
            text: "Ship it on Friday".into(),
            answer: None,
        };
        assert!(
            matches!(
                crate::chat::Links::make(&links, &ask),
                Err(crate::chat::LinkRefusal::Stopped)
            ),
            "a cached result still respects Stop"
        );
        assert!(d.requests.try_recv().is_err());
    }

    #[test]
    fn a_link_stopped_before_creation_can_resume_the_same_request() {
        use crate::chat::{LinkAsk, LinkRefusal, Links};
        use crate::item_shares::{Kind, Target, Visibility};
        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that");
        let links = d.link_maker();
        let ask = LinkAsk {
            request: "unstarted-owner-request".into(),
            attempt: "unstarted-attempt".into(),
            project: d.p.id.clone(),
            target: Target {
                kind: Kind::Message,
                id: "m1".into(),
            },
            visibility: Visibility::Members,
            hide: true,
            author: "Pat".into(),
            text: "Ship it on Friday".into(),
            answer: None,
        };
        links.stop.stop("test");
        assert!(matches!(links.make(&ask), Err(LinkRefusal::Stopped)));
        assert!(d.requests.try_recv().is_err());
        links.stop.resume(&[]).unwrap();
        assert!(links.make(&ask).is_ok(), "an unstarted request can resume");
        assert!(d.request().starts_with("POST "));
        assert!(d.requests.try_recv().is_err());
    }

    #[test]
    fn a_link_retried_after_a_relay_failure_keeps_its_prepared_address() {
        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that");
        d.fail_next_post
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let (link, why) = d.ask("a.md", r#""message":"msg-m1""#);
        assert!(link.is_none() && why.is_some());
        let failed = d.request();
        assert!(failed.starts_with("POST "));
        let (link, why) = d.ask("b.md", r#""message":"msg-m1""#);
        assert_eq!(why, None, "a confirmed retry can finish the prepared link");
        let link = link.unwrap();
        let url = link.lines().next().unwrap();
        let retried = d.request();
        assert_eq!(failed.lines().next(), retried.lines().next());
        assert_eq!(
            sent_to_relay(&failed)["sealed"],
            sent_to_relay(&retried)["sealed"]
        );
        let path = failed
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        let id = path.rsplit('/').next().unwrap();
        assert!(url.contains(&format!("/{id}#k=")));
        assert_eq!(
            opened_with(url, &sent_to_relay(&retried))["text"],
            "Ship it on Friday"
        );
        assert!(d.requests.try_recv().is_err());
        let log = crate::audit::read(d.bridge.store().dir(), &d.p.id).unwrap();
        let actions: Vec<_> = log
            .entries
            .iter()
            .filter(|e| e.kind == "secret_link")
            .map(|e| e.action.as_str())
            .collect();
        assert_eq!(actions.len(), 1);
        assert!(actions[0].contains("made a secret link"));
        assert!(d.ask_reopened("c.md", r#""message":"msg-m1""#).0.is_some());
        assert!(d.requests.try_recv().is_err());
        let log = crate::audit::read(d.bridge.store().dir(), &d.p.id).unwrap();
        assert_eq!(
            log.entries
                .iter()
                .filter(|e| e.kind == "secret_link" && e.action.contains("made a secret link"))
                .count(),
            1
        );
        assert_eq!(
            log.entries
                .iter()
                .filter(
                    |e| e.kind == "secret_link" && e.action.contains("was given the secret link")
                )
                .count(),
            1
        );
    }

    #[test]
    fn message_and_answer_links_fall_back_when_the_tracker_is_unreadable() {
        for what in [r#""message":"msg-m1""#, r#""answer":"m1.md""#] {
            let d = LinkDesk::new(&[]);
            d.say("m1", "Ship it on Friday");
            d.say("m2", "Send me a secret link to your report");
            let reply = serde_json::json!({"type":"reply", "id":"m1",
                "at":crate::chat::now_ms(), "file":"m1.md", "seq":null,
                "is_final":true, "text":"The launch went well."});
            d.threads
                .append(&d.p.id, &[serde_json::from_value(reply).unwrap()])
                .unwrap();
            std::fs::write(d.home.path().join("list.json"), "not json").unwrap();
            let (link, why) = d.ask("a.md", what);
            assert_eq!(why, None, "{what}");
            let link = link.unwrap();
            let request = d.request();
            assert!(request.starts_with("POST "));
            assert!(
                opened_with(link.lines().next().unwrap(), &sent_to_relay(&request))["text"]
                    .as_str()
                    .is_some_and(|text| !text.is_empty())
            );
            let (again, why) = d.ask_reopened("b.md", what);
            assert_eq!(why, None);
            assert_eq!(again.unwrap().lines().next(), link.lines().next());
            assert!(
                d.requests.try_recv().is_err(),
                "a live link is only handed back"
            );
        }
    }

    #[test]
    fn a_reserved_retry_does_not_start_a_read_that_changes_the_held_list() {
        let d = LinkDesk::new(&[]);
        let folder = std::path::Path::new(&d.p.folder);
        let noms = folder.join(".beads/embeddeddolt/project/.dolt/noms");
        std::fs::create_dir_all(&noms).unwrap();
        let manifest = noms.join("manifest");
        std::fs::write(&manifest, "root-1").unwrap();
        std::fs::write(
            folder.join(".beads/metadata.json"),
            r#"{"backend":"dolt","dolt_mode":"embedded"}"#,
        )
        .unwrap();
        let items = serde_json::json!([{"id":"yoke-7k2", "title":"Access",
            "status":"open", "issue_type":"task"}]);
        std::fs::write(d.home.path().join("list.json"), items.to_string()).unwrap();
        crate::beads::list(&d.bridge, &d.p).unwrap();
        std::fs::write(&manifest, "root-before-preparation").unwrap();
        assert!(!crate::beads::held(&d.bridge, &d.p).unwrap().1);
        d.say("m1", "Keep read-only access.");
        d.say("m2", "Make me a link to that anyone can open");
        let what = r#""message":"msg-m1","visibility":"anyone","hide":true"#;
        d.fail_next_post
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(d.ask("a.md", what).0.is_none());
        let first = d.request();
        assert!(first.starts_with("POST "));
        let bd = d.home.path().join("kitchen");
        let script = std::fs::read_to_string(&bd).unwrap();
        let arm = "  list)";
        assert_eq!(script.matches(arm).count(), 1);
        let changed = d.home.path().join("read-changed-store");
        std::fs::write(
            &bd,
            script.replacen(
                arm,
                &format!(
                    "  list) printf root-2 > '{}'; touch '{}';",
                    manifest.display(),
                    changed.display()
                ),
                1,
            ),
        )
        .unwrap();
        std::fs::write(&manifest, "root-before-retry").unwrap();
        assert!(!crate::beads::held(&d.bridge, &d.p).unwrap().1);
        let (link, why) = d.ask_reopened("b.md", what);
        assert_eq!(why, None);
        let link = link.unwrap();
        let path = first.split_whitespace().nth(1).unwrap();
        assert!(d.request().starts_with(&format!("POST {path} ")));
        assert!(d.request().starts_with(&format!("PUT {path}/full ")));
        assert!(
            opened_with(link.lines().next().unwrap(), &sent_to_relay(&first))["text"]
                .as_str()
                .unwrap()
                .contains("access")
        );
        assert!(
            !changed.exists(),
            "the retry used the held list without another bd read"
        );
        assert!(d.requests.try_recv().is_err());
    }

    #[test]
    fn changed_task_or_epic_reservations_are_revoked_instead_of_sent_on_retry() {
        for kind in ["task", "epic"] {
            let d = LinkDesk::new(&[]);
            let list = |words: &str| {
                let items = serde_json::json!([{"id":"yoke-7k2", "title":words, "description":words,
                    "status":"open", "issue_type":kind}]);
                std::fs::write(d.home.path().join("list.json"), items.to_string()).unwrap();
            };
            list("Use the old billing instruction");
            d.say("m2", "Make me a link to that anyone can open");
            let what = format!(r#""{kind}":"{kind}-7k2","visibility":"anyone""#);
            d.fail_next_post
                .store(true, std::sync::atomic::Ordering::SeqCst);
            assert!(d.ask("a.md", &what).0.is_none());
            let first = d.request();
            assert!(first.starts_with("POST "));
            list("Use the new billing instruction");
            crate::beads::list(&d.bridge, &d.p).unwrap();
            let (link, why) = d.ask_reopened("b.md", &what);
            assert!(link.is_none() && why.is_some());
            let path = first.split_whitespace().nth(1).unwrap();
            assert!(d.request().starts_with(&format!("DELETE {path} ")));
            assert!(
                d.requests.try_recv().is_err(),
                "no stale or replacement POST"
            );
            assert!(d.ask_reopened("c.md", &what).0.is_none());
            assert!(d.requests.try_recv().is_err());
        }
    }

    #[test]
    fn a_reserved_link_uses_a_refreshed_list_or_ends_when_its_completeness_changes() {
        for read_again in [false, true] {
            for (kind, visibility) in [
                ("message", "members"),
                ("message", "anyone"),
                ("task", "anyone"),
                ("epic", "anyone"),
            ] {
                let d = LinkDesk::new(&[]);
                let folder = std::path::Path::new(&d.p.folder);
                let noms = folder.join(".beads/embeddeddolt/project/.dolt/noms");
                std::fs::create_dir_all(&noms).unwrap();
                let manifest = noms.join("manifest");
                std::fs::write(&manifest, "root-1").unwrap();
                std::fs::write(
                    folder.join(".beads/metadata.json"),
                    r#"{"backend":"dolt","dolt_mode":"embedded"}"#,
                )
                .unwrap();
                let issue_type = if kind == "epic" { "epic" } else { "task" };
                let items = serde_json::json!([{"id":"yoke-7k2", "title":"Access",
                "description":"Keep read-only access.", "status":"open", "issue_type":issue_type}]);
                std::fs::write(d.home.path().join("list.json"), items.to_string()).unwrap();
                d.say("m1", "Keep read-only access.");
                d.say("m2", "Make me a link to that anyone can open");
                let named = if kind == "message" {
                    "msg-m1".into()
                } else {
                    format!("{kind}-7k2")
                };
                let what = format!(r#""{kind}":"{named}","visibility":"{visibility}","hide":true"#);
                d.fail_next_post
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                assert!(d.ask("a.md", &what).0.is_none());
                let first = d.request();
                assert!(first.starts_with("POST "));
                std::fs::write(&manifest, "root-2").unwrap();
                if read_again {
                    crate::beads::list(&d.bridge, &d.p).unwrap();
                }
                let (link, why) = d.ask_reopened("b.md", &what);
                if !read_again {
                    assert!(link.is_none() && why.is_some(), "{kind} {visibility}");
                    let path = first.split_whitespace().nth(1).unwrap();
                    assert!(d.request().starts_with(&format!("DELETE {path} ")));
                    assert!(
                        d.requests.try_recv().is_err(),
                        "the uncertain copy is not sent"
                    );
                    continue;
                }
                assert_eq!(why, None, "{kind} {visibility}");
                let link = link.unwrap();
                let path = first.split_whitespace().nth(1).unwrap();
                assert!(d.request().starts_with(&format!("POST {path} ")));
                assert!(
                    opened_with(link.lines().next().unwrap(), &sent_to_relay(&first))["text"]
                        .as_str()
                        .unwrap()
                        .contains("read-only")
                );
                if visibility == "anyone" {
                    assert!(d.request().starts_with(&format!("PUT {path}/full ")));
                }
                assert!(d.requests.try_recv().is_err());
            }
        }
    }

    #[test]
    fn a_reserved_link_retry_uses_the_held_list_when_the_tracker_is_unreadable() {
        for kind in ["message", "task", "epic"] {
            let d = LinkDesk::new(&[]);
            let issue_type = if kind == "epic" { "epic" } else { "task" };
            let items = serde_json::json!([{"id":"yoke-7k2", "title":"Access",
                "description":"Keep access.", "status":"open", "issue_type":issue_type}]);
            std::fs::write(d.home.path().join("list.json"), items.to_string()).unwrap();
            d.say("m1", "Keep access.");
            d.say("m2", "Make me a link to that anyone can open");
            let named = if kind == "message" {
                "msg-m1".into()
            } else {
                format!("{kind}-7k2")
            };
            let what = format!(r#""{kind}":"{named}","visibility":"anyone""#);
            d.fail_next_post
                .store(true, std::sync::atomic::Ordering::SeqCst);
            assert!(d.ask("a.md", &what).0.is_none());
            let first = d.request();
            assert!(first.starts_with("POST "));
            std::fs::write(d.home.path().join("list.json"), "not json").unwrap();
            let (link, why) = d.ask_reopened("b.md", &what);
            assert_eq!(why, None);
            assert!(link.is_some());
            let path = first.split_whitespace().nth(1).unwrap();
            assert!(d.request().starts_with(&format!("POST {path} ")));
            assert!(d.request().starts_with(&format!("PUT {path}/full ")));
            assert!(
                d.requests.try_recv().is_err(),
                "only the reserved address is sent"
            );
        }
    }

    #[test]
    fn a_person_joining_before_retry_prevents_the_old_message_copy_from_being_sent() {
        let d = LinkDesk::new(&[]);
        d.say("m1", "Marcus Oyelaran said yes");
        d.say("m2", "Make me a link to that anyone can open");
        let what = r#""message":"msg-m1","visibility":"anyone""#;
        d.fail_next_post
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(d.ask("a.md", what).0.is_none());
        let first = d.request();
        assert!(first.starts_with("POST "));
        let mut room = d.room.clone();
        room.members.push(crate::room::Member {
            id: "user_w".into(),
            name: "Marcus Oyelaran".into(),
            admitted: true,
            ..Default::default()
        });
        crate::room::HostRoom::new(d.bridge.store().dir(), room).unwrap();
        let (link, why) = d.ask_reopened("b.md", what);
        assert!(link.is_none() && why.is_some());
        let path = first.split_whitespace().nth(1).unwrap();
        assert!(d.request().starts_with(&format!("DELETE {path} ")));
        assert!(d.requests.try_recv().is_err(), "no stale message POST");
    }

    #[test]
    fn a_prepared_link_is_never_replaced_while_finishing_it() {
        use crate::item_shares::{Kind, Target, Visibility};
        for replaced in [false, true] {
            let d = LinkDesk::new(&[]);
            let target = Target {
                kind: Kind::Message,
                id: "m1".into(),
            };
            let snapshot = crate::item_share_snapshots::message_snapshot(
                &target,
                "Message from Pat".into(),
                "Ship it on Friday".into(),
            )
            .unwrap();
            let api = crate::relay::Api::with_token(
                &d.room,
                std::sync::Arc::new(|_| Ok("host-token".into())),
            );
            let first = d
                .shares
                .prepare_address(
                    &d.p.id,
                    &target,
                    &snapshot,
                    Visibility::Members,
                    true,
                    &d.room,
                    &api,
                    &|| true,
                )
                .unwrap();
            assert!(!first.sending);
            assert!(d.shares.unsent().unwrap().is_empty());
            assert!(d.shares.get(&d.p.id, &target, &d.room).unwrap().is_none());
            assert!(d.requests.try_recv().is_err());
            d.shares.revoke(&d.p.id, &target, &d.room, &api).unwrap();
            assert!(d.request().starts_with("DELETE "));
            if replaced {
                d.shares
                    .create(
                        &d.p.id,
                        &target,
                        &snapshot,
                        Visibility::Members,
                        true,
                        &d.room,
                        &api,
                        &|| true,
                    )
                    .unwrap();
                assert!(d.request().starts_with("POST "));
            }
            let before = d
                .shares
                .get(&d.p.id, &target, &d.room)
                .unwrap()
                .map(|link| link.url);
            assert!(d
                .shares
                .create_with_address(
                    &d.p.id,
                    &target,
                    &snapshot,
                    Visibility::Members,
                    true,
                    &d.room,
                    &api,
                    &|| true,
                    Some(&first.url),
                )
                .is_err());
            assert_eq!(
                d.shares
                    .get(&d.p.id, &target, &d.room)
                    .unwrap()
                    .map(|link| link.url),
                before
            );
            assert!(
                d.requests.try_recv().is_err(),
                "finishing creates no replacement"
            );
        }
    }

    #[test]
    fn an_unconfirmed_link_result_is_refused_without_another_attempt() {
        for saved in [
            "null",
            r#"{"attempt":"old","link":"old","existing":"zqxv"}"#,
        ] {
            let d = LinkDesk::new(&[]);
            d.say("m1", "Ship it on Friday");
            d.say("m2", "Make me a link to that");
            let text = "<!-- yoke:secret-link -->\n{\"from\":\"AD\",\"asked\":\"msg-m2\",\"message\":\"msg-m1\"}";
            let key = crate::audit::hash(
                &serde_json::json!([d.p.id, "msg-m2", "message", "m1", null,]).to_string(),
            );
            let dir = d.bridge.store().dir().join("agent-link-results");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(crate::audit::hash(&key)), saved).unwrap();
            let outbox = d.home.path().join(".yoke/outbox").join(&d.p.id);
            std::fs::create_dir_all(&outbox).unwrap();
            std::fs::write(outbox.join("a.md"), text).unwrap();
            d.reopened_threads().outbox(&d.bridge, &d.p.id).unwrap();
            assert!(
                !outbox.join("sent/a.md.link").exists(),
                "an unconfirmed result is not handed over"
            );
            let why = std::fs::read_to_string(outbox.join("sent/a.md.why")).unwrap();
            let reason = if saved == "null" {
                "couldn't confirm"
            } else {
                "can't read"
            };
            assert!(!why.contains("zqxv"));
            assert!(why.starts_with("No link was given: Yoke ") && why.contains(reason));
            assert!(d.requests.try_recv().is_err());
        }
    }

    #[test]
    fn a_link_attempt_starts_only_when_its_result_can_be_saved() {
        use std::os::unix::fs::PermissionsExt;
        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that");
        let dir = d.bridge.store().dir().join("agent-link-results");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let answer = d.ask("a.md", r#""message":"msg-m1""#);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let (link, why) = answer;
        assert!(link.is_none());
        assert_eq!(
            why.as_deref(),
            Some("No link was given: Yoke couldn't save the result of this request.\n")
        );
        assert!(d.requests.try_recv().is_err());
    }

    /// An agent's link to its answer opens that answer's words alone, and is the one the answer's own
    /// button shows. A link already where another answer stood is never handed out for this one.
    #[test]
    fn a_resumed_answer_request_keeps_its_first_result_when_the_answer_moves() {
        use crate::item_shares::{Kind, Target, Visibility};
        for outcome in [0, 1, 2] {
            let replaced = outcome == 2;
            let d = LinkDesk::new(&[]);
            d.say("m1", "How did the launch go?");
            d.say("m2", "Send me a secret link to your report");
            let reply = |at: u64, file: &str, is_final: bool, text: &str| {
                let event = serde_json::json!({
                    "type": "reply", "id": "m1", "at": at, "file": file, "seq": null,
                    "is_final": is_final, "text": text,
                });
                d.threads
                    .append(&d.p.id, &[serde_json::from_value(event).unwrap()])
                    .unwrap();
            };
            let now = crate::chat::now_ms();
            reply(now, "m1.md", true, "The launch went well.");
            let target = Target {
                kind: Kind::Message,
                id: "m1#0".into(),
            };
            let live = || d.shares.get(&d.p.id, &target, &d.room).unwrap();
            let outbox = d.home.path().join(".yoke/outbox").join(&d.p.id);
            std::fs::create_dir_all(&outbox).unwrap();
            std::fs::write(outbox.join("a.md"), "<!-- yoke:secret-link -->\n{\"from\":\"AD\",\"asked\":\"msg-m2\",\"answer\":\"m1.md\"}").unwrap();
            d.threads
                .outbox_while(&d.bridge, &d.p.id, &|| live().is_none())
                .unwrap();
            let original = live().expect("the first answer link was made").url;
            assert!(d.request().starts_with("POST "));
            assert!(outbox.join("claimed/a.md").exists());
            assert!(!outbox.join("sent/a.md.link").exists());
            let api = crate::relay::Api::with_token(
                &d.room,
                std::sync::Arc::new(|_| Ok("host-token".into())),
            );
            if outcome != 0 {
                d.shares.revoke(&d.p.id, &target, &d.room, &api).unwrap();
                assert!(d.request().starts_with("DELETE "));
                assert!(live().is_none());
            }
            if replaced {
                let snapshot = crate::item_share_snapshots::message_snapshot(
                    &target,
                    "Message from AD".into(),
                    "The launch went well.".into(),
                )
                .unwrap();
                d.shares
                    .create(
                        &d.p.id,
                        &target,
                        &snapshot,
                        Visibility::Members,
                        true,
                        &d.room,
                        &api,
                        &|| true,
                    )
                    .unwrap();
                assert!(d.request().starts_with("POST "));
                assert_ne!(live().unwrap().url, original);
            }
            let before_resume = live().map(|l| l.url);
            reply(now + 1, "m1.1.md", false, "Counting the sign-ups.");
            d.reopened_threads().outbox(&d.bridge, &d.p.id).unwrap();
            assert!(
                !outbox.join("sent/a.md.link").exists(),
                "a moved answer does not replace the first result"
            );
            let why = std::fs::read_to_string(outbox.join("sent/a.md.why")).unwrap();
            assert!(why.contains("the link for this request is no longer available"));
            assert_eq!(live().map(|l| l.url), before_resume);
            assert!(d.requests.try_recv().is_err(), "Resume creates nothing");
        }
    }

    #[test]
    fn an_agents_link_to_its_answer_opens_that_answer_alone() {
        use crate::item_shares::{Kind, Target};
        let d = LinkDesk::new(&[]);
        d.say("m1", "How did the launch go?");
        d.say("m2", "Send me a secret link to your report");
        let reply = |at: u64, file: &str, is_final: bool, text: &str| {
            let event = serde_json::json!({
                "type": "reply", "id": "m1", "at": at, "file": file, "seq": null,
                "is_final": is_final, "text": text,
            });
            let event = serde_json::from_value(event).unwrap();
            d.threads.append(&d.p.id, &[event]).unwrap();
        };
        let now = crate::chat::now_ms();
        reply(now, "m1.md", true, "The launch went well.");
        let (link, why) = d.ask("a.md", r#""answer":"m1.md""#);
        assert_eq!(why, None);
        let url = link.unwrap().lines().next().unwrap().to_string();
        let plain = opened_with(&url, &sent_to_relay(&d.request()));
        assert_eq!(plain["text"], "The launch went well.");
        assert_eq!(plain["title"], "Message from AD");
        let target = Target {
            kind: Kind::Message,
            id: "m1#0".into(),
        };
        let shown = d.shares.get(&d.p.id, &target, &d.room).unwrap().unwrap();
        assert_eq!(shown.url, url);
        let (again, _) = d.ask("b.md", r#""answer":"m1.md""#);
        assert_eq!(again.unwrap().lines().next(), Some(url.as_str()));

        // A late progress note is drawn first, so it takes the place that link was made for.
        reply(now + 1, "m1.1.md", false, "Counting the sign-ups.");
        let (note, why) = d.ask("c.md", r#""answer":"m1.1.md""#);
        assert_eq!(note, None);
        assert!(why.unwrap().contains("may open that one"));
        assert!(
            d.requests.try_recv().is_err(),
            "nothing more went to the relay"
        );
        let (moved, why) = d.ask("d.md", r#""answer":"m1.md""#);
        assert!(
            moved.is_none(),
            "a new outbox file cannot replace this owner request's first result"
        );
        assert!(why
            .unwrap()
            .contains("the link for this request is no longer available"));
        assert!(d.requests.try_recv().is_err());
        d.say("m3", "Send me a secret link to your report");
        let (moved, why) = d.ask_after("m3", "e.md", r#""answer":"m1.md""#);
        assert_eq!(why, None);
        let moved = moved.unwrap().lines().next().unwrap().to_string();
        let plain = opened_with(&moved, &sent_to_relay(&d.request()));
        assert_eq!(plain["text"], "The launch went well.");
    }

    /// An address the owner has copied, whose item hasn't gone yet, is the one the agent is given,
    /// though the owner had Hide off: it changes nothing for members.
    #[test]
    fn an_agent_is_given_the_address_the_owner_already_copied() {
        use crate::item_shares::{Kind, Target, Visibility};
        let d = LinkDesk::new(&[]);
        d.say("m1", "Ship it on Friday");
        d.say("m2", "Make me a link to that");
        let target = Target {
            kind: Kind::Message,
            id: "m1".into(),
        };
        let snapshot = crate::item_share_snapshots::message_snapshot(
            &target,
            "Message from Pat".into(),
            "Ship it on Friday".into(),
        )
        .unwrap();
        let api = crate::relay::Api::with_token(
            &d.room,
            std::sync::Arc::new(|_| Ok("host-token".into())),
        );
        let copied = (d.shares)
            .address(
                &d.p.id,
                &target,
                &snapshot,
                Visibility::Members,
                false,
                &d.room,
                &api,
                &|| true,
            )
            .unwrap();
        assert!(copied.sending);
        let (link, why) = d.ask("a.md", r#""message":"msg-m1""#);
        assert_eq!(why, None);
        assert_eq!(link.unwrap().lines().next(), Some(copied.url.as_str()));
        let request = d.request();
        assert!(request.starts_with("POST "), "sent, not revoked: {request}");
    }

    /// A link anyone can open, made by the app for an agent, hides the project's people however the
    /// message names them, in the sealed item and in the card chat apps show, and not its agents.
    #[test]
    fn an_agents_link_for_anyone_hides_the_projects_people() {
        let d = LinkDesk::new(&["Dana Whitfield"]);
        crate::agents::set_alias(d.bridge.store(), &d.p.id, "eng1", "Rowan").unwrap();
        // Someone the owner hasn't let in yet is hidden too.
        let mut room = d.room.clone();
        room.members.push(crate::room::Member {
            id: "user_w".into(),
            name: "Marcus Oyelaran".into(),
            ..Default::default()
        });
        crate::room::HostRoom::new(d.bridge.store().dir(), room).unwrap();
        d.say(
            "m1",
            "Dana Whitfield said yes, Marcus Oyelaran too. Ask Dana, @dana-whitfield, @AD or @Rowan",
        );
        d.say("m2", "Make me a link to that anyone can open");
        let (link, why) = d.ask("a.md", r#""message":"msg-m1","visibility":"anyone""#);
        assert_eq!(why, None);
        let link = link.unwrap();
        assert!(link.contains("anyone with it can open, with sensitive data hidden"));
        let sent = sent_to_relay(&d.request());
        assert_eq!(sent["visibility"], "anyone");
        let plain = opened_with(link.lines().next().unwrap(), &sent);
        // All the relay can read. The sealed bytes, opened above, can spell a short name by chance.
        let mut card = sent.clone();
        card.as_object_mut().unwrap().remove("sealed");
        for (what, shown) in [
            ("the item", plain.to_string()),
            ("the card", card.to_string()),
        ] {
            let low = shown.to_lowercase();
            for name in ["dana", "whitfield", "marcus", "oyelaran"] {
                assert!(!low.contains(name), "{name} in {what}: {shown}");
            }
        }
        let text = plain["text"].as_str().unwrap();
        assert!(text.contains("@AD or @Rowan"), "{plain}");
        let drawn = serde_json::json!([
            { "name": "AD", "agent": "claude" }, { "name": "Rowan", "agent": "codex" }
        ]);
        assert_eq!(
            plain["mentions"], drawn,
            "the lead and a renamed agent, as shown"
        );
        assert!(
            card.to_string().contains("said yes"),
            "the card has its words: {card}"
        );
    }

    /// Tasks and epics are found in the project's own tracker by the ids people see, each as what
    /// it is.
    #[test]
    fn an_agents_link_finds_a_task_or_an_epic_by_the_id_people_see() {
        let d = LinkDesk::new(&[]);
        let beads = r#"[{"id":"yoke-7k2","title":"Paint it","status":"open","issue_type":"task"},
            {"id":"yoke-e01","title":"The house","status":"open","issue_type":"epic"}]"#;
        std::fs::write(d.home.path().join("list.json"), beads).unwrap();
        d.say("m2", "Send me secret links to those");
        for (n, (what, title)) in [
            (r#""task":"task-7k2""#, "Paint it"),
            (r#""epic":"epic-e01""#, "The house"),
        ]
        .into_iter()
        .enumerate()
        {
            let (link, why) = d.ask(&format!("ok{n}.md"), what);
            assert_eq!(why, None, "{what}");
            let link = link.unwrap();
            let plain = opened_with(link.lines().next().unwrap(), &sent_to_relay(&d.request()));
            assert_eq!(plain["title"], title);
        }
        for (n, (what, said)) in [
            (
                r#""task":"epic-e01""#,
                r#"there is no task "epic-e01" in this project"#,
            ),
            (
                r#""task":"task-e01""#,
                r#"there is no task "task-e01" in this project"#,
            ),
            (
                r#""task":"yoke-e01""#,
                r#"there is no task "yoke-e01" in this project"#,
            ),
            (
                r#""epic":"task-7k2""#,
                r#"there is no epic "task-7k2" in this project"#,
            ),
            (
                r#""task":"task-nope""#,
                r#"there is no task "task-nope" in this project"#,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let (link, why) = d.ask(&format!("no{n}.md"), what);
            assert_eq!(link, None, "{what}");
            assert_eq!(
                why.unwrap(),
                format!("No link was given: {said}.\n"),
                "{what}"
            );
        }
    }

    /// On a Mac that joined someone's project, an agent gets no link to anything in it.
    #[test]
    fn an_agent_gets_no_link_in_a_project_someone_else_hosts() {
        use crate::chat::{LinkAsk, LinkRefusal, Links};
        use crate::item_shares::{Kind, Shares, Target, Visibility};
        use std::sync::Arc;
        let d = tempfile::tempdir().unwrap();
        let (guest, dir) = crate::guest::tests::host_that_joined(d.path());
        let joined = crate::guest::tests::ROOM;
        assert!(
            guest.hosts("01JF0000000000000000000000"),
            "it hosts its own"
        );
        let store = crate::store::Store::new(dir.clone());
        let bridge = Arc::new(crate::bridge::KitchenBridge::open_unresolved(store));
        let links = super::AgentLinks {
            rooms: Arc::new(crate::rooms::Rooms::at(
                &dir,
                Arc::clone(&bridge),
                "http://127.0.0.1:9",
            )),
            shares: Arc::new(Shares::new(dir.clone())),
            bridge,
            stop: Arc::new(crate::stop::Stop::load(&dir)),
            guest: Arc::new(guest),
        };
        let ask = LinkAsk {
            request: "joined-project-request".into(),
            attempt: "joined-project-attempt".into(),
            project: joined.into(),
            target: Target {
                kind: Kind::Message,
                id: "m1".into(),
            },
            visibility: Visibility::Members,
            hide: true,
            author: "Pat".into(),
            text: "Ship it".into(),
            answer: None,
        };
        let said = links.make(&ask).err();
        let want = "only the project's owner's Mac makes its links";
        assert_eq!(said, Some(LinkRefusal::No(want.into())));
        assert!(!dir.join("item-shares.json").exists());
    }

    #[test]
    fn undoing_an_add_closes_what_the_project_shared_and_undoing_a_move_doesnt() {
        use crate::store::{ActionKind, KitchenRef, LOCAL};
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let at = |name: &str| KitchenRef {
            host: LOCAL.into(),
            name: name.into(),
        };
        let kind = ActionKind::Added;
        let added = crate::team::log(
            &rig.bridge,
            &p.id,
            kind,
            "Added Chef".into(),
            None,
            at("chef"),
        );
        let closed = std::cell::RefCell::new(Vec::new());
        super::undo_closing(&rig.bridge, &added.unwrap().id, |id| {
            closed.borrow_mut().push(id)
        })
        .unwrap();
        assert_eq!(*closed.borrow(), [p.id.as_str()]);

        let q = rig.project(LOCAL, "gator", "/work/gator");
        let kind = ActionKind::OwnTeam;
        let moved = crate::team::log(
            &rig.bridge,
            &q.id,
            kind,
            "Moved".into(),
            Some(at("old")),
            at("gator"),
        );
        super::undo_closing(&rig.bridge, &moved.unwrap().id, |id| {
            closed.borrow_mut().push(id)
        })
        .unwrap();
        assert_eq!(
            *closed.borrow(),
            [p.id.as_str()],
            "the project is still there"
        );
    }

    #[test]
    fn past_sketches_that_could_not_be_deleted_are_named_with_where_they_are() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let keep = crate::sketch_history::Keep {
            id: None,
            name: "Bigger logo".into(),
            kind: crate::sketch_history::Kind::Draft,
            scene: r#"{"type":"excalidraw","elements":[{"id":"a"}],"files":{}}"#.into(),
            channel: None,
        };
        crate::sketch_history::put(root.path(), "p", keep, b"\x89PNG\r\n\x1a\n", 1).unwrap();
        let dir = crate::sketch_history::kept_in(root.path(), "p");
        let files = || std::fs::read_dir(&dir).unwrap().count();
        let before = files();
        assert!(before > 0, "the sketch is where the message will point");

        let lock = |mode| {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        lock(0o500);
        let deleted = crate::sketch_history::forget_project(root.path(), "p");
        lock(0o700);
        assert!(deleted.is_err());
        assert_eq!(files(), before);
        assert_eq!(
            super::undeleted("past sketches", &dir),
            format!(
                "Its past sketches couldn't be deleted; you can delete the files in {}.",
                dir.display()
            )
        );
        let home = crate::store::home().join("Library/x");
        assert_eq!(
            super::undeleted("Library", &home),
            "Its Library couldn't be deleted; you can delete the files in ~/Library/x."
        );

        crate::sketch_history::forget_project(root.path(), "p").unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn only_a_project_the_run_took_off_a_readable_list_is_closed() {
        use crate::store::LOCAL;
        let rig = crate::bridge::tests::Rig::new();
        let (gone, kept) = (
            rig.project(LOCAL, "gone", "/g"),
            rig.project(LOCAL, "kept", "/k"),
        );
        let store = rig.bridge.store();
        let mut closed = Vec::new();
        let out = super::closing_dropped(
            &rig.bridge,
            || {
                store.remove_project(&gone.id).unwrap();
                "ran"
            },
            |id| closed.push(id),
        );
        assert_eq!((out, closed), ("ran", vec![gone.id.clone()]));

        // A list torn by the run says nothing about what it removed.
        let mut closed = Vec::new();
        let list = store.dir().join("projects.json");
        super::closing_dropped(
            &rig.bridge,
            || std::fs::write(&list, "{ torn").unwrap(),
            |id| closed.push(id),
        );
        assert!(closed.is_empty(), "{closed:?} with {}", kept.id);
    }

    #[test]
    fn only_a_successful_deploy_keeps_its_bare_link_under_the_hosts_name() {
        use crate::site_deploy::{log_by, Outcome, Who};
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = rig.bridge.store();
        let url = "https://project.workers.dev";
        let who = Who {
            by: Some("account@example.test".into()),
            ..Who::default()
        };
        let library = crate::library::Library::of(store.dir(), &project.id).unwrap();
        let roll_back = log_by(
            store,
            &project.id,
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            1,
            &who,
        );
        super::keep_deployed_preview(store, &project, &roll_back, "Ada");
        let refused = log_by(
            store,
            &project.id,
            "deploy",
            &Outcome::Refused {
                reason: "offline".into(),
            },
            2,
            &who,
        );
        super::keep_deployed_preview(store, &project, &refused, "Ada");
        assert!(library.list().unwrap().is_empty());

        let deployed = Outcome::Deployed {
            url: url.into(),
            skipped: vec![],
        };
        for at in [3, 4] {
            let entry = log_by(store, &project.id, "deploy", &deployed, at, &who);
            super::keep_deployed_preview(store, &project, &entry, "Ada");
        }
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].url.as_deref(), Some(url));
        assert_eq!(items[0].added_by, "Ada");
        library
            .remove(&items[0].id, "Ada", crate::chat::now_ms())
            .unwrap();
        let entry = log_by(store, &project.id, "deploy", &deployed, 5, &who);
        super::keep_deployed_preview(store, &project, &entry, "Ada");
        assert!(library.list().unwrap().is_empty());

        let entry = log_by(
            store,
            &format!("{}.status", project.id),
            "deploy",
            &Outcome::Deployed {
                url: "https://status.workers.dev".into(),
                skipped: vec![],
            },
            6,
            &Who {
                product: Some(crate::site_deploy::Named {
                    name: "Status board".into(),
                    folder: "status".into(),
                }),
                ..who
            },
        );
        super::keep_deployed_preview(store, &project, &entry, "Ada");
        assert_eq!(library.list().unwrap()[0].title, "Status board preview");
    }

    #[test]
    fn an_invite_role_from_the_window_is_one_of_four_or_refused() {
        use crate::room::RoomRole;
        assert_eq!(super::invite_role(None).unwrap(), RoomRole::Collaborator);
        assert_eq!(
            super::invite_role(Some("viewer")).unwrap(),
            RoomRole::Viewer
        );
        assert_eq!(super::invite_role(Some("owner")).unwrap(), RoomRole::Owner);
        assert_eq!(super::invite_role(Some("lead")).unwrap(), RoomRole::Lead);
        for bad in ["admin", "Viewer", "Team lead", ""] {
            assert!(super::invite_role(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_named_product_goes_to_the_people_its_project_is_shared_with() {
        use crate::room::{new_room, HostRoom};
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path().to_path_buf());
        let room = |id: &str| super::deploy_room(&store, id).map_err(|e| e.message);
        assert_eq!(room("P.786b15ecd0f3da6e"), Ok(None), "not shared");
        let relay = crate::relay::base();
        HostRoom::new(dir.path(), new_room("P", &relay, "r1", "org_1", 0)).unwrap();
        for id in ["P", "P.786b15ecd0f3da6e"] {
            assert_eq!(room(id), Ok(Some("r1".into())), "{id}");
        }
    }

    #[test]
    fn who_can_open_a_product_changes_only_on_its_projects_mac() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path().to_path_buf());
        let on = |host: &str| {
            let name = String::new();
            let host = host.into();
            let kitchen = crate::store::KitchenRef { host, name };
            store.add_project("P", "/p", kitchen).unwrap().id
        };
        let check = |id: &str| super::on_its_mac(&store, id).map_err(|e| e.message);
        let (here, there) = (on("local"), on("imac"));
        let refused = Err("Change access from the project's Mac.".to_string());
        for product in ["", ".786b15ecd0f3da6e"] {
            assert_eq!(check(&format!("{here}{product}")), Ok(()));
            assert_eq!(check(&format!("{there}{product}")), refused);
        }
        assert!(check("nobody").is_err() && check(&format!("{here}/../x")).is_err());
    }

    /// A Sparkle that takes every line and finds nothing yet.
    struct QuietSparkle;
    impl crate::sparkle::Api for QuietSparkle {
        fn open(&self, _: &str) -> Result<String, String> {
            Ok("cnv_1".into())
        }
        fn add(&self, _: &str, _: &[crate::sparkle::Turn]) -> Result<(), String> {
            Ok(())
        }
        fn end(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn follow(
            &self,
            _: &str,
            _: Option<&str>,
            _: std::time::Duration,
        ) -> Result<crate::sparkle::Followed, String> {
            Ok(crate::sparkle::Followed::default())
        }
    }

    /// A Sparkle that keeps the text of every line it is sent.
    #[derive(Default)]
    struct RecordingSparkle(std::sync::Mutex<Vec<String>>);
    impl crate::sparkle::Api for RecordingSparkle {
        fn open(&self, _: &str) -> Result<String, String> {
            Ok("cnv_1".into())
        }
        fn add(&self, _: &str, turns: &[crate::sparkle::Turn]) -> Result<(), String> {
            let mut sent = self.0.lock().unwrap();
            sent.extend(turns.iter().map(|t| t.text.clone()));
            Ok(())
        }
        fn end(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn follow(
            &self,
            _: &str,
            _: Option<&str>,
            _: std::time::Duration,
        ) -> Result<crate::sparkle::Followed, String> {
            Ok(crate::sparkle::Followed::default())
        }
    }

    const SECRET: &str = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

    /// The swarm runtime's ids for the swarm project `p1` is in.
    fn swarm() -> Vec<String> {
        vec!["i1".into()]
    }

    #[test]
    fn a_project_moved_out_of_a_swarm_never_sends_what_was_read_there() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let screen = |line: &str| -> Vec<String> { vec![line.into()] };
        // Read in swarm i1 within a minute's gap, so its chunk is kept but the next read is due.
        let (kept, _) = super::memory_events(
            "p1",
            Vec::new(),
            d.path(),
            1_000,
            &|c| c(),
            &|| config.clone(),
            "i1",
            || Ok(vec![("eng1".into(), screen("in the old swarm"))]),
        );
        assert_eq!(kept.len(), 1);
        // i1's lead is then handed the host's iMessage, and the project moves to swarm i2.
        config.hold_imessage_swarm(&swarm());
        let (after, _) = super::memory_events(
            "p1",
            Vec::new(),
            d.path(),
            61_000,
            &|c| c(),
            &|| config.clone(),
            "i2",
            || Ok(vec![("eng1".into(), screen("in the new swarm"))]),
        );
        let texts: Vec<_> = after
            .iter()
            .map(|e| match e {
                crate::chat::Event::AgentChat { text, .. } => text.as_str(),
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(texts, ["(terminal session)\nin the new swarm"]);
    }

    #[test]
    fn a_project_back_in_a_swarm_it_left_sends_none_of_its_sessions_again() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let api = RecordingSparkle::default();
        let look = |swarm: &str, screen: Option<&[&str]>, now| {
            if let Some(lines) = screen {
                let lines: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
                let read = vec![("eng1".to_string(), lines)];
                crate::transcripts::capture(d.path(), "p1", swarm, read, now).unwrap();
            }
            let (events, _) = super::memory_events(
                "p1",
                Vec::new(),
                d.path(),
                now,
                &|change| change(),
                &|| config.clone(),
                swarm,
                || Err("just read".into()),
            );
            super::memory_read_in(
                &api,
                &Vec::new,
                None,
                d.path(),
                "p1",
                "Search",
                &events,
                "",
                std::time::Duration::ZERO,
                &|| true,
                &|| true,
                &|change| change(),
            );
            std::mem::take(&mut *api.0.lock().unwrap())
        };
        assert_eq!(
            look("i1", Some(&["one"]), 1_000),
            ["(terminal session)\none"]
        );
        assert_eq!(
            look("i2", Some(&["two"]), 61_000),
            ["(terminal session)\ntwo"]
        );
        assert_eq!(
            look("i1", Some(&["one", "three"]), 121_000),
            ["(terminal session)\nthree"]
        );
        assert_eq!(
            look("i2", Some(&["two", "four"]), 181_000),
            ["(terminal session)\nfour"]
        );
        // A read while the log can't be read forgets nothing either.
        let log = d.path().join("memory/transcripts-p1.json");
        let aside = d.path().join("aside.json");
        std::fs::rename(&log, &aside).unwrap();
        std::fs::create_dir(&log).unwrap();
        assert_eq!(look("i1", None, 182_000), [] as [&str; 0]);
        std::fs::remove_dir(&log).unwrap();
        std::fs::rename(&aside, &log).unwrap();
        assert_eq!(look("i1", None, 183_000), [] as [&str; 0]);
        assert_eq!(look("i2", None, 184_000), [] as [&str; 0]);
        // A piece the log no longer holds is forgotten here too.
        std::fs::write(&log, "{}").unwrap();
        look("i1", None, 300_000);
        let kept = std::fs::read_to_string(d.path().join("memory/p1.json")).unwrap();
        assert!(
            kept.contains(r#""turn_ids":[]"#) || kept.contains(r#""turn_ids": []"#),
            "{kept}"
        );
    }

    #[test]
    fn a_session_log_kept_before_an_imessage_mark_landed_mid_read_isnt_sent() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let config = std::cell::RefCell::new(config);
        let live = || config.borrow().clone();
        let screen: Vec<String> = ["o1", "o2", "o3", "> input", "? for shortcuts"]
            .map(String::from)
            .to_vec();
        let (first, _) = super::memory_events(
            "p1",
            Vec::new(),
            d.path(),
            1_000,
            &|c| c(),
            &live,
            "i1",
            || Ok(vec![("eng1".into(), screen.clone())]),
        );
        assert_eq!(first.len(), 1, "a chunk is kept and sent: {first:?}");
        // The next read: the swarm's lead is handed the host's iMessage while screens are read.
        let (later, _) = super::memory_events(
            "p1",
            Vec::new(),
            d.path(),
            61_000,
            &|c| c(),
            &live,
            "i1",
            || {
                config.borrow_mut().hold_imessage_swarm(&swarm());
                Ok(vec![(
                    "eng1".into(),
                    [screen.clone(), vec!["n1".into()]].concat(),
                )])
            },
        );
        assert!(later.is_empty(), "no chunk is replayed: {later:?}");
        assert!(
            d.path().join("memory/transcripts-p1.json").exists(),
            "the log kept before is left as it was"
        );
    }

    /// What Sparkle is sent for project `p1`'s Memory read under `config` at `now`, with one
    /// chat line and an agent whose screen is `screen`; and whether the screens were read at all.
    fn read_memory(
        config: &crate::store::Config,
        dir: &std::path::Path,
        now: u64,
        screen: &[String],
    ) -> (Vec<String>, bool) {
        let chat = vec![crate::chat::Event::Sent {
            id: "m1".into(),
            at: 5,
            text: "Ship it".into(),
            to: "p1".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: Default::default(),
            ticket: None,
            group_id: None,
            unwatched: false,
        }];
        let read = std::cell::Cell::new(false);
        let (events, _) = super::memory_events(
            "p1",
            chat,
            dir,
            now,
            &|change| change(),
            &|| config.clone(),
            "i1",
            || {
                read.set(true);
                Ok(vec![("eng1".into(), screen.to_vec())])
            },
        );
        let api = RecordingSparkle::default();
        super::memory_read_in(
            &api,
            &Vec::new,
            None,
            dir,
            "p1",
            "Search",
            &events,
            "",
            std::time::Duration::ZERO,
            &|| true,
            &|| true,
            &|change| change(),
        );
        let sent = api.0.lock().unwrap().clone();
        (sent, read.get())
    }

    fn sent_for(config: &crate::store::Config, dir: &std::path::Path) -> (Vec<String>, bool) {
        let screen = [
            format!("$ export GH={SECRET}"),
            "$ cargo test".into(),
            "ok".into(),
        ];
        read_memory(config, dir, 1_000, &screen)
    }

    #[test]
    fn a_swarm_that_cant_be_read_is_asked_again_only_a_minute_later() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let tries = std::cell::Cell::new(0);
        let read = |now| {
            super::memory_events(
                "p1",
                Vec::new(),
                d.path(),
                now,
                &|c| c(),
                &|| config.clone(),
                "i1",
                || {
                    tries.set(tries.get() + 1);
                    Err("ssh: timed out".into())
                },
            )
        };
        read(1_000);
        read(30_000);
        assert_eq!(tries.get(), 1);
        read(61_000);
        assert_eq!(tries.get(), 2);
    }

    #[test]
    fn a_project_unticked_while_its_screens_are_read_keeps_no_session_log() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let config = std::cell::RefCell::new(config);
        let live = || config.borrow().clone();
        let (events, _) = super::memory_events(
            "p1",
            Vec::new(),
            d.path(),
            1_000,
            &|c| c(),
            &live,
            "i1",
            || {
                // The host unticks the project, which deletes the log, mid-read.
                config.borrow_mut().set_sparkle("p1", false);
                crate::transcripts::forget(d.path(), "p1");
                Ok(vec![("eng1".into(), vec!["$ cargo test".into()])])
            },
        );
        assert!(events.is_empty(), "{events:?}");
        assert!(
            !d.path().join("memory/transcripts-p1.json").exists(),
            "the deleted log isn't written again"
        );
    }

    #[test]
    fn sessions_that_cant_be_written_show_and_screens_are_read_again_only_a_minute_later() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let memory = d.path().join("memory");
        std::fs::create_dir_all(&memory).unwrap();
        let mode =
            |m| std::fs::set_permissions(&memory, std::fs::Permissions::from_mode(m)).unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let reads = std::cell::Cell::new(0);
        let look = |now, hold: crate::sparkle::Holder| {
            let live = || config.clone();
            super::memory_events("p1", Vec::new(), d.path(), now, hold, &live, "i1", || {
                reads.set(reads.get() + 1);
                Ok(vec![("eng1".into(), vec!["$ cargo test".into()])])
            })
            .1
        };
        mode(0o555);
        // An account change mid-read writes nothing either, but the log is fine.
        assert!(!look(1_000, &|_| Err("signed out".into())));
        assert_eq!(reads.get(), 1);
        assert!(look(1_001, &|c| c()), "the read that failed says so");
        assert!(look(61_000, &|c| c()), "so does a look within the minute");
        assert_eq!(reads.get(), 2);
        assert!(look(61_001, &|c| c()));
        assert_eq!(reads.get(), 3);
        mode(0o755);
        assert!(!look(121_001, &|c| c()), "kept again");
        assert_eq!(reads.get(), 4);
    }

    #[test]
    fn memory_tells_the_window_when_sessions_arent_kept() {
        let d = tempfile::tempdir().unwrap();
        let sent = |agents, transcripts, unkept| {
            let state = crate::sparkle::paused(d.path(), "p1", "Paused.");
            let v = serde_json::to_value(super::memory_asking(state, agents, transcripts, unkept));
            let v = v.unwrap();
            ["ask_agents", "ask_transcripts", "sessions_unkept"].map(|k| v[k] == true)
        };
        assert_eq!(sent(false, false, true), [false, false, true]);
        assert_eq!(sent(true, false, false), [true, false, false]);
        assert_eq!(sent(false, true, false), [false, true, false]);
    }

    #[test]
    fn no_screen_is_read_while_the_session_log_cant_be_read() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        std::fs::create_dir_all(d.path().join("memory/transcripts-p1.json")).unwrap();
        let read = std::cell::Cell::new(false);
        let look = |config: &crate::store::Config| {
            let events = super::memory_events(
                "p1",
                Vec::new(),
                d.path(),
                1_000,
                &|c| c(),
                &|| config.clone(),
                "i1",
                || {
                    read.set(true);
                    Ok(Vec::new())
                },
            );
            events.1
        };
        assert!(look(&config), "Memory says they can't be kept");
        assert!(
            !read.get(),
            "no kitchen status or peek while the log can't be kept"
        );
        // Said only to a host who allowed them, and not once the log can be read again.
        assert!(!look(&crate::store::Config::default()));
        std::fs::remove_dir(d.path().join("memory/transcripts-p1.json")).unwrap();
        assert!(!look(&config));
        assert!(read.get());
    }

    #[test]
    fn a_second_memory_read_sends_only_the_sessions_new_lines() {
        let d = tempfile::tempdir().unwrap();
        let mut config = crate::store::Config::default();
        config.set_sparkle("p1", true);
        let first: Vec<String> = ["o1", "o2", "o3", "> input", "? for shortcuts"]
            .map(String::from)
            .to_vec();
        let (sent, _) = read_memory(&config, d.path(), 1_000, &first);
        assert_eq!(
            sent.len(),
            2,
            "the chat line and the first session chunk: {sent:?}"
        );
        let second: Vec<String> = ["o1", "o2", "o3", "n1", "> input", "? for shortcuts"]
            .map(String::from)
            .to_vec();
        // Within a minute the screens aren't read again, and nothing new goes.
        let (sent, read) = read_memory(&config, d.path(), 30_000, &second);
        assert!(!read && sent.is_empty(), "{sent:?}");
        let (sent, read) = read_memory(&config, d.path(), 61_000, &second);
        assert!(read);
        assert_eq!(sent, ["(terminal session)\nn1"]);
    }

    #[test]
    fn a_memory_read_the_account_changed_during_never_shows_what_was_kept() {
        use crate::auth::LocalUser::{self, Known, SignedOut};
        use crate::sparkle::MemoryState;
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().into());
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            // Unnamed, so the read never asks this Mac which swarm it is.
            name: String::new(),
        };
        let quiet = store
            .add_project("Quiet", "/quiet", kitchen.clone())
            .unwrap();
        let busy = store.add_project("Busy", "/busy", kitchen).unwrap();
        let ana = crate::memory_store::root(store.dir(), Some("user_ana")).unwrap();
        std::fs::create_dir_all(ana.join("memory")).unwrap();
        for p in [&quiet, &busy] {
            let kept = serde_json::json!({"turn_ids": [], "moments": [{"id": "m", "kind": "memory",
                "title": null, "text": "Ana's find", "speaker": {"key": "user", "name": "Ana"},
                "at": 1, "turn_ids": []}]});
            let file = ana.join(format!("memory/{}.json", p.id));
            std::fs::write(file, kept.to_string()).unwrap();
        }
        let threads = crate::chat::Threads::new(store.dir());
        let said = serde_json::json!({"type": "sent", "id": "q", "at": 5, "text": "Ship it",
            "to": busy.id, "label": "AD"});
        threads
            .add_from_server(&busy.id, &[serde_json::from_value(said).unwrap()])
            .unwrap();
        let stop = crate::stop::Stop::load(d.path());
        // Which way out the read takes: AI is off, nothing is new, or nothing pays for a read.
        for (way, project, ai_off, says) in [
            (
                "AI off",
                &quiet,
                true,
                Some("AI Enabled is off on this Mac."),
            ),
            ("nothing new", &quiet, false, None),
            ("no credential", &busy, false, Some("No credits.")),
        ] {
            let mut config = crate::store::Config::default();
            config.set_sparkle(&project.id, true);
            // Without this the read asks this Mac's own swarm and sign-in for the agents' screens.
            config.sparkle_transcript_projects.clear();
            assert!(!config.sparkle_transcripts_chosen(&project.id));
            config.no_ai_enabled = ai_off;
            store.save_config(&config).unwrap();
            let store = crate::store::Store::new(d.path().into());
            let b = crate::bridge::KitchenBridge::open_unresolved(store);
            let read = |after: LocalUser| {
                let first = std::cell::Cell::new(true);
                let signed_in = || {
                    if first.replace(false) {
                        Known("user_ana".into())
                    } else {
                        after.clone()
                    }
                };
                let asked = std::cell::Cell::new(false);
                let state = super::memory_read_for(
                    &b,
                    &threads,
                    &stop,
                    project.id.clone(),
                    &signed_in,
                    |_, _| {
                        asked.set(true);
                        Err("No credits.".into())
                    },
                )
                .unwrap();
                assert_eq!(asked.get(), way == "no credential", "{way}");
                state
            };
            match read(Known("user_ana".into())) {
                MemoryState::Ready {
                    moments, notice, ..
                } => {
                    assert_eq!(moments[0].text, "Ana's find", "{way}: she sees her own");
                    assert_eq!(notice.as_deref(), says, "{way}");
                }
                other => panic!("{way}: {other:?}"),
            }
            for after in [Known("user_ben".into()), SignedOut] {
                match read(after.clone()) {
                    MemoryState::Error { message } => {
                        assert_eq!(message, crate::auth::READER_CHANGED, "{way}, {after:?}")
                    }
                    other => panic!("{way}, {after:?}: {other:?}"),
                }
            }
        }
    }

    #[test]
    fn a_find_goes_from_the_hosts_memory_when_its_message_is_deleted() {
        use crate::sparkle::MemoryState;
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().into());
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        let p = store.add_project("Search", "/search", kitchen).unwrap();
        let find = |id: &str, turns: &[&str]| {
            serde_json::json!({"id": id, "kind": "decision", "title": null, "text": id,
                "speaker": {"key": "person:AD", "name": "AD"}, "at": 1, "turn_ids": turns})
        };
        // Every message was read before anything was deleted, so nothing is new to send.
        let (edits, edit_turns, edit_deletes) = crate::chat::edits_for_test("m2");
        let mut turns = ["sent-m1", "sent-m2", "sent-g1", "sent-h1"]
            .map(String::from)
            .to_vec();
        turns.extend(edit_turns.clone());
        let mut kept = serde_json::json!({"turn_ids": turns, "moments": [
            find("deleted", &["sent-m1"]),
            find("standing", &["sent-m2"]),
            find("both", &["sent-m2", "sent-m1"]),
            find("one-send-left", &["sent-g1"]),
            find("every-send-deleted", &["sent-h1"]),
            find("deleted-and-dismissed", &["sent-m1"]),
            find("dismissed", &["sent-m2"]),
        ], "noise": {"fires": {}, "actions": [
            {"action": 1, "moment": "deleted-and-dismissed", "dismissed": true, "actor": "AD", "at": 2},
            {"action": 2, "moment": "dismissed", "dismissed": true, "actor": "AD", "at": 2},
        ]}});
        let finds = kept["moments"].as_array_mut().unwrap();
        finds.extend(edit_turns.iter().map(|t| find(t, &[t])));
        let ana = crate::memory_store::root(store.dir(), Some("user_ana")).unwrap();
        std::fs::create_dir_all(ana.join("memory")).unwrap();
        std::fs::write(ana.join(format!("memory/{}.json", p.id)), kept.to_string()).unwrap();
        let threads = crate::chat::Threads::new(store.dir());
        let add = |events: Vec<serde_json::Value>| {
            let events: Vec<crate::chat::Event> = (events.into_iter())
                .map(|e| serde_json::from_value(e).unwrap())
                .collect();
            threads.add_from_server(&p.id, &events).unwrap();
        };
        let sent = |id: &str, group: Option<&str>| {
            serde_json::json!({"type": "sent", "id": id, "at": 5, "text": "Ship it",
                "to": p.id, "label": "AD", "group_id": group})
        };
        add(vec![
            sent("m1", None),
            sent("m2", None),
            sent("g1", Some("g")),
            sent("g2", Some("g")),
            sent("h1", Some("h")),
            sent("h2", Some("h")),
        ]);
        threads.add_from_server(&p.id, &edits).unwrap();
        let shown = |ai_off: bool| {
            let mut config = crate::store::Config::default();
            config.set_sparkle(&p.id, true);
            config.sparkle_transcript_projects.clear();
            config.no_ai_enabled = ai_off;
            store.save_config(&config).unwrap();
            let b = crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().into(),
            ));
            let stop = crate::stop::Stop::load(d.path());
            let state = super::memory_read_for(
                &b,
                &threads,
                &stop,
                p.id.clone(),
                &|| crate::auth::LocalUser::Known("user_ana".into()),
                |_, _| Err("nothing is new, so nothing is paid for".into()),
            )
            .unwrap();
            let MemoryState::Ready {
                moments, feedback, ..
            } = state
            else {
                panic!("{state:?}")
            };
            let moments: Vec<String> = moments.into_iter().map(|m| m.id).collect();
            let feedback: Vec<String> = feedback.into_iter().map(|f| f.moment).collect();
            (moments, feedback)
        };
        assert_eq!(shown(false).0.len(), 17, "nothing is deleted yet");
        let gone =
            |id: &str| serde_json::json!({"type": "cancelled", "id": id, "at": 6, "deleted": true});
        // Cancelled only, a message still shows in the chat.
        add(vec![
            gone("m1"),
            gone("g1"),
            gone("h1"),
            gone("h2"),
            serde_json::json!({"type": "cancelled", "id": "m2", "at": 6}),
        ]);
        threads.add_from_server(&p.id, &edit_deletes).unwrap();
        for ai_off in [false, true] {
            let (moments, feedback) = shown(ai_off);
            let left = ["standing", "one-send-left", "dismissed"];
            let edits_left = ["reply-m2-b.md", "posted-b", "reply-m2-b2.md", "posted-b2"];
            assert_eq!(moments, [&left[..], &edits_left].concat());
            assert_eq!(feedback, ["dismissed"]);
        }
    }

    #[test]
    fn agents_sessions_go_to_memory_only_with_the_hosts_consent_and_redacted() {
        let session = |sent: &[String]| sent.iter().any(|t| t.contains("terminal session"));
        // Not ticked: the screens aren't even read, and only what the caller passed is sent.
        let d = tempfile::tempdir().unwrap();
        let (sent, read) = sent_for(&crate::store::Config::default(), d.path());
        assert!(!read, "an unticked project's screens are never read");
        assert!(!session(&sent), "{sent:?}");
        // Ticked before transcripts were named: still waiting for the host's yes in Memory.
        let d = tempfile::tempdir().unwrap();
        let mut old: crate::store::Config =
            serde_json::from_str(r#"{"sparkle_projects":["p1"],"sparkle_agent_projects":["p1"]}"#)
                .unwrap();
        let (sent, read) = sent_for(&old, d.path());
        assert!(!read, "no screen is read before the host allows it");
        assert_eq!(sent, ["Ship it"], "the chat goes, no session");
        assert!(!d.path().join("memory/transcripts-p1.json").exists());
        // The host's yes: the session goes too, with the secret redacted like chat.
        assert!(old.allow_sparkle_agents("p1"));
        let (sent, read) = sent_for(&old, d.path());
        assert!(read);
        assert!(session(&sent), "{sent:?}");
        assert!(sent.iter().all(|t| !t.contains(SECRET)), "{sent:?}");
        assert!(sent.iter().any(|t| t.contains(crate::secrets::MARKER)));
        let kept = std::fs::read_to_string(d.path().join("memory/transcripts-p1.json")).unwrap();
        assert!(!kept.contains(SECRET), "nor is it kept on the Mac: {kept}");
        // Unticking forgets the session log, and a later read sends none of it.
        old.set_sparkle("p1", false);
        crate::sparkle::forget(d.path(), "p1");
        assert!(!d.path().join("memory/transcripts-p1.json").exists());
        let (sent, read) = sent_for(&old, d.path());
        assert!(!read);
        assert!(!session(&sent), "{sent:?}");
    }

    #[test]
    fn a_read_that_found_a_memory_still_says_which_other_kinds_are_missing() {
        /// A Sparkle that finds one of each of `0`.
        struct Finds(Vec<String>);
        impl crate::sparkle::Api for Finds {
            fn open(&self, _: &str) -> Result<String, String> {
                Ok("cnv_1".into())
            }
            fn add(&self, _: &str, _: &[crate::sparkle::Turn]) -> Result<(), String> {
                Ok(())
            }
            fn end(&self, _: &str) -> Result<(), String> {
                Ok(())
            }
            fn follow(
                &self,
                _: &str,
                _: Option<&str>,
                _: std::time::Duration,
            ) -> Result<crate::sparkle::Followed, String> {
                let found = |kind: &String| {
                    serde_json::from_value(serde_json::json!({"id": kind, "kind": kind,
                        "title": null, "text": "Ship it", "speaker": {"key": "person:Ana"},
                        "turn_ids": ["sent-m1"]}))
                    .unwrap()
                };
                Ok(crate::sparkle::Followed {
                    moments: self.0.iter().map(found).collect(),
                    ..Default::default()
                })
            }
        }
        let missing_after = |found: &[String]| {
            let dir = tempfile::tempdir().unwrap();
            let events = [crate::chat::Event::Sent {
                ticket: None,
                group_id: None,
                unwatched: false,
                id: "m1".into(),
                at: 5,
                text: "Ship it".into(),
                to: "p".into(),
                label: "AD".into(),
                cook: None,
                context: None,
                author: Default::default(),
            }];
            let state = super::memory_read_in(
                &Finds(found.to_vec()),
                &|| vec!["gotcha".into()],
                None,
                dir.path(),
                "p1",
                "Search",
                &events,
                "",
                std::time::Duration::ZERO,
                &|| true,
                &|| true,
                &|change| change(),
            );
            match state {
                crate::sparkle::MemoryState::Ready { missing, .. } => missing,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(missing_after(&["memory".into()]), ["gotcha"]);
        // Every kind has a find, so there is nothing to ask Sparkle.
        assert!(missing_after(&crate::sparkle::CUSTOM_KINDS).is_empty());
    }

    #[test]
    fn a_read_with_the_persons_own_key_keeps_its_cache_only_in_their_folder() {
        use crate::memory_store::root;
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let ana = root(s, Some("user_ana")).unwrap();
        let events = vec![crate::chat::Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: "m1".into(),
            at: 5,
            text: "Ship it".into(),
            to: "p".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: Default::default(),
        }];
        let read = |hold: crate::sparkle::Holder| {
            super::memory_read_in(
                &QuietSparkle,
                &Vec::new,
                Some("own"),
                &ana,
                "p1",
                "Search",
                &events,
                "",
                std::time::Duration::ZERO,
                &|| true,
                &|| true,
                hold,
            )
        };
        let state = read(&|change| change());
        assert!(
            matches!(
                state,
                crate::sparkle::MemoryState::Ready {
                    key: Some("own"),
                    ..
                }
            ),
            "{state:?}"
        );
        let kept = |dir: &std::path::Path| dir.join("memory/p1.json").exists();
        assert!(kept(&ana), "the signed-in person's own folder keeps it");
        assert!(!kept(s), "nothing in the signed-out cache");
        assert!(!kept(&root(s, Some("user_bo")).unwrap()));
        // Signed out or switched mid-read: the folder it left is not written.
        std::fs::remove_dir_all(&ana).unwrap();
        read(&|_| Err("changed".into()));
        assert!(!kept(&ana) && !kept(s));
    }

    #[test]
    fn here_away_is_owned_by_the_host() {
        assert!(super::presence_host(crate::guest::Mode::Host).is_ok());
        assert!(super::presence_host(crate::guest::Mode::Guest).is_err());
        assert!(super::presence_host(crate::guest::Mode::Fresh).is_err());
    }

    #[test]
    fn throttled_sharing_errors_keep_their_retry_kind_for_the_ui() {
        let error = crate::from_room::<()>(Err(
            "Sharing is busy right now. Wait a minute, then try again.".into(),
        ))
        .unwrap_err();
        assert_eq!(error.kind, "sharing_throttled");
        assert!(!error.message.contains("429"));
        let other = crate::from_room::<()>(Err("Log in again.".into())).unwrap_err();
        assert_eq!(other.kind, "failed");
    }

    #[test]
    fn a_canvas_exports_only_as_a_picture_or_a_scene_file_where_the_person_picked() {
        use base64::Engine;
        let d = tempfile::tempdir().unwrap();
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let scene = r#"{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}"#;
        let (ext, png) = super::export_bytes(Some(b64(b"\x89PNG\r\n\x1a\nfake")), None).unwrap();
        assert_eq!(ext, "png");
        let at = |n: &str| d.path().join(n);
        // The panel's name, in any case, or none: it ends in the export's extension.
        assert_eq!(
            super::export_to(&at("a.PNG"), ext, &png).unwrap(),
            at("a.PNG").display().to_string()
        );
        assert_eq!(
            super::export_to(&at("b"), ext, &png).unwrap(),
            at("b.png").display().to_string()
        );
        assert!(std::fs::read(at("b.png")).unwrap().starts_with(b"\x89PNG"));
        // A name the panel didn't ask about is never written over.
        let e = super::export_to(&at("b"), ext, b"other")
            .unwrap_err()
            .to_string();
        assert!(e.contains("already a file named b.png"), "{e}");
        assert!(std::fs::read(at("b.png")).unwrap().starts_with(b"\x89PNG"));
        let (ext, bytes) = super::export_bytes(None, Some(scene.into())).unwrap();
        super::export_to(&at("c.excalidraw"), ext, &bytes).unwrap();
        assert_eq!(std::fs::read_to_string(at("c.excalidraw")).unwrap(), scene);
        // Only a PNG or an Excalidraw scene, one of them.
        assert!(super::export_bytes(Some(b64(b"not a png")), None).is_err());
        assert!(super::export_bytes(None, Some(r#"{"type":"other"}"#.into())).is_err());
        assert!(super::export_bytes(None, None).is_err());
        assert!(super::export_bytes(Some(b64(b"\x89PNG\r\n\x1a\n")), Some(scene.into())).is_err());
        assert!(super::export_to(std::path::Path::new("rel.png"), "png", &png).is_err());
        let e = super::export_to(&at("missing/x.png"), "png", &png)
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("couldn't save it in") && !e.contains("os error"),
            "{e}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn replacing_a_png_publishes_a_complete_file_without_modifying_the_open_original() {
        use std::io::Read;
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("selection.png");
        std::fs::write(&path, b"original").unwrap();
        let normal_mode = std::fs::metadata(&path).unwrap().permissions().mode();
        let original_mode = normal_mode ^ 0o040;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(original_mode)).unwrap();
        let mut original = std::fs::File::open(&path).unwrap();

        super::export_to(&path, "png", b"replacement").unwrap();

        let mut contents = String::new();
        original.read_to_string(&mut contents).unwrap();
        assert_eq!(contents, "original");
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode(),
            original_mode
        );

        let fresh = dir.path().join("fresh");
        super::export_to(&fresh, "png", b"new image").unwrap();
        assert_eq!(
            std::fs::metadata(fresh.with_extension("png"))
                .unwrap()
                .permissions()
                .mode(),
            normal_mode
        );
    }

    #[test]
    fn env_commands_refuse_a_remote_project_and_wait_for_a_chosen_vault() {
        use crate::bridge::tests::Rig;
        use crate::onepassword::{Choice, Vault};
        let rig = Rig::new();
        let folder = rig.dir.path().to_str().unwrap().to_string();
        let remote = rig.project("box", "chef", &folder);
        let local = rig.project(crate::store::LOCAL, "chef", &folder);
        let refused = |id: &str| super::env_setup(&rig.bridge, id).unwrap_err().to_string();
        assert!(refused(&remote.id).contains("Back up from the Mac that runs this project"));
        assert!(refused(&local.id).contains("Choose a 1Password vault in Settings first"));
        let choice = Choice {
            account: "AAA".into(),
            vault: Vault {
                id: "V1".into(),
                name: "Backups".into(),
            },
        };
        rig.bridge.set_onepassword(Some(choice.clone())).unwrap();
        assert!(refused(&remote.id).contains("Back up from the Mac"));
        let (p, c) = super::env_setup(&rig.bridge, &local.id).unwrap();
        assert_eq!((p.id, c), (local.id, choice));
    }

    #[test]
    fn sign_in_not_set_up_says_so_plainly_without_the_settings_it_needs() {
        let e = UiError::from(crate::auth::AuthError::NotConfigured(
            "set YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID, or write /x/clerk.json".into(),
        ));
        assert_eq!(e.kind, "not_configured");
        assert_eq!(
            e.message,
            "Sign-in isn't available yet. We'll turn it on soon."
        );
        let other = UiError::from(crate::auth::AuthError::Refused("no".into()));
        assert_eq!(other.kind, "auth");
    }

    #[test]
    fn a_join_refused_for_want_of_a_name_reaches_the_window_as_its_own_kind() {
        let e = super::from_room::<()>(Err(crate::guest::NAME_NEEDED.into())).unwrap_err();
        assert_eq!(
            (e.kind.as_str(), e.message.as_str()),
            ("name_needed", crate::guest::NAME_NEEDED)
        );
    }

    #[test]
    fn a_session_that_stopped_working_reaches_the_window_as_auth() {
        for message in [
            crate::auth::AuthError::SignedOut.to_string(),
            crate::relay::SIGN_IN_REFUSED.to_string(),
            crate::guest::REDEEM_SIGN_IN_REFUSED.to_string(),
            crate::rooms::SIGN_IN_FIRST.to_string(),
        ] {
            let e = super::from_room::<()>(Err(message.clone())).unwrap_err();
            assert_eq!(
                (e.kind.as_str(), e.message.as_str()),
                ("auth", message.as_str())
            );
        }
        let other = super::from_room::<()>(Err("Yoke's server answered 500 ".into())).unwrap_err();
        assert_eq!(other.kind, "failed");
    }

    #[test]
    fn a_sign_in_that_couldnt_be_checked_is_not_signed_out() {
        let answer = |e: crate::auth::AuthError| super::person_answer(Err(e));
        assert!(matches!(
            answer(crate::auth::AuthError::SignedOut),
            Ok(None)
        ));
        assert!(matches!(
            answer(crate::auth::AuthError::NotConfigured("x".into())),
            Ok(None)
        ));
        for e in [
            crate::auth::AuthError::Failed("couldn't reach Clerk (Network Error)".into()),
            crate::auth::AuthError::Failed("Keychain read failed (-25308)".into()),
            crate::auth::AuthError::Refused("temporarily_unavailable".into()),
        ] {
            let got = answer(e).unwrap_err();
            assert_eq!(
                (got.kind.as_str(), got.message.as_str()),
                ("unchecked", "Couldn't reach sign-in.")
            );
        }
    }

    #[test]
    fn a_node_command_that_fails_reaches_the_window_in_its_own_words() {
        use crate::auth::AuthError;
        let shown = |token: Result<String, AuthError>, answer: Result<(), String>| {
            let e = super::with_node_sign_in(token, |_| answer).unwrap_err();
            UiError::from(e).message
        };
        assert_eq!(
            shown(
                Ok("t".into()),
                Err("Your account has as many Macs paired as it can hold.".into())
            ),
            "Your account has as many Macs paired as it can hold."
        );
        for e in [AuthError::SignedOut, AuthError::NotConfigured("x".into())] {
            assert_eq!(
                shown(Err(e), Ok(())),
                "Sign up or log in to Yoke first, then try again."
            );
        }
        for e in [
            AuthError::Failed("couldn't reach Clerk (Network Error)".into()),
            AuthError::Refused("temporarily_unavailable".into()),
        ] {
            assert_eq!(
                shown(Err(e), Ok(())),
                "Couldn't reach sign-in. Try again.",
                "still signed in"
            );
        }
    }

    #[test]
    fn only_an_account_actions_own_words_are_marked_fit_to_show() {
        let shown = UiError::from(crate::auth::AuthError::Account("Try again.".into()));
        assert_eq!(
            (shown.kind.as_str(), shown.message.as_str()),
            ("account", "Try again.")
        );
        let raw = UiError::from(crate::auth::AuthError::Failed("upstream said x".into()));
        assert_eq!(raw.kind, "auth");
    }

    #[test]
    fn a_refusal_reaches_the_ui_in_its_own_words_and_raw_failures_stay_marked() {
        let e = UiError::from(crate::bridge::BridgeError::Refused(
            "This folder has a stopped swarm. Resume it before connecting a worker.".into(),
        ));
        assert_eq!(e.kind, "refused");
        assert_eq!(
            e.message,
            "This folder has a stopped swarm. Resume it before connecting a worker."
        );
        assert_eq!(
            UiError::from(crate::bridge::BridgeError::Failed("x".into())).kind,
            "failed"
        );
    }

    #[test]
    fn a_window_error_is_one_capped_line() {
        assert_eq!(
            super::ui_line("TypeError: x is undefined\n    at render (main.ts:9)"),
            "yoke ui: TypeError: x is undefined |     at render (main.ts:9)"
        );
        assert_eq!(
            super::ui_line(&"e".repeat(5000)).len(),
            "yoke ui: ".len() + 2000
        );
    }

    #[test]
    fn an_invite_link_line_keeps_its_room_through_redaction() {
        // As src/guest.ts writes it: a whole 32-character room id would read as a key.
        let line = super::ui_line("invite link for room 01234567: put in the Join form");
        assert_eq!(super::report::redact(&line, None), line);
        let whole = super::ui_line("invite link for room 0123456789abcdef0123456789abcdef: x");
        assert!(!super::report::redact(&whole, None).contains("0123456789abcdef"));
    }

    /// Command names in a `generate_handler![…]` list in `src`, without their module paths.
    fn handled(src: &str) -> Vec<&str> {
        let list = &src[src.find("generate_handler![").expect("handler list") + 18..];
        let list = &list[..list.find(']').unwrap()];
        // An attribute or comment in the list would end it early and hide what follows.
        assert!(
            !list.contains('#') && !list.contains("//"),
            "keep generate_handler! a plain list"
        );
        list.split(',')
            .map(|c| c.trim().rsplit("::").next().unwrap())
            .filter(|c| !c.is_empty())
            .collect()
    }

    /// Every source file with its own `generate_handler!` list, by its path under src/.
    const HANDLER_SOURCES: [(&str, &str); 3] = [
        ("lib.rs", include_str!("lib.rs")),
        ("voice/mod.rs", include_str!("voice/mod.rs")),
        ("speech.rs", include_str!("speech.rs")),
    ];

    /// The invoke handler's prefix routes: each prefix's commands go to that file's list alone.
    const PREFIX_ROUTES: [(&str, &str); 2] = [("voice_", "voice/mod.rs"), ("tts_", "speech.rs")];

    fn all_handled() -> Vec<&'static str> {
        HANDLER_SOURCES
            .iter()
            .flat_map(|(_, src)| handled(src))
            .collect()
    }

    fn rust_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn every_handler_list_is_scanned_by_the_classification_tests() {
        // A module registering its own commands outside HANDLER_SOURCES would skip the guest and
        // stop classification below, and its commands would ship unclassified.
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        let marker = concat!("generate_handler", "![");
        let mut found: Vec<String> = files
            .iter()
            .filter(|f| std::fs::read_to_string(f).unwrap().contains(marker))
            .map(|f| {
                let rel = f.strip_prefix(&src).unwrap();
                rel.components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .collect();
        found.sort();
        let mut listed: Vec<&str> = HANDLER_SOURCES.iter().map(|(path, _)| *path).collect();
        listed.sort();
        assert_eq!(
            found, listed,
            "add each file with a handler list to HANDLER_SOURCES"
        );
    }

    #[test]
    fn prefix_routed_commands_are_only_in_their_routes_list() {
        // The router sends a prefixed command to its route's list before the core list, so the
        // same prefix in any other list can never be reached (tts_charge in lib.rs's list, #628).
        let src = include_str!("lib.rs");
        let router = &src[src
            .find(".invoke_handler(move |invoke|")
            .expect("invoke handler")..];
        let router = &router[..router.find("core_handler(invoke)").expect("core fallback")];
        // Every command meets the mode gate first, and a refusal ends it before any route runs.
        let gate = router
            .find("host_only_refusal(&modes, invoke.message.command(), invoke.message.payload())")
            .expect("the invoke handler checks the window's role and the request's project");
        let refused = &router[gate..router[gate..].find("return true;").unwrap() + gate];
        assert!(refused.contains("invoke.resolver.reject(e);"));
        assert!(gate < router.find("stopped_refusal(").unwrap());
        assert!(gate < router.find("starts_with(\"").unwrap());
        let mut routed: Vec<&str> = router
            .split("starts_with(\"")
            .skip(1)
            .map(|rest| &rest[..rest.find('"').unwrap()])
            .collect();
        routed.sort();
        let mut listed: Vec<&str> = PREFIX_ROUTES.iter().map(|(prefix, _)| *prefix).collect();
        listed.sort();
        assert_eq!(
            routed, listed,
            "PREFIX_ROUTES must match the invoke handler's prefix routes"
        );
        for (prefix, home) in PREFIX_ROUTES {
            for (path, src) in HANDLER_SOURCES {
                for cmd in handled(src) {
                    assert_eq!(
                        cmd.starts_with(prefix),
                        path == home,
                        "{cmd} is in {path}, but {prefix} commands are routed to {home}"
                    );
                }
            }
        }
    }

    #[test]
    fn every_command_is_either_host_only_or_guest_safe() {
        let cmds = all_handled();
        for cmd in &cmds {
            assert!(
                HOST_ONLY.contains(cmd) != GUEST_SAFE.contains(cmd),
                "{cmd} must be in exactly one of HOST_ONLY and GUEST_SAFE"
            );
        }
        for listed in HOST_ONLY.iter().chain(GUEST_SAFE) {
            assert!(
                cmds.contains(listed),
                "{listed} is listed but not a command"
            );
        }
    }

    #[test]
    fn every_command_is_either_refused_or_safe_while_stopped() {
        use crate::stop::{REFUSED, SAFE_WHILE_STOPPED};
        let cmds = all_handled();
        let refused: Vec<&str> = REFUSED.iter().map(|(c, _)| *c).collect();
        for cmd in &cmds {
            assert!(
                refused.contains(cmd) != SAFE_WHILE_STOPPED.contains(cmd),
                "{cmd} must be in exactly one of stop::REFUSED and stop::SAFE_WHILE_STOPPED"
            );
        }
        for listed in refused.iter().chain(SAFE_WHILE_STOPPED) {
            assert!(
                cmds.contains(listed),
                "{listed} is listed but not a command"
            );
        }
    }

    /// The command names of the list declared on the line starting `decl`, in groups: a blank or
    /// comment line ends a group. A name is a quoted identifier opening a line, or a tuple's.
    fn command_groups(src: &str, decl: &str) -> Vec<Vec<String>> {
        let mut lines = src.lines().skip_while(|l| !l.starts_with(decl));
        assert!(lines.next().is_some(), "no line starts with {decl}");
        let mut groups = vec![Vec::new()];
        for line in lines.take_while(|l| !l.starts_with("];")) {
            let t = line.trim();
            if t.is_empty() || t.starts_with("//") {
                groups.push(Vec::new());
                continue;
            }
            let quoted = t.trim_start_matches('(').trim_start();
            let Some(rest) = quoted.strip_prefix('"') else {
                continue;
            };
            let name = rest.split('"').next().unwrap_or("");
            if !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                groups.last_mut().unwrap().push(name.to_string());
            }
        }
        groups.retain(|g| !g.is_empty());
        groups
    }

    /// A Worker project whose build says it began (`started`), then waits for `go`, at most 20 s,
    /// and says it ended (`built`).
    fn slow_worker(
        rig: &crate::bridge::tests::Rig,
        name: &str,
    ) -> (crate::Project, tempfile::TempDir) {
        use crate::site_deploy::tests::{worker_project, BUILDS, WORKER_CONFIG};
        let wait = "echo x >> started; n=0; while [ ! -e go ] && [ $n -lt 400 ]; do sleep 0.05; n=$((n+1)); done";
        let folder = worker_project(WORKER_CONFIG, &format!("{wait}\n{BUILDS}\necho x > built"));
        let project = rig.project(crate::store::LOCAL, name, &folder.path().to_string_lossy());
        (project, folder)
    }

    fn eventually(what: &str, done: impl Fn() -> bool) {
        // Long: a build starts several programs, and a loaded Mac has taken over 10 s to begin one.
        let by = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !done() {
            assert!(std::time::Instant::now() < by, "never happened: {what}");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    /// Deploys a slow Worker, runs `during` while it builds, lets the build end, then runs
    /// `before_upload` with the shared lock held, as another project's change would hold it.
    /// The deploy's answer, and how many uploads reached the relay.
    fn deploy_while(
        during: impl FnOnce(
            &crate::bridge::tests::Rig,
            &crate::Project,
            &std::sync::Arc<crate::stop::Stop>,
        ),
        before_upload: impl FnOnce(&std::sync::Arc<crate::stop::Stop>),
    ) -> (super::R<crate::site_deploy::Entry>, usize) {
        // For any server: the stand-in relay starts later.
        let source = std::sync::Arc::new(|_: &str| Ok("test-token".to_string()));
        let account = crate::site_deploy::DeployAccount::asking(source, || None);
        deploy_as(&account, during, before_upload)
    }

    /// `deploy_while`, signed in as `account` says.
    fn deploy_as(
        account: &crate::site_deploy::DeployAccount,
        during: impl FnOnce(
            &crate::bridge::tests::Rig,
            &crate::Project,
            &std::sync::Arc<crate::stop::Stop>,
        ),
        before_upload: impl FnOnce(&std::sync::Arc<crate::stop::Stop>),
    ) -> (super::R<crate::site_deploy::Entry>, usize) {
        use crate::site_deploy::tests as sites;
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let (project, folder) = slow_worker(&rig, "chef");
        let (base, seen) = sites::relay(vec![
            sites::HOSTS_WORKERS,
            ("200 OK", r#"{"url":"https://chef.workers.dev"}"#),
        ]);
        let answer = std::thread::scope(|scope| {
            let deploy = scope.spawn(|| {
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    account,
                    &project.id,
                    Default::default(),
                    |_, _| {},
                )
            });
            eventually("the build began", || folder.path().join("started").exists());
            during(&rig, &project, &stop);
            let changes = crate::preview_cleanup::changing();
            std::fs::write(folder.path().join("go"), "").unwrap();
            let build = rig.bridge.preview_build(&project.id);
            eventually("the build ended", || folder.path().join("built").exists());
            std::thread::sleep(std::time::Duration::from_millis(300));
            assert!(build.try_lock().is_err(), "the deploy waits for the lock");
            before_upload(&stop);
            drop(changes);
            deploy.join().unwrap()
        });
        if let Ok(entry) = &answer {
            let log = std::fs::read_to_string(rig.bridge.store().dir().join("deploys.jsonl"));
            let last = log
                .unwrap()
                .lines()
                .last()
                .map(serde_json::from_str::<crate::site_deploy::Entry>);
            assert_eq!(&last.unwrap().unwrap(), entry, "the answer is logged");
        }
        let uploads = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(line, _)| line.starts_with("POST "))
            .count();
        (answer, uploads)
    }

    /// Deploys a Worker as user_a, with the sign-in answering `later` once the build began.
    fn deploy_signed_in_then(
        later: Result<String, String>,
    ) -> (super::R<crate::site_deploy::Entry>, usize) {
        use crate::site_deploy::{tests::token_for, DeployAccount};
        let now = std::sync::Arc::new(std::sync::Mutex::new(Ok(token_for("user_a", 1))));
        let asked = std::sync::Arc::clone(&now);
        let account = DeployAccount::asking(
            std::sync::Arc::new(move |_: &str| asked.lock().unwrap().clone()),
            || None,
        );
        deploy_as(&account, |_, _, _| *now.lock().unwrap() = later, |_| {})
    }

    #[test]
    fn a_worker_is_uploaded_when_the_sign_in_was_only_renewed_while_it_built() {
        let renewed = crate::site_deploy::tests::token_for("user_a", 2);
        let (answer, uploads) = deploy_signed_in_then(Ok(renewed));
        let entry = answer.unwrap();
        assert!(entry.ok, "{entry:?}");
        assert_eq!(entry.account.as_deref(), Some("user_a"));
        assert_eq!(uploads, 1);
    }

    #[test]
    fn a_worker_is_not_uploaded_once_the_sign_in_changed_while_it_built() {
        let other = crate::site_deploy::tests::token_for("user_b", 1);
        for (later, why) in [
            (Ok(other), "Someone else signed in to Yoke after you pressed Deploy, so nothing was deployed. Deploy again to publish it from the account signed in now."),
            (Err(crate::auth::AuthError::SignedOut), "Sign up or log in to Yoke to deploy."),
            (Err(crate::auth::AuthError::Failed("couldn't reach Clerk (Dns)".into())), "Yoke couldn't check your sign-in, so nothing was deployed. Check the connection and deploy again."),
        ] {
            let (answer, uploads) = deploy_signed_in_then(later.map_err(|e| e.to_string()));
            let entry = answer.unwrap();
            assert!(!entry.ok, "{entry:?}");
            assert_eq!(entry.reason.as_deref(), Some(why));
            assert_eq!(uploads, 0, "{why}");
        }
    }

    /// Deploys a static site that waits for another build, with the sign-in answering `press`
    /// before the wait and `later` after it. The answer, and how many uploads were sent.
    fn deploy_after_a_wait(
        known: fn() -> Option<String>,
        press: Result<String, String>,
        later: Result<String, String>,
    ) -> (crate::site_deploy::Entry, usize) {
        use crate::site_deploy::{tests as sites, DeployAccount};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("index.html"), "hi").unwrap();
        let project = rig.project(
            crate::store::LOCAL,
            "chef",
            &folder.path().to_string_lossy(),
        );
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = sites::relay(vec![up]);
        let now = std::sync::Arc::new(std::sync::Mutex::new(press));
        let asked = std::sync::Arc::clone(&now);
        let source = std::sync::Arc::new(move |_: &str| asked.lock().unwrap().clone());
        let account = DeployAccount::asking(source, known);
        let build = rig.bridge.preview_build(&project.id);
        let entry = std::thread::scope(|scope| {
            let building = build.lock().unwrap();
            let deploy = scope.spawn(|| {
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    &account,
                    &project.id,
                    Default::default(),
                    |_, _| {},
                )
            });
            eventually("the deploy waits", || {
                std::sync::Arc::strong_count(&build) == 3
            });
            *now.lock().unwrap() = later;
            drop(building);
            deploy.join().unwrap().unwrap()
        });
        let uploads = seen.lock().unwrap().len();
        (entry, uploads)
    }

    #[test]
    fn a_deploy_that_waits_its_turn_is_still_the_account_that_pressed_it() {
        use crate::site_deploy::tests::token_for;
        let a = || Ok(token_for("user_a", 1));
        let b = || Ok(token_for("user_b", 1));
        let unread = || Err("sign-in failed: couldn't reach Clerk (Dns)".to_string());
        let known: fn() -> Option<String> = || Some("user_a".into());
        for (known, press, later, refusal) in [
            (known, a(), a(), None),
            (known, unread(), a(), None),
            (known, a(), b(), Some("Someone else signed in to Yoke")),
            (known, unread(), b(), Some("Someone else signed in to Yoke")),
            (|| None, a(), b(), Some("Someone else signed in to Yoke")),
            (
                || None,
                unread(),
                b(),
                Some("Yoke couldn't check your sign-in"),
            ),
        ] {
            let case = format!("{:?}, {press:?}, {later:?}", known());
            let (entry, uploads) = deploy_after_a_wait(known, press, later);
            match refusal {
                None => {
                    assert_eq!(
                        entry.account.as_deref(),
                        Some("user_a"),
                        "{case}: {entry:?}"
                    );
                    assert_eq!(uploads, 1, "{case}");
                }
                Some(why) => {
                    let said = entry.reason.unwrap_or_default();
                    assert!(said.starts_with(why), "{case}: {said:?}");
                    assert_eq!(uploads, 0, "{case}");
                }
            }
        }
    }

    type Answer = Result<String, String>;
    type SignIn = std::sync::Arc<std::sync::Mutex<Answer>>;

    /// An account that answers as `now` says, which this launch hasn't loaded anyone for. It may
    /// only be asked for `server`'s token.
    fn account_of(now: &SignIn, server: &str) -> crate::site_deploy::DeployAccount {
        let (asked, server) = (std::sync::Arc::clone(now), server.to_string());
        let source = std::sync::Arc::new(move |s: &str| {
            assert_eq!(s, server, "asked for another server's token");
            asked.lock().unwrap().clone()
        });
        crate::site_deploy::DeployAccount::asking(source, || None)
    }

    /// Rolls a preview back behind another change to it, with the sign-in answering `press`
    /// before the wait and `later` after it. The answer, and how many requests were sent.
    fn roll_back_after_a_wait(press: Answer, later: Answer) -> (crate::site_deploy::Entry, usize) {
        let now = std::sync::Arc::new(std::sync::Mutex::new(press));
        let account = |base: &str| {
            account_of(&now, base).named(std::sync::Arc::new(|| {
                Some(("user_a".into(), "Ana".into()))
            }))
        };
        let (answer, sent) = roll_back_while(account, |_, _, _| *now.lock().unwrap() = later);
        (answer.unwrap(), sent)
    }

    /// Rolls a preview back behind another change to it, as the account `account` gives for the relay
    /// it goes to, with `meanwhile` done while it waits. The answer, and how many requests were sent.
    fn roll_back_while(
        account: impl FnOnce(&str) -> crate::site_deploy::DeployAccount,
        meanwhile: impl FnOnce(&crate::store::Store, &std::sync::Arc<crate::stop::Stop>, &str),
    ) -> (super::R<crate::site_deploy::Entry>, usize) {
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = crate::site_deploy::tests::relay(vec![up]);
        let account = account(&base);
        let write = rig.bridge.preview_write(&project.id);
        let answer = std::thread::scope(|scope| {
            let changing = write.lock().unwrap();
            let roll_back = scope.spawn(|| {
                super::roll_back_preview(&rig.bridge, &stop, &base, &account, &project.id, |_| {})
            });
            eventually("the roll back waits", || {
                std::sync::Arc::strong_count(&write) == 3
            });
            meanwhile(rig.bridge.store(), &stop, &project.id);
            drop(changing);
            roll_back.join().unwrap()
        });
        let sent = seen.lock().unwrap().len();
        (answer, sent)
    }

    #[test]
    fn a_roll_back_that_waits_its_turn_is_still_the_account_that_pressed_it() {
        use crate::site_deploy::tests::token_for;
        let a = |n| Ok(token_for("user_a", n));
        let (entry, sent) = roll_back_after_a_wait(a(1), a(2));
        assert!(entry.ok, "{entry:?}");
        assert_eq!(entry.account.as_deref(), Some("user_a"));
        assert_eq!(entry.by.as_deref(), Some("Ana"));
        assert_eq!(sent, 1);
        let failed = |e: crate::auth::AuthError| Err(e.to_string());
        let offline = || {
            failed(crate::auth::AuthError::Failed(
                "couldn't reach Clerk (Dns)".into(),
            ))
        };
        let out = || failed(crate::auth::AuthError::SignedOut);
        let server = "https://not-yoke.invalid".to_string();
        let not_covered = crate::auth::AuthError::NotCovered(server).to_string();
        let elsewhere = || Err(not_covered.clone());
        let b = || Ok(token_for("user_b", 1));
        for (press, later, why) in [
            (a(1), b(), "Someone else signed in to Yoke after you pressed Roll back, so nothing was rolled back. Log in with the account that deployed this preview to roll it back."),
            (offline(), b(), "Yoke couldn't check your sign-in, so nothing was rolled back. Check the connection and try again."),
            (a(1), offline(), "Yoke couldn't check your sign-in, so nothing was rolled back. Check the connection and try again."),
            (out(), b(), "You weren't logged in to Yoke when you pressed Roll back, so nothing was rolled back. Once you're logged in, roll back again."),
            (a(1), out(), "Log in to Yoke to roll the preview back."),
            (elsewhere(), b(), not_covered.as_str()),
            (a(1), elsewhere(), not_covered.as_str()),
        ] {
            let (entry, sent) = roll_back_after_a_wait(press, later);
            assert!(!entry.ok, "{entry:?}");
            assert_eq!(entry.reason.as_deref(), Some(why));
            assert_eq!(sent, 0, "{why}");
        }
    }

    /// What someone does to preview `id`'s keys while it deploys.
    type KeyChange = dyn Fn(&crate::store::Store, &str);

    /// Deploys a Worker whose key is saved as the window saves it. While it builds, `during` runs.
    /// Answers what was logged, the uploads sent and every file Yoke wrote, as one text.
    fn deploy_with_key(
        answer: (&'static str, &'static str),
        during: impl FnOnce(&crate::store::Store, &str) + Send,
    ) -> (crate::site_deploy::Entry, Vec<String>, String) {
        deploy_built_with_key(crate::site_deploy::tests::BUILDS, answer, during, None)
    }

    /// `deploy_with_key`, where the Worker's build runs `script`, and `uploading` runs while the
    /// relay has the upload and hasn't answered it.
    fn deploy_built_with_key(
        script: &str,
        answer: (&'static str, &'static str),
        during: impl FnOnce(&crate::store::Store, &str) + Send,
        uploading: Option<&KeyChange>,
    ) -> (crate::site_deploy::Entry, Vec<String>, String) {
        use crate::site_deploy::tests as deploys;
        fn written(dir: &std::path::Path) -> String {
            std::fs::read_dir(dir)
                .unwrap()
                .flatten()
                .map(|e| match e.path() {
                    p if p.is_dir() => written(&p),
                    p => String::from_utf8_lossy(&std::fs::read(p).unwrap()).into_owned(),
                })
                .collect()
        }
        let rig = crate::bridge::tests::Rig::new();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let gate = "touch started; while [ ! -e go ]; do sleep 0.05; done";
        let folder = deploys::worker_project(deploys::WORKER_CONFIG, &format!("{gate}\n{script}"));
        let at = folder.path().to_string_lossy().to_string();
        let project = rig.project(crate::store::LOCAL, "chef", &at);
        let store = rig.bridge.store();
        crate::worker_keys::set(store, &project.id, "API_KEY", "sk_test_1234567890", None).unwrap();
        let (has_it, arrived) = std::sync::mpsc::channel();
        let (go_on, answered) = std::sync::mpsc::channel::<()>();
        let holds = uploading.is_some();
        let (relay, seen) =
            deploys::relay_holding(vec![deploys::TAKES_KEYS, answer], move |request| {
                if holds && request == 1 {
                    has_it.send(()).unwrap();
                    answered.recv().unwrap();
                }
            });
        let source = std::sync::Arc::new(|_: &str| Ok(deploys::token_for("user_a", 1)));
        let account = crate::site_deploy::DeployAccount::asking(source, || None);
        let entry = std::thread::scope(|s| {
            let deploy = s.spawn(|| {
                let asked = crate::site_deploy::Who::default();
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &relay,
                    &account,
                    &project.id,
                    asked,
                    |_, _| {},
                )
            });
            eventually("the build starts", || {
                folder.path().join("started").exists()
            });
            during(store, &project.id);
            std::fs::write(folder.path().join("go"), "").unwrap();
            if let Some(uploading) = uploading {
                let long = std::time::Duration::from_secs(60);
                arrived.recv_timeout(long).expect("the upload arrives");
                uploading(store, &project.id);
                go_on.send(()).unwrap();
            }
            deploy.join().unwrap().unwrap()
        });
        let seen = seen.lock().unwrap();
        let sent = seen.iter().skip(1).map(|r| r.1.clone()).collect();
        (
            entry,
            sent,
            // Only what Yoke wrote when the project's own files hold the key.
            match script == deploys::BUILDS {
                true => written(rig.dir.path()) + &written(folder.path()),
                false => written(rig.dir.path()),
            },
        )
    }

    #[test]
    fn a_deployed_workers_key_is_in_no_file_or_answer_on_the_mac() {
        let ok = ("200 OK", r#"{"url":"https://a.example"}"#);
        let (entry, sent, files) = deploy_with_key(ok, |_, _| {});
        assert!(entry.ok, "{entry:?}");
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains(r#""secrets":{"API_KEY":"sk_test_1234567890"}"#));
        assert!(files.contains(r#""action":"deploy""#), "the log was read");
        assert!(!files.contains("sk_test_"));
        assert!(!serde_json::to_string(&entry).unwrap().contains("sk_test_"));
        // A relay that quoted the key in its refusal wouldn't get it into the log either.
        let quoting = (
            "400 Bad Request",
            r#"{"error":"invalid_worker sk_test_1234567890"}"#,
        );
        let (entry, _, files) = deploy_with_key(quoting, |_, _| {});
        assert!(!entry.ok);
        assert!(!format!("{entry:?}{files}").contains("sk_test_"));
    }

    #[test]
    fn a_key_in_a_name_or_an_error_stays_out_of_the_log_and_the_answer() {
        let builds = crate::site_deploy::tests::BUILDS;
        let ok = ("200 OK", r#"{"url":"https://a.example"}"#);
        let clean = |entry: &crate::site_deploy::Entry, files: &str| {
            let answer = serde_json::to_string(entry).unwrap();
            assert!(files.contains(r#""action":"deploy""#), "the log was read");
            for part in ["sk_test_", "1234567890"] {
                assert!(!files.contains(part), "{part} in {files}");
                assert!(!answer.contains(part), "{part} in {answer}");
            }
        };
        let in_name = "The key API_KEY is written in a file or setting that has a key in its own name, so it wouldn't stay secret. Have the Worker read it from env.API_KEY instead, then deploy.";
        let hidden =
            "The deploy didn't go through. The reason had one of this preview's keys in it";
        for (script, reason) in [
            // A published file named after the key, with the key in it and without.
            (
                "printf sk_test_1234567890 > public/sk_test_1234567890.js",
                in_name,
            ),
            ("printf hi > public/sk_test_1234567890.js", in_name),
            // A name Yoke can't publish, which its refusal quotes.
            ("printf hi > 'public/sk_test_1234567890 .js'", hidden),
            // What wrangler printed, whole and cut off.
            ("echo '[ERROR] no sk_test_1234567890'; exit 1", hidden),
            ("echo '[ERROR] no sk_test_12'; exit 1", hidden),
        ] {
            let (entry, sent, files) =
                deploy_built_with_key(&format!("{script}\n{builds}"), ok, |_, _| {}, None);
            let said = entry.reason.as_deref().unwrap_or_default();
            assert!(said.starts_with(reason), "{script}: {said}");
            assert!(sent.is_empty(), "{script}");
            clean(&entry, &files);
        }
        // A key removed while the build that quotes it runs.
        let (entry, _, files) = deploy_built_with_key(
            "echo '[ERROR] no sk_test_1234567890'; exit 1",
            ok,
            |store, id| {
                crate::worker_keys::remove(store, id, "API_KEY", None).unwrap();
            },
            None,
        );
        clean(&entry, &files);
        // A relay that names a path with the key in it.
        let quoting = (
            "400 Bad Request",
            r#"{"error":"invalid_path","path":"/sk_test_1234567890.js"}"#,
        );
        let (entry, _, files) = deploy_with_key(quoting, |_, _| {});
        assert!(entry.reason.as_deref().unwrap().starts_with(hidden));
        clean(&entry, &files);
        // A deploy that goes through, leaving out a private file named after the key.
        let (entry, sent, files) = deploy_built_with_key(
            &format!(
                "mkdir -p public/secrets; echo x > public/secrets/sk_test_1234567890\n{builds}"
            ),
            ok,
            |_, _| {},
            None,
        );
        assert!(entry.ok && sent.len() == 1, "{entry:?}");
        let shown = ["/credentials.js", "a file whose name isn't shown"];
        assert_eq!(entry.skipped, shown);
        clean(&entry, &files);
    }

    #[test]
    fn a_key_removed_or_replaced_during_the_upload_stays_out_of_its_result() {
        let builds = crate::site_deploy::tests::BUILDS;
        let leaves_out = format!(
            "mkdir -p public/secrets; echo x > public/secrets/sk_test_1234567890\n{builds}"
        );
        let ok = ("200 OK", r#"{"url":"https://a.example"}"#);
        let quoting = (
            "400 Bad Request",
            r#"{"error":"invalid_path","path":"/sk_test_1234567890.js"}"#,
        );
        let remove = |store: &crate::store::Store, id: &str| {
            assert!(crate::worker_keys::remove(store, id, "API_KEY", None)
                .unwrap()
                .is_empty());
        };
        let replace = |store: &crate::store::Store, id: &str| {
            crate::worker_keys::set(store, id, "API_KEY", "sk_new_0987654321", None).unwrap();
        };
        let changes: [&KeyChange; 2] = [&remove, &replace];
        for change in changes {
            for answer in [ok, quoting] {
                let (entry, sent, files) =
                    deploy_built_with_key(&leaves_out, answer, |_, _| {}, Some(change));
                assert!(sent[0].contains(r#""secrets":{"API_KEY":"sk_test_1234567890"}"#));
                assert_eq!(entry.ok, answer == ok, "{entry:?}");
                if entry.ok {
                    let shown = ["/credentials.js", "a file whose name isn't shown"];
                    assert_eq!(entry.skipped, shown);
                }
                let said = files + &serde_json::to_string(&entry).unwrap();
                assert!(said.contains(r#""action":"deploy""#), "the log was read");
                for part in ["sk_test_", "1234567890", "sk_new_", "0987654321"] {
                    assert!(!said.contains(part), "{part} in {said}");
                }
            }
        }
    }

    #[test]
    fn a_key_removed_or_replaced_during_the_build_isnt_sent_as_it_was() {
        let ok = ("200 OK", r#"{"url":"https://a.example"}"#);
        let (_, sent, _) = deploy_with_key(ok, |store, id| {
            crate::worker_keys::remove(store, id, "API_KEY", None).unwrap();
        });
        assert!(!sent[0].contains("secrets") && !sent[0].contains("sk_test_"));
        let (_, sent, _) = deploy_with_key(ok, |store, id| {
            crate::worker_keys::set(store, id, "API_KEY", "sk_new_0987654321", None).unwrap();
        });
        assert!(sent[0].contains("sk_new_0987654321") && !sent[0].contains("sk_test_"));
    }

    #[test]
    fn a_roll_back_stopped_while_it_waits_asks_for_no_token() {
        let unasked =
            std::sync::Arc::new(|_: &str| -> Answer { panic!("the sign-in was asked for") });
        let account = crate::site_deploy::DeployAccount::asking(unasked, || Some("user_a".into()));
        let (answer, sent) = roll_back_while(
            |_| account,
            |_, stop, _| {
                stop.stop("Ada");
            },
        );
        assert_eq!(answer.unwrap_err().kind, "stopped");
        assert_eq!(sent, 0);
    }

    #[test]
    fn a_roll_back_stopped_while_its_token_is_renewed_sends_nothing() {
        for renewed in [
            Ok(crate::site_deploy::tests::token_for("user_a", 2)),
            Err("sign-in failed: couldn't reach Clerk (Dns)".to_string()),
        ] {
            let rig = crate::bridge::tests::Rig::new();
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
            let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
            let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
            let (base, seen) = crate::site_deploy::tests::relay(vec![up]);
            let pressed = std::sync::Arc::clone(&stop);
            let renewing = std::sync::Arc::new(move |_: &str| {
                pressed.stop("Ada");
                renewed.clone()
            });
            let account =
                crate::site_deploy::DeployAccount::asking(renewing, || Some("user_a".into()));
            let entry =
                super::roll_back_preview(&rig.bridge, &stop, &base, &account, &project.id, |_| {})
                    .unwrap();
            assert_eq!(
                entry.reason.as_deref(),
                Some("Everything is stopped. Resume to roll a preview back.")
            );
            assert_eq!(seen.lock().unwrap().len(), 0);
        }
    }

    const ROLL_BACK_OVERTAKEN: &str = "Everything was stopped after you pressed Roll back, so nothing was rolled back. Roll back again if you still want to.";

    #[test]
    fn a_roll_back_that_waited_through_a_stop_sends_nothing_once_resumed() {
        let token = Ok(crate::site_deploy::tests::token_for("user_a", 1));
        let now = std::sync::Arc::new(std::sync::Mutex::new(token));
        let (answer, sent) = roll_back_while(
            |base| account_of(&now, base),
            |_, stop, _| {
                stop.stop("Ada");
                stop.resume(&[]).unwrap();
            },
        );
        assert_eq!(sent, 0, "{answer:?}");
        assert_eq!(answer.unwrap_err().message, ROLL_BACK_OVERTAKEN);
    }

    #[test]
    fn a_roll_back_whose_token_was_renewed_through_a_stop_sends_nothing_once_resumed() {
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = crate::site_deploy::tests::relay(vec![up]);
        let pressed = std::sync::Arc::clone(&stop);
        let renewing = std::sync::Arc::new(move |_: &str| {
            pressed.stop("Ada");
            pressed.resume(&[]).unwrap();
            Ok(crate::site_deploy::tests::token_for("user_a", 2))
        });
        let account = crate::site_deploy::DeployAccount::asking(renewing, || Some("user_a".into()));
        let entry =
            super::roll_back_preview(&rig.bridge, &stop, &base, &account, &project.id, |_| {})
                .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 0, "{entry:?}");
        assert_eq!(entry.reason.as_deref(), Some(ROLL_BACK_OVERTAKEN));
    }

    #[test]
    fn a_roll_back_of_a_removed_project_says_it_was_removed() {
        let rig = crate::bridge::tests::Rig::new();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = crate::store::Store::new(rig.bridge.store().dir().to_path_buf());
        let id = project.id.clone();
        // Removed once the press is under way, then again before it.
        let source = std::sync::Arc::new(move |_: &str| {
            store.remove_project(&id).unwrap();
            Ok(crate::site_deploy::tests::token_for("user_a", 1))
        });
        let account = crate::site_deploy::DeployAccount::asking(source, || None);
        for when in ["while it waits", "before the press"] {
            let answer = super::roll_back_preview(
                &rig.bridge,
                &stop,
                "http://127.0.0.1:9",
                &account,
                &project.id,
                |_| {},
            );
            let said = answer.unwrap_err();
            assert_eq!(
                (said.kind.as_str(), said.message.as_str()),
                (
                    "invalid",
                    "This project was removed from Yoke, so nothing was rolled back."
                ),
                "{when}"
            );
        }
    }

    #[test]
    fn a_project_gone_or_unreadable_by_the_time_it_is_sent_isnt_rolled_back() {
        const REMOVED: &str = "This project was removed from Yoke, so nothing was rolled back.";
        let known: fn() -> Option<String> = || Some("user_a".into());
        let token = |_: &str| Ok(crate::site_deploy::tests::token_for("user_a", 1));
        let account = crate::site_deploy::DeployAccount::asking(std::sync::Arc::new(token), known);
        let (answer, sent) = roll_back_while(
            |_| account,
            |store, _, id| {
                store.remove_project(id).unwrap();
            },
        );
        assert_eq!(answer.unwrap_err().message, REMOVED);
        assert_eq!(sent, 0);

        type Change = fn(&crate::store::Store, &str);
        let cases: [(Change, &str); 2] = [
            (|store, id| store.remove_project(id).unwrap(), REMOVED),
            (
                |store, _| std::fs::write(store.dir().join("projects.json"), "{").unwrap(),
                "Couldn't read this Mac's projects, so nothing was rolled back. Try again.",
            ),
        ];
        let signed_out = || Err(crate::auth::AuthError::SignedOut.to_string());
        let answers: [fn() -> Answer; 2] = [
            || Ok(crate::site_deploy::tests::token_for("user_a", 2)),
            signed_out,
        ];
        for ((change, why), renewed) in cases.into_iter().flat_map(|c| answers.map(|a| (c, a))) {
            let rig = crate::bridge::tests::Rig::new();
            let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
            let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
            let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
            let (base, seen) = crate::site_deploy::tests::relay(vec![up]);
            let store = crate::store::Store::new(rig.bridge.store().dir().to_path_buf());
            let product = format!("{}.menu", project.id);
            let renewing = std::sync::Arc::new(move |_: &str| {
                change(&store, &project.id);
                renewed()
            });
            let account = crate::site_deploy::DeployAccount::asking(renewing, known);
            let entry =
                super::roll_back_preview(&rig.bridge, &stop, &base, &account, &product, |_| {})
                    .unwrap();
            assert_eq!(entry.reason.as_deref(), Some(why));
            assert_eq!(seen.lock().unwrap().len(), 0);
        }
    }

    #[test]
    fn a_roll_back_that_cant_run_asks_nobody_who_is_signed_in() {
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let source = std::sync::Arc::new(|_: &str| -> Result<String, String> {
            panic!("the sign-in was asked for")
        });
        let account = crate::site_deploy::DeployAccount::asking(source, || None);
        let roll_back = |id: &str| {
            super::roll_back_preview(
                &rig.bridge,
                &stop,
                "http://127.0.0.1:9",
                &account,
                id,
                |_| {},
            )
        };
        assert!(roll_back("01GONE").is_err());
        stop.stop("Ada");
        assert_eq!(roll_back(&project.id).unwrap_err().kind, "stopped");
    }

    /// Deploys a static site, with `person` reading who is signed in for the log's name.
    fn deploy_named(
        now: &SignIn,
        person: crate::site_deploy::SignedIn,
    ) -> (crate::site_deploy::Entry, usize) {
        let rig = crate::bridge::tests::Rig::new();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("index.html"), "hi").unwrap();
        let project = rig.project(
            crate::store::LOCAL,
            "chef",
            &folder.path().to_string_lossy(),
        );
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = crate::site_deploy::tests::relay(vec![up]);
        let account = account_of(now, &base).named(person);
        let entry = super::deploy_preview(
            &rig.bridge,
            &stop,
            &base,
            &account,
            &project.id,
            Default::default(),
            |_, _| {},
        )
        .unwrap();
        let sent = seen.lock().unwrap().len();
        (entry, sent)
    }

    #[test]
    fn a_deploy_is_never_one_persons_under_anothers_name() {
        use crate::site_deploy::tests::token_for;
        let a = || std::sync::Arc::new(std::sync::Mutex::new(Ok(token_for("user_a", 1))));
        // Someone else signs in while Ana's name is being read.
        let now = a();
        let signs_in = std::sync::Arc::clone(&now);
        let (entry, sent) = deploy_named(
            &now,
            std::sync::Arc::new(move || {
                *signs_in.lock().unwrap() = Ok(token_for("user_b", 1));
                Some(("user_a".into(), "Ana".into()))
            }),
        );
        assert_eq!(entry.by.as_deref(), Some("Ana"));
        assert!(!entry.ok, "{entry:?}");
        assert_eq!(sent, 0);
        // They signed in before the name was read: it isn't Ana's.
        let (entry, _) = deploy_named(
            &a(),
            std::sync::Arc::new(|| Some(("user_b".into(), "Bo".into()))),
        );
        let named = (entry.account.as_deref(), entry.by.as_deref());
        assert_eq!(named, (Some("user_a"), None));
        // A token that doesn't say whose it is names nobody.
        let now = std::sync::Arc::new(std::sync::Mutex::new(Ok("test-token".into())));
        let (entry, _) = deploy_named(
            &now,
            std::sync::Arc::new(|| Some(("user_a".into(), "Ana".into()))),
        );
        assert!(entry.ok, "{entry:?}");
        assert_eq!((entry.account, entry.by), (None, None));
    }

    #[test]
    fn a_worker_that_builds_keeps_no_other_preview_waiting() {
        let (answer, uploads) = deploy_while(
            |rig, project, _| {
                // What Take down and Roll back hold, of this project or another.
                let (got, held) = std::sync::mpsc::channel();
                let write = rig.bridge.preview_write(&project.id);
                std::thread::spawn(move || {
                    let _changes = crate::preview_cleanup::changing();
                    let _write = write.lock().unwrap();
                    let _ = got.send(());
                });
                held.recv_timeout(std::time::Duration::from_secs(5))
                    .expect("a change to a preview waited for the build");
            },
            |_| {},
        );
        let entry = answer.unwrap();
        assert!(entry.ok, "{entry:?}");
        assert_eq!(entry.url.as_deref(), Some("https://chef.workers.dev"));
        assert_eq!(uploads, 1);
    }

    #[test]
    fn a_project_forgotten_while_its_worker_builds_is_not_deployed() {
        let (answer, uploads) = deploy_while(
            |rig, project, _| {
                let store = rig.bridge.store();
                store
                    .remove_project_with_preview_cleanup(&project.id, "https://relay.test")
                    .unwrap();
            },
            |_| {},
        );
        assert_eq!(
            answer.unwrap_err().message,
            "This project was removed from Yoke before its preview was ready, so nothing was deployed."
        );
        assert_eq!(uploads, 0);
    }

    #[test]
    fn a_preview_taken_down_while_its_worker_builds_stays_down() {
        use crate::site_deploy::{log, Outcome};
        let (answer, uploads) = deploy_while(
            |rig, project, _| {
                log(
                    rig.bridge.store(),
                    &project.id,
                    "take_down",
                    &Outcome::TakenDown,
                    1,
                );
            },
            |_| {},
        );
        let entry = answer.unwrap();
        assert!(!entry.ok, "{entry:?}");
        assert_eq!(
            entry.reason.as_deref(),
            Some("This preview was taken down after you pressed Deploy, so nothing was deployed. Deploy again to put it back up.")
        );
        assert_eq!(uploads, 0);
    }

    #[test]
    fn a_preview_rolled_back_while_its_worker_builds_stays_rolled_back() {
        use crate::site_deploy::{log, Outcome};
        let (answer, uploads) = deploy_while(
            |rig, project, _| {
                let back = Outcome::RolledBack {
                    url: "https://chef.workers.dev".into(),
                };
                log(rig.bridge.store(), &project.id, "roll_back", &back, 1);
            },
            |_| {},
        );
        assert_eq!(
            answer.unwrap().reason.as_deref(),
            Some("This preview was rolled back after you pressed Deploy, so the new version wasn't deployed. Deploy again to publish it.")
        );
        assert_eq!(uploads, 0);
    }

    /// Returns once a second deploy of `project` is waiting for the first one's build: the map,
    /// this function and each deploy hold the lock's Arc.
    fn waits_to_build(rig: &crate::bridge::tests::Rig, project: &crate::Project) {
        let build = rig.bridge.preview_build(&project.id);
        eventually("the second deploy waits", || {
            std::sync::Arc::strong_count(&build) == 4
        });
    }

    #[test]
    fn a_take_down_also_stops_a_deploy_already_waiting_for_another_build() {
        use crate::site_deploy::{log, tests as sites, DeployAccount, Outcome};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let (project, folder) = slow_worker(&rig, "chef");
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = sites::relay(vec![sites::HOSTS_WORKERS, sites::HOSTS_WORKERS, up]);
        let account = DeployAccount::holding("test-token", &base);
        std::thread::scope(|scope| {
            let deploy = || {
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    &account,
                    &project.id,
                    Default::default(),
                    |_, _| {},
                )
            };
            let first = scope.spawn(deploy);
            eventually("the first build began", || {
                folder.path().join("started").exists()
            });
            let second = scope.spawn(deploy);
            waits_to_build(&rig, &project);
            log(
                rig.bridge.store(),
                &project.id,
                "take_down",
                &Outcome::TakenDown,
                1,
            );
            std::fs::write(folder.path().join("go"), "").unwrap();
            assert!(!first.join().unwrap().unwrap().ok);
            assert!(!second.join().unwrap().unwrap().ok);
        });
        let seen = seen.lock().unwrap();
        assert!(seen.iter().all(|(line, _)| line.starts_with("GET ")));
    }

    #[test]
    fn a_preview_taken_down_or_rolled_back_earlier_deploys_again() {
        use crate::site_deploy::{log, tests as sites, DeployAccount, Outcome};
        let back = Outcome::RolledBack {
            url: "https://chef.workers.dev".into(),
        };
        for (action, earlier) in [("take_down", Outcome::TakenDown), ("roll_back", back)] {
            let rig = crate::bridge::tests::Rig::new();
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
            let (project, folder) = slow_worker(&rig, "chef");
            std::fs::write(folder.path().join("go"), "").unwrap();
            log(rig.bridge.store(), &project.id, action, &earlier, 1);
            let (base, seen) = sites::relay(vec![
                sites::HOSTS_WORKERS,
                ("200 OK", r#"{"url":"https://chef.workers.dev"}"#),
            ]);
            let account = DeployAccount::holding("test-token", &base);
            let entry = super::deploy_preview(
                &rig.bridge,
                &stop,
                &base,
                &account,
                &project.id,
                Default::default(),
                |_, _| {},
            )
            .unwrap();
            assert!(entry.ok, "after {action}: {entry:?}");
            assert_eq!(seen.lock().unwrap().len(), 2);
        }
    }

    #[test]
    fn a_deploy_log_that_cant_be_read_sends_nothing() {
        let (answer, uploads) = deploy_while(
            |rig, _, _| {
                // A folder where the file goes: reading it fails, and not as a missing file.
                std::fs::create_dir(rig.bridge.store().dir().join("deploys.jsonl")).unwrap();
            },
            |_| {},
        );
        assert_eq!(
            answer.unwrap_err().message,
            "Couldn't read this Mac's record of deploys, so nothing was deployed."
        );
        assert_eq!(uploads, 0);
    }

    #[test]
    fn a_project_forgotten_while_its_deploy_waits_is_not_built() {
        use crate::site_deploy::DeployAccount;
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let (project, folder) = slow_worker(&rig, "chef");
        std::fs::write(folder.path().join("go"), "").unwrap();
        let account = DeployAccount::holding("test-token", "http://127.0.0.1:9");
        let build = rig.bridge.preview_build(&project.id);
        std::thread::scope(|scope| {
            let building = build.lock().unwrap();
            let deploy = scope.spawn(|| {
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    "http://127.0.0.1:9",
                    &account,
                    &project.id,
                    Default::default(),
                    |_, _| {},
                )
            });
            eventually("the deploy waits", || {
                std::sync::Arc::strong_count(&build) == 3
            });
            rig.bridge
                .store()
                .remove_project_with_preview_cleanup(&project.id, "https://relay.test")
                .unwrap();
            drop(building);
            assert!(deploy.join().unwrap().is_err());
        });
        assert!(!folder.path().join("started").exists());
    }

    #[test]
    fn stop_pressed_between_the_build_and_the_upload_sends_nothing() {
        let (answer, uploads) = deploy_while(
            |_, _, _| {},
            |stop| {
                stop.stop("Ada");
            },
        );
        let entry = answer.unwrap();
        assert!(!entry.ok, "{entry:?}");
        assert_eq!(
            entry.reason.as_deref(),
            Some("Everything is stopped. Resume to deploy a preview.")
        );
        assert_eq!(uploads, 0);
    }

    const DEPLOY_OVERTAKEN: &str = "Everything was stopped after you pressed Deploy, so nothing was deployed. Deploy again to publish it.";

    #[test]
    fn a_deploy_that_waited_for_another_build_through_a_stop_sends_nothing_once_resumed() {
        use crate::site_deploy::{tests as sites, DeployAccount};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("index.html"), "hi").unwrap();
        let path = folder.path().to_string_lossy();
        let project = rig.project(crate::store::LOCAL, "chef", &path);
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = sites::relay(vec![up]);
        let account = DeployAccount::holding("test-token", &base);
        let build = rig.bridge.preview_build(&project.id);
        let answer = std::thread::scope(|scope| {
            let building = build.lock().unwrap();
            let deploy = scope.spawn(|| {
                let asked = Default::default();
                let logged = |_: &_, _: &_| {};
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    &account,
                    &project.id,
                    asked,
                    logged,
                )
            });
            waits_to_build(&rig, &project);
            stop.stop("Ada");
            stop.resume(&[]).unwrap();
            drop(building);
            deploy.join().unwrap()
        });
        assert_eq!(seen.lock().unwrap().len(), 0, "{answer:?}");
        assert_eq!(answer.unwrap_err().message, DEPLOY_OVERTAKEN);
    }

    #[test]
    fn a_deploy_whose_token_was_renewed_through_a_stop_sends_nothing_once_resumed() {
        use crate::site_deploy::{tests as sites, DeployAccount};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("index.html"), "hi").unwrap();
        let path = folder.path().to_string_lossy();
        let project = rig.project(crate::store::LOCAL, "chef", &path);
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = sites::relay(vec![up]);
        // The person is known without asking, so the first renewal is the one just before sending.
        let pressed = std::sync::Arc::clone(&stop);
        let renewing = std::sync::Arc::new(move |_: &str| {
            pressed.stop("Ada");
            pressed.resume(&[]).unwrap();
            Ok(sites::token_for("user_a", 2))
        });
        let account = DeployAccount::asking(renewing, || Some("user_a".into()));
        let asked = Default::default();
        let logged = |_: &_, _: &_| {};
        let entry = super::deploy_preview(
            &rig.bridge,
            &stop,
            &base,
            &account,
            &project.id,
            asked,
            logged,
        )
        .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 0, "{entry:?}");
        assert_eq!(entry.reason.as_deref(), Some(DEPLOY_OVERTAKEN));
    }

    #[test]
    fn a_stop_during_a_build_ends_it_and_the_deploy_though_everything_is_resumed() {
        use crate::site_deploy::{tests as sites, DeployAccount};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let (project, folder) = slow_worker(&rig, "chef");
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, seen) = sites::relay(vec![sites::HOSTS_WORKERS, up]);
        let account = DeployAccount::holding("test-token", &base);
        let entry = std::thread::scope(|scope| {
            let deploy = scope.spawn(|| {
                let asked = Default::default();
                let logged = |_: &_, _: &_| {};
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    &account,
                    &project.id,
                    asked,
                    logged,
                )
            });
            eventually("the build began", || folder.path().join("started").exists());
            stop.stop("Ada");
            stop.resume(&[]).unwrap();
            deploy.join().unwrap().unwrap()
        });
        assert_eq!(entry.reason.as_deref(), Some(DEPLOY_OVERTAKEN));
        assert!(!folder.path().join("built").exists(), "the build went on");
        let sent = seen.lock().unwrap();
        assert!(!sent.iter().any(|(line, _)| line.starts_with("POST ")));
    }

    #[test]
    fn a_stop_resumed_between_the_build_and_the_upload_sends_nothing() {
        let (answer, uploads) = deploy_while(
            |_, _, _| {},
            |stop| {
                stop.stop("Ada");
                stop.resume(&[]).unwrap();
            },
        );
        assert_eq!(uploads, 0, "{answer:?}");
        let entry = answer.unwrap();
        assert_eq!(entry.reason.as_deref(), Some(DEPLOY_OVERTAKEN));
    }

    #[test]
    fn one_project_builds_one_deploy_at_a_time() {
        use crate::site_deploy::{tests as sites, DeployAccount};
        let rig = crate::bridge::tests::Rig::new();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
        let (project, folder) = slow_worker(&rig, "chef");
        let up = ("200 OK", r#"{"url":"https://chef.workers.dev"}"#);
        let (base, _seen) = sites::relay(vec![sites::HOSTS_WORKERS, up, sites::HOSTS_WORKERS, up]);
        let account = DeployAccount::holding("test-token", &base);
        let builds = || {
            std::fs::read_to_string(folder.path().join("started"))
                .map_or(0, |text| text.lines().count())
        };
        std::thread::scope(|scope| {
            let deploy = || {
                super::deploy_preview(
                    &rig.bridge,
                    &stop,
                    &base,
                    &account,
                    &project.id,
                    Default::default(),
                    |_, _| {},
                )
            };
            let first = scope.spawn(deploy);
            eventually("the first build began", || builds() == 1);
            let second = scope.spawn(deploy);
            waits_to_build(&rig, &project);
            std::thread::sleep(std::time::Duration::from_millis(500));
            let during_the_first = builds();
            std::fs::write(folder.path().join("go"), "").unwrap();
            assert!(first.join().unwrap().unwrap().ok);
            assert!(second.join().unwrap().unwrap().ok);
            assert_eq!(during_the_first, 1);
            assert_eq!(builds(), 2);
        });
    }

    #[test]
    fn who_may_be_picked_is_read_from_the_saved_room_before_it_connects() {
        // The live view has no members until the room connects; `Rooms::members` falls back to
        // the saved room, so a pick of a member isn't refused or dropped meanwhile.
        let live_only = [
            "view(&id).map(|v| v.members)",
            "view(id).map(|v| v.members)",
        ];
        let src = include_str!("lib.rs");
        let body = &src[..src.find("#[cfg(test)]\nmod tests").unwrap_or(src.len())];
        for pattern in live_only {
            assert!(
                !body.contains(pattern),
                "use rooms.members(..) instead of .{pattern}"
            );
        }
    }

    #[test]
    fn every_command_list_is_sorted_within_its_groups() {
        // Kept in order so that two pull requests adding commands touch different lines.
        let lists = [
            (
                "HOST_ONLY",
                command_groups(include_str!("lib.rs"), "const HOST_ONLY"),
            ),
            (
                "GUEST_SAFE",
                command_groups(include_str!("lib.rs"), "const GUEST_SAFE"),
            ),
            (
                "stop::REFUSED",
                command_groups(include_str!("stop.rs"), "pub const REFUSED"),
            ),
            (
                "stop::SAFE_WHILE_STOPPED",
                command_groups(include_str!("stop.rs"), "pub const SAFE_WHILE_STOPPED"),
            ),
        ];
        for (list, groups) in &lists {
            assert!(
                groups.iter().map(Vec::len).sum::<usize>() > 10,
                "{list}: no commands read"
            );
            for group in groups {
                for pair in group.windows(2) {
                    assert!(
                        pair[0] < pair[1],
                        "{list}: put {} before {}. Each group, between blank or comment lines, is in alphabetical order, so commands added at once land in different places",
                        pair[1],
                        pair[0]
                    );
                }
            }
        }
    }

    #[test]
    fn command_groups_split_at_comments_and_read_tuples() {
        let src = "const L: &[(&str, &str)] = &[\n    // one\n    (\"b_cmd\", \"why\"),\n    (\n        \"a_cmd\",\n        \"a reason\",\n    ),\n\n    \"c_cmd\",\n];\n\"z\",\n";
        assert_eq!(
            command_groups(src, "const L"),
            vec![
                vec!["b_cmd".to_string(), "a_cmd".to_string()],
                vec!["c_cmd".to_string()]
            ]
        );
    }

    #[test]
    fn only_the_hosts_queued_message_to_the_concierge_goes_unwatched() {
        use crate::guest::Mode;
        assert!(!super::unwatched_refusal(
            Mode::Host,
            true,
            false,
            Some("sous")
        ));
        for (mode, steer, cook) in [
            (Mode::Guest, false, Some("sous")),
            (Mode::Fresh, false, Some("sous")),
            (Mode::Host, true, Some("sous")),
            (Mode::Host, false, Some("eng1")),
            (Mode::Host, false, None),
        ] {
            assert!(
                super::unwatched_refusal(mode, true, steer, cook),
                "{mode:?} {steer} {cook:?}"
            );
            assert!(!super::unwatched_refusal(mode, false, steer, cook));
        }
    }

    #[test]
    fn a_steer_needs_a_room_one_agent_and_no_quote() {
        use crate::guest::Mode;
        assert_eq!(
            super::steer_refusal(Mode::Guest, false, None, Some("q")),
            None
        );
        assert_eq!(
            super::steer_refusal(Mode::Host, true, Some("eng1"), None),
            None
        );
        assert_eq!(
            super::steer_refusal(Mode::Host, true, Some("eng1"), Some(" ")),
            None
        );
        // A guest's steer is the host's to allow; a window that joined no room has no one to ask.
        assert_eq!(
            super::steer_refusal(Mode::Guest, true, Some("eng1"), None),
            None
        );
        assert!(super::steer_refusal(Mode::Fresh, true, Some("eng1"), None)
            .unwrap()
            .starts_with("Only an Admin can steer"));
        assert!(super::steer_refusal(Mode::Guest, true, Some("sous"), None).is_some());
        // A guest's steer to no agent stops here, before it could become a queued message.
        assert_eq!(
            super::steer_refusal(Mode::Guest, true, None, None),
            Some(super::STEER_ONE_AGENT)
        );
        assert!(super::steer_refusal(Mode::Guest, true, Some("eng1"), Some("[q]")).is_some());
        for cook in [None, Some("sous")] {
            assert!(super::steer_refusal(Mode::Host, true, cook, None).is_some());
        }
        assert!(super::steer_refusal(Mode::Host, true, Some("eng1"), Some("[quote]")).is_some());
    }

    #[test]
    fn while_stopped_a_command_that_starts_work_is_refused_with_what_it_would_start() {
        let e = super::stopped_refusal(true, "chat_send").unwrap();
        assert_eq!(e.kind, "stopped");
        assert_eq!(
            e.message,
            "Everything is stopped. Resume to send to an agent."
        );
        assert!(super::stopped_refusal(false, "chat_send").is_none());
        assert!(super::stopped_refusal(true, "chat_history").is_none());
        assert!(super::stopped_refusal(true, "resume_all").is_none());
    }

    #[test]
    fn while_stopped_the_fleet_is_not_read() {
        assert_eq!(
            super::stopped_refusal(true, "fleet_read").unwrap().message,
            "Everything is stopped. Resume to read your Macs' agents."
        );
        assert!(super::stopped_refusal(false, "fleet_read").is_none());
    }

    #[test]
    fn while_stopped_a_picked_product_folder_asks_the_relay_nothing() {
        let e = super::stopped_refusal(true, "site_product_plan").unwrap();
        assert_eq!(e.kind, "stopped");
        assert_eq!(
            e.message,
            "Everything is stopped. Resume to check what a folder deploys."
        );
    }

    #[test]
    fn while_stopped_no_screenshot_is_taken_but_screen_recording_can_still_be_set_up() {
        let e = super::stopped_refusal(true, "screenshot_take").unwrap();
        // The window shows a refusal of this kind as its message alone.
        assert_eq!(e.kind, "stopped");
        assert_eq!(
            e.message,
            "Everything is stopped. Resume to take a screenshot."
        );
        assert!(super::stopped_refusal(false, "screenshot_take").is_none());
        for cmd in [
            "screenshot_access",
            "screenshot_open_settings",
            "chat_attach",
        ] {
            assert!(super::stopped_refusal(true, cmd).is_none(), "{cmd}");
        }
    }

    #[test]
    fn while_stopped_read_aloud_can_neither_charge_nor_speak_but_can_stop() {
        for cmd in ["tts_charge", "tts_speak", "tts_natural"] {
            assert_eq!(
                super::stopped_refusal(true, cmd).unwrap().message,
                "Everything is stopped. Resume to read a reply aloud."
            );
        }
        assert_eq!(
            super::stopped_refusal(true, "tts_preview").unwrap().message,
            "Everything is stopped. Resume to preview a voice."
        );
        assert!(super::stopped_refusal(true, "tts_stop").is_none());
        assert!(super::stopped_refusal(true, "tts_voices").is_none());
    }

    #[test]
    fn while_stopped_an_invite_that_couldnt_be_withdrawn_is_still_told() {
        let told = |stopped, message: &str| {
            let e = super::UiError {
                kind: "failed".into(),
                message: message.into(),
            };
            super::unsent_refusal(stopped, "room_invite_email", e).message
        };
        for left in [
            super::rooms::INVITE_NOT_WITHDRAWN,
            super::rooms::REQUESTER_NOT_REOPENED,
        ] {
            assert_eq!(told(true, left), left);
        }
        assert_eq!(
            told(true, super::rooms::INVITE_NOT_EMAILED),
            "Everything is stopped. Resume to invite someone."
        );
        assert_eq!(told(false, "other"), "other");
    }

    #[test]
    fn while_stopped_the_host_can_still_cut_people_off_but_not_invite_them() {
        for cmd in [
            "room_link_revoke",
            "room_links_revoke_all",
            "room_delete",
            "room_invites",
        ] {
            assert!(super::stopped_refusal(true, cmd).is_none(), "{cmd}");
        }
        for cmd in ["room_link", "room_invite", "room_invite_email"] {
            assert_eq!(
                super::stopped_refusal(true, cmd).unwrap().message,
                "Everything is stopped. Resume to invite someone.",
                "{cmd}"
            );
        }
    }

    #[test]
    fn a_window_is_told_whether_its_accountable_pick_changed_and_who_it_was() {
        let c = |before: Option<&str>, after: Option<&str>, version| crate::accountable::Changed {
            before: before.map(crate::arci_lists::Entry::from),
            after: after.map(crate::arci_lists::Entry::from),
            version,
        };
        assert_eq!(
            super::accountable_answer(c(Some("Ana"), Some("Sam"), 3)),
            serde_json::json!({ "changed": true, "before": "Ana", "version": 3 })
        );
        assert_eq!(
            super::accountable_answer(c(Some("Ana"), Some("Ana"), 2)),
            serde_json::json!({ "changed": false, "before": "Ana", "version": 2 })
        );
        assert_eq!(
            super::accountable_answer(c(None, Some("Ana"), 1)),
            serde_json::json!({ "changed": true, "before": "", "version": 1 })
        );
        // Two who share a name: Undo puts back the one it was, by id.
        let sam = |id: &str| crate::arci_lists::Entry::Person {
            id: id.into(),
            name: "Sam".into(),
        };
        let changed = crate::accountable::Changed {
            before: Some(sam("s1")),
            after: Some(sam("s2")),
            version: 4,
        };
        assert_eq!(
            super::accountable_answer(changed),
            serde_json::json!({ "changed": true, "before": "Sam", "before_id": "s1", "version": 4 })
        );
    }

    #[test]
    fn a_guest_may_only_run_what_is_listed_guest_safe() {
        for cmd in ["bead_write", "bead_set_priority", "bead_show", "agent_type"] {
            assert!(!guest_may(cmd), "{cmd}");
        }
        assert!(!guest_may("a_command_nobody_classified"));
        assert!(!guest_may("set_backlog_sweep"));
        assert!(guest_may("chat_send"));
        assert!(guest_may("guest_join"));
        assert!(!guest_may("tts_speak"));
        assert!(!guest_may("tts_natural"));
        assert!(!guest_may("tts_natural_preference"));
        assert!(!guest_may("tts_preview"));
        assert!(guest_may("tts_stop"));
        assert!(!guest_may("open_spoken_content"));
        // Bots and Help answer the host, so their lines go only in this Mac's own threads.
        assert!(!guest_may("chat_record"));
        assert!(guest_may("room_task_changes"));
        // Who is Accountable: read from the host's snapshot, changed by asking the host's app.
        assert!(guest_may("room_accountable"));
        assert!(guest_may("accountable_set"));
        assert!(!guest_may("accountable_list"));
    }

    #[test]
    fn a_mac_that_hosts_reads_an_image_only_from_the_projects_own_thread() {
        let d = tempfile::tempdir().unwrap();
        let (g, _) = crate::guest::tests::host_that_joined(d.path());
        let room = crate::guest::tests::ROOM;
        let image = |thread: &str| format!("yoke-image:{thread}.0.0.100");
        assert!(super::own_image(&g, "mine", &image("mine")));
        // A message in the joined project can name this Mac's own threads, or the room's id.
        assert!(!super::own_image(&g, room, &image("mine")));
        assert!(!super::own_image(&g, room, &image(room)));
        // A message in one of this Mac's projects can't reach into another's thread.
        assert!(!super::own_image(&g, "mine", &image("other")));
        assert!(!super::own_image(&g, "", &image("mine")));
        assert!(!super::own_image(&g, "mine", "mine.0.0.100"));
    }

    #[test]
    fn an_invited_person_keeps_and_lists_their_own_sketches_as_they_draft_them() {
        use serde_json::json;
        let d = tempfile::tempdir().unwrap();
        let (hosts_too, _) = crate::guest::tests::host_that_joined(d.path());
        let only_joined = crate::guest::Guest::new(d.path().join("fresh"));
        let room = crate::guest::tests::ROOM;
        for g in [&hosts_too, &only_joined] {
            for cmd in [
                "sketch_draft",
                "sketch_history",
                "sketch_history_keep",
                "sketch_history_remove",
                "sketch_history_removed",
                "sketch_history_restore",
                "sketch_history_scene",
            ] {
                let args = tauri::ipc::InvokeBody::Json(json!({ "id": room, "entry": "e" }));
                assert!(super::host_only_refusal(g, cmd, &args).is_none(), "{cmd}");
            }
        }
    }

    #[test]
    fn a_guest_with_no_projects_of_its_own_keeps_and_reopens_a_sketch_of_the_joined_project() {
        let d = tempfile::tempdir().unwrap();
        let (g, dir) = crate::guest::tests::guest_that_joined(d.path());
        let room = crate::guest::tests::ROOM;
        let store = crate::store::Store::new(dir.clone());
        assert!(!dir.join("projects.json").exists());
        assert_eq!(super::sketch_project(&store, &g, room).unwrap(), room);
        let kept = crate::sketch::Draft {
            scene: r#"{"type":"excalidraw","elements":[],"files":{}}"#.into(),
            note: "Move the heading".into(),
            channel: None,
            entry: None,
        };
        let id = super::sketch_project(&store, &g, room).unwrap();
        crate::sketch::draft(store.dir(), &id, Some(kept.clone()), false).unwrap();
        let id = super::sketch_project(&store, &g, room).unwrap();
        assert_eq!(
            crate::sketch::draft(store.dir(), &id, None, false).unwrap(),
            Some(kept)
        );
        // Neither another room nor a project this Mac doesn't keep is found, nor an empty id.
        for other in ["fedcba9876543210fedcba9876543210", ""] {
            assert_eq!(
                super::sketch_project(&store, &g, other).unwrap_err().kind(),
                std::io::ErrorKind::NotFound,
                "{other:?}"
            );
        }
        // This Mac's own project is still found once it keeps one.
        crate::store::keep_test_project(&dir, "mine");
        assert_eq!(super::sketch_project(&store, &g, "mine").unwrap(), "mine");
    }

    #[test]
    fn a_mac_that_hosts_runs_host_only_commands_for_its_own_projects_and_not_the_joined_one() {
        use serde_json::json;
        let d = tempfile::tempdir().unwrap();
        let (g, _) = crate::guest::tests::host_that_joined(d.path());
        let room = crate::guest::tests::ROOM;
        let refused = |g: &crate::guest::Guest, cmd: &str, args: serde_json::Value| {
            super::host_only_refusal(g, cmd, &tauri::ipc::InvokeBody::Json(args)).map(|e| e.kind)
        };
        let no = Some("host_only".to_string());
        for cmd in [
            "remove_project",
            "deploy_inspect",
            "deploy_merged_count",
            "chat_interrupt",
            "chat_agent_action",
            "library_make_memories",
            "bd_init",
            "sketch_scene",
        ] {
            assert_eq!(refused(&g, cmd, json!({ "id": "mine" })), None, "{cmd}");
            assert_eq!(refused(&g, cmd, json!({ "id": room })), no, "{cmd}");
        }
        assert_eq!(
            refused(&g, "session_launch", json!({ "project": "mine" })),
            None
        );
        assert_eq!(
            refused(&g, "session_launch", json!({ "project": room })),
            no
        );
        // Named as where a message goes, or as a key.
        assert_eq!(
            refused(&g, "chat_interrupt", json!({ "id": "mine", "to": room })),
            no
        );
        let keyed = json!({ "order": { "ranks": { "mine": 1, room: 2 } } });
        assert_eq!(refused(&g, "set_knightwatch_mode", keyed), no);
        // Words that only mention it, such as a pasted invite, are this Mac's to send.
        let pasted = json!({ "id": "mine", "text": format!("yoke://join/{room}#k=key") });
        assert_eq!(refused(&g, "sketch_draft", pasted), None);
        // Bytes can't say which project they are for.
        let bytes = tauri::ipc::InvokeBody::Raw(room.into());
        let raw = |cmd| super::host_only_refusal(&g, cmd, &bytes).map(|e| e.kind);
        assert_eq!(
            (raw("deploy_inspect"), raw("chat_history")),
            (no.clone(), None)
        );
        let only_host = tempfile::tempdir().unwrap();
        std::fs::write(only_host.path().join("projects.json"), "[]").unwrap();
        let only_host = crate::guest::Guest::new(only_host.path().to_path_buf());
        assert!(super::host_only_refusal(&only_host, "deploy_inspect", &bytes).is_none());
        // What a guest may run answers for either project, and Mac-wide commands still run.
        assert_eq!(refused(&g, "chat_history", json!({ "id": room })), None);
        assert_eq!(refused(&g, "chat_image", json!({ "id": room })), None);
        assert_eq!(refused(&g, "accounts_list", json!({})), None);
        // A Mac that doesn't host runs none of them, whatever they name.
        let fresh = crate::guest::Guest::new(d.path().join("fresh"));
        assert_eq!(
            refused(&fresh, "deploy_inspect", json!({ "id": "mine" })),
            no
        );
        assert_eq!(refused(&fresh, "accounts_list", json!({})), no);
        assert_eq!(refused(&fresh, "guest_join", json!({})), None);
    }

    #[test]
    fn a_message_never_crosses_between_this_macs_projects_and_the_joined_one() {
        use crate::guest::Mode;
        let d = tempfile::tempdir().unwrap();
        let (g, _) = crate::guest::tests::host_that_joined(d.path());
        let room = crate::guest::tests::ROOM;
        assert_eq!(super::send_mode(&g, "mine", "mine"), Ok(Mode::Host));
        assert_eq!(super::send_mode(&g, "mine", "also mine"), Ok(Mode::Host));
        assert_eq!(super::send_mode(&g, room, room), Ok(Mode::Guest));
        for (id, to) in [("mine", room), (room, "mine")] {
            let why = super::send_mode(&g, id, to).unwrap_err();
            assert!(why.starts_with("A message can't go between"), "{why}");
        }
        // A Mac that only joins has one room, whatever a message names.
        let fresh = crate::guest::Guest::new(d.path().join("fresh"));
        assert_eq!(super::send_mode(&fresh, "x", "y"), Ok(Mode::Fresh));
    }

    #[test]
    fn only_the_host_of_a_project_reads_or_changes_its_request_limit() {
        let d = tempfile::tempdir().unwrap();
        let (g, _) = crate::guest::tests::host_that_joined(d.path());
        assert!(super::request_cap_host(&g, "mine").is_ok());
        let why = super::request_cap_host(&g, crate::guest::tests::ROOM).unwrap_err();
        assert_eq!(
            why.message,
            "Only the owner, whose agents these are, can change this limit."
        );
        let fresh = crate::guest::Guest::new(d.path().join("fresh"));
        assert!(super::request_cap_host(&fresh, "mine").is_err());
    }

    #[test]
    fn background_host_work_waits_while_stopped_and_while_this_mac_hosts_nothing() {
        let d = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(&d.path().join("stop")));
        let g = crate::guest::Guest::new(d.path().join("fresh"));
        assert!(
            super::host_work_paused(&stop, &g),
            "a Mac that hosts nothing"
        );
        g.choose_host().unwrap();
        assert!(
            !super::host_work_paused(&stop, &g),
            "hosting starts it without a restart"
        );
        let (joined, _) = crate::guest::tests::host_that_joined(&d.path().join("both"));
        assert!(
            !super::host_work_paused(&stop, &joined),
            "a room it joined doesn't pause its own projects' work"
        );
        stop.stop("key");
        assert!(
            super::host_work_paused(&stop, &g),
            "the global stop pauses it"
        );
    }

    /// The lines of `src` outside its test modules.
    fn app_code(src: &str) -> Vec<&str> {
        let mut out = Vec::new();
        let mut lines = src.lines().peekable();
        while let Some(l) = lines.next() {
            if l == "#[cfg(test)]"
                && lines.peek().is_some_and(|n| {
                    n.trim_start_matches("pub(crate) ").starts_with("mod ") && n.ends_with('{')
                })
            {
                for l in lines.by_ref() {
                    if l == "}" {
                        break;
                    }
                }
                continue;
            }
            out.push(l);
        }
        out
    }

    /// Every place outside guest.rs that asks what this whole Mac is, with its question.
    const SITES: &[&str] = &[
        "lib.rs host_only_refusal reads",
        "lib.rs list_projects == Host",
        "lib.rs capture_anywhere_key == Guest",
        "lib.rs host_work_paused != Host",
        "lib.rs app_mode reads",
        "lib.rs tools_at_launch == Host",
        "lib.rs presence_state reads",
        "lib.rs presence_state reads",
        "lib.rs presence_set reads",
        "lib.rs presence_set reads",
        "lib.rs presence_destinations reads",
        "lib.rs presence_destinations reads",
        "lib.rs presence_configure reads",
        "lib.rs presence_configure reads",
        "lib.rs presence_retry reads",
        "lib.rs presence_retry reads",
        "lib.rs autoscale_undo host_work_paused",
        "lib.rs run/item_share_refresh !host_work_paused",
        "lib.rs run/autoscale_watch host_work_paused",
        "lib.rs run/build_cleanup_watch host_work_paused",
        "lib.rs run/restart_watch == Host",
        "lib.rs run/limit_watch != Host",
        "lib.rs run/knightwatch_loop != Host",
        "lib.rs run/knightwatch_loop host_work_paused",
        "lib.rs run/presence_loop != Host",
        "lib.rs run/presence_loop !host_work_paused",
        "lib.rs run/presence_for_agents host_work_paused",
        "lib.rs run/presence_for_agents !host_work_paused",
        "lib.rs hands_refresh == Host",
        "local_web.rs active !host_work_paused",
        "unblocker.rs active == Host",
        "unblocker.rs new == Host",
    ];

    #[test]
    fn each_place_that_asks_what_this_mac_is_is_listed_with_its_question() {
        // By file and function (in `run`, the loop). A new place, or a question turned around
        // (`==` for `!=`, a `!` added or dropped), changes this list on purpose. A command that
        // takes a project asks about that project instead; the test above holds that.
        fn sites(file: &str, src: &str) -> Vec<String> {
            let (mut f, mut part, mut out) = (String::new(), String::new(), Vec::new());
            for l in app_code(src) {
                let t = l.trim_start();
                if t.starts_with("//") {
                    continue;
                }
                if let Some(i) = l.find("fn ") {
                    let name: String = l[i + 3..]
                        .chars()
                        .take_while(|c| c.is_alphanumeric() || *c == '_')
                        .collect();
                    if !name.is_empty() {
                        (f, part) = (name, String::new());
                    }
                }
                if f == "run" && t.starts_with("let ") && t.ends_with(" = {") {
                    part = format!("/{}", &t[4..t.len() - 4]);
                }
                for (i, _) in l.match_indices(".mode()") {
                    // A receiver on the same line: `.mode()` alone on a line is a file's permissions.
                    if l[..i].trim().is_empty() || l[..i].ends_with("permissions()") {
                        continue;
                    }
                    let after = l[i + 7..].trim_start();
                    let question = ["Host", "Guest", "Fresh"]
                        .iter()
                        .find_map(|m| {
                            ["==", "!="].iter().find_map(|op| {
                                after
                                    .strip_prefix(op)?
                                    .trim_start()
                                    .trim_start_matches("guest::")
                                    .starts_with(&format!("Mode::{m}"))
                                    .then(|| format!("{op} {m}"))
                            })
                        })
                        .unwrap_or_else(|| "reads".into());
                    out.push(format!("{file} {f}{part} {question}"));
                }
                for (i, _) in l.match_indices("host_work_paused(&") {
                    let not = if l[..i].ends_with('!') { "!" } else { "" };
                    out.push(format!("{file} {f}{part} {not}host_work_paused"));
                }
            }
            out
        }
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        let mut todo = vec![dir.clone()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(d).unwrap() {
                let path = e.unwrap().path();
                if path.is_dir() {
                    todo.push(path);
                } else if path.extension().is_some_and(|x| x == "rs") && !path.ends_with("guest.rs")
                {
                    files.push(path);
                }
            }
        }
        files.sort();
        let got: Vec<String> = files
            .iter()
            .flat_map(|p| {
                let name = p.strip_prefix(&dir).unwrap().to_string_lossy().into_owned();
                sites(&name, &std::fs::read_to_string(p).unwrap())
            })
            .collect();
        assert_eq!(got, SITES);
    }

    #[test]
    fn every_command_that_takes_a_project_asks_what_this_mac_is_in_it() {
        // Checks direct role queries in command bodies. Helpers have their own behavioral tests.
        let mut projects = 0;
        for cmd in include_str!("lib.rs").split("#[tauri::command]\n").skip(1) {
            let cmd = &cmd[cmd.find("fn ").unwrap() + 3..cmd.find("\n}\n").unwrap()];
            let (signature, body) = cmd.split_once("{\n").unwrap();
            if signature.split(['(', ',']).map(str::trim_start).any(|p| {
                ["id: ", "project_id: ", "project: ", "room: "]
                    .into_iter()
                    .any(|prefix| {
                        p.strip_prefix(prefix).is_some_and(|ty| {
                            ty.starts_with("String") || ty.starts_with("Option<String>")
                        })
                    })
            }) {
                projects += 1;
                assert!(
                    !["g.mode()", "guest.mode()"].into_iter().any(|query| body.contains(query)),
                    "{} asks what this Mac is, which says nothing of a project it joined: ask g.hosts(&id) or g.mode_in(&id)",
                    signature.split('(').next().unwrap()
                );
            }
        }
        assert!(projects > 50, "only {projects} commands were read");
    }

    #[test]
    fn a_failure_put_in_a_sentence_says_only_why() {
        use crate::bridge::BridgeError;
        let why = |e: BridgeError| super::why_failed(&e.into());
        let left = "some of its processes may still be running.";
        assert_eq!(why(BridgeError::Failed(left.into())), left);
        assert_eq!(why(BridgeError::Invalid("no".into())), "no");
    }

    #[test]
    fn a_guest_or_unchosen_window_is_refused_every_host_only_command_but_never_stop() {
        use crate::guest::Mode;
        for mode in [Mode::Guest, Mode::Fresh] {
            for cmd in HOST_ONLY {
                let e = super::mode_refusal(mode, cmd, || false)
                    .unwrap_or_else(|| panic!("{mode:?} {cmd}"));
                assert_eq!(e.kind, "host_only", "{cmd}");
            }
            for cmd in GUEST_SAFE {
                assert!(
                    super::mode_refusal(mode, cmd, || false).is_none(),
                    "{mode:?} {cmd}"
                );
            }
            assert!(super::mode_refusal(mode, "a_command_nobody_classified", || false).is_some());
            // The global stop works on every Mac, whatever it is.
            for cmd in ["stop_state", "stop_all", "resume_all"] {
                assert!(
                    super::mode_refusal(mode, cmd, || false).is_none(),
                    "{mode:?} {cmd}"
                );
            }
        }
        for cmd in HOST_ONLY.iter().chain(GUEST_SAFE) {
            assert!(
                super::mode_refusal(Mode::Host, cmd, || false).is_none(),
                "{cmd}"
            );
        }
    }

    #[test]
    fn an_admin_may_ask_about_a_joined_projects_links_but_never_set_who_shares_it() {
        use crate::guest::Mode::{Guest, Host};
        for mode in [Guest, Host] {
            for cmd in ["project_links", "project_link_add", "project_link_remove"] {
                assert!(super::mode_refusal(mode, cmd, || true).is_none(), "{cmd}");
            }
            assert!(super::mode_refusal(mode, "project_links_set", || true).is_some());
        }
    }

    #[test]
    fn no_command_that_runs_the_hosts_tools_or_sends_its_data_is_guest_safe() {
        // Terminals, workers, deploys, CI, 1Password, reviews, screenshots, Memory, Here/Away,
        // staffing, sign-ins to agent accounts and the host's rooms.
        let host_tools = [
            "terminal_",
            "worker_",
            "nearby_",
            "deploy_",
            "site_",
            "starter_ci",
            "thread_",
            "env_",
            "op_",
            "knightwatch_",
            "screenshot_",
            "memory_",
            "presence_",
            "autoscale_",
            "build_cleanup_",
            "account_",
            "bead_",
            "session_",
            "phone_",
        ];
        // A screenshot is of this Mac's own screen; a guest's travels inside their message.
        let own_screen = [
            "screenshot_access",
            "screenshot_open_settings",
            "screenshot_request_access",
            "screenshot_take",
        ];
        for cmd in GUEST_SAFE.iter().filter(|c| !own_screen.contains(c)) {
            if let Some(family) = host_tools.iter().find(|f| cmd.starts_with(*f)) {
                panic!("{cmd} is guest safe, but {family} commands use the host's own tools");
            }
        }
        // Rooms the host made: a guest reads its room's snapshot or asks the host's app instead.
        for cmd in GUEST_SAFE.iter().filter(|c| c.starts_with("room_")) {
            assert!(
                [
                    "room_accountable",
                    "room_memory",
                    "room_pictures",
                    "room_task_changes"
                ]
                .contains(cmd),
                "{cmd}"
            );
        }
    }

    #[test]
    fn every_command_that_signs_this_mac_out_drops_the_rooms_kept_connections() {
        let mut found = Vec::new();
        for cmd in include_str!("lib.rs").split("#[tauri::command]\n").skip(1) {
            let body = cmd.split("\n}\n").next().unwrap();
            for leave in ["sign_out", "remove_mac", "delete_account"] {
                if body.contains(&format!("auth::{leave}")) {
                    assert!(body.contains("r.signing_out("), "{leave} skips it");
                    found.push(leave);
                }
            }
        }
        assert_eq!(found, ["sign_out", "remove_mac", "delete_account"]);
    }

    #[test]
    fn every_command_that_acts_on_the_hosts_agents_is_host_only() {
        let src = include_str!("lib.rs");
        let handler = &src[src.find("generate_handler![").expect("handler list")..];
        let handler = &handler[..handler.find(']').unwrap()];
        for cmd in handler
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .filter(|c| c.starts_with("agent_"))
        {
            // Display names are Yoke's own, read by guest and host alike.
            if cmd != "agent_aliases" {
                assert!(
                    HOST_ONLY.contains(&cmd),
                    "{cmd} acts on the host's agents but isn't in HOST_ONLY"
                );
            }
        }
    }
}

#[tauri::command]
async fn hands_list(b: State<'_, Bridge>) -> R<hands::Snapshot> {
    blocking(&b, |b| Ok(hands::read(b)?)).await
}
#[tauri::command]
async fn hands_refresh(
    b: State<'_, Bridge>,
    t: State<'_, Arc<Threads>>,
    g: GuestState<'_>,
) -> R<hands::Snapshot> {
    let (threads, guest) = (Arc::clone(t.inner()), Arc::clone(g.inner()));
    blocking(&b, move |b| {
        Ok(hands::sync_tasks(b, &threads, &|| {
            guest.mode() == guest::Mode::Host
        })?)
    })
    .await
}
#[tauri::command]
async fn hands_set_done(b: State<'_, Bridge>, id: String, done: bool) -> R<hands::Snapshot> {
    blocking(&b, move |b| Ok(hands::set_done(b, &id, done)?)).await
}
