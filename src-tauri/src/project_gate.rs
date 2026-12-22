//! What a window may ask of a project that is closed to the person using this Mac: signed out, or
//! signed in as someone who isn't a member. Every command says here how it can reach a project's
//! contents, and one that isn't listed is refused while any project is closed.

use serde_json::Value;
use tauri::ipc::InvokeBody;

/// Takes its project as an argument, so it is refused by that argument.
pub const NAMES: &[&str] = &[
    "accountable_history",
    "accountable_list",
    "accountable_set",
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
    "agent_models",
    "agent_move_back",
    "agent_paste_image",
    "agent_peek",
    "agent_press",
    "agent_prompts",
    "agent_retire",
    "agent_sessions",
    "agent_thread_post",
    "agent_type",
    "allow_memory_agents",
    "arci_list_set",
    "arci_lists",
    "audit_log",
    "bd_init",
    "bd_mirror_now",
    "bd_mirror_seen",
    "bead_activity",
    "bead_blocked_comments",
    "bead_comments",
    "bead_field_changes",
    "bead_set_priority",
    "bead_show",
    "bead_write",
    "beads_list",
    "canvas_load",
    "canvas_picture",
    "canvas_save",
    "canvas_send",
    "canvas_stamp",
    "change_memory_provider",
    "change_task_tracker",
    "channel_add",
    "channel_agents",
    "channel_people",
    "channel_remove",
    "channels_list",
    "chat_agent_action",
    "chat_ask_again",
    "chat_attach",
    "chat_cancel",
    "chat_history",
    "chat_image",
    "chat_interrupt",
    "chat_outbox",
    "chat_poll",
    "chat_react",
    "chat_record",
    "chat_send",
    "claude_pointer_offer",
    "deploy_inspect",
    "deploy_merged_count",
    "deploy_note_read",
    "deploy_note_save",
    "dm_conversation",
    "dm_conversations",
    "dm_forget",
    "dm_read",
    "dm_resend",
    "dm_send",
    "dm_unforget",
    "env_backup",
    "env_delete_replaced",
    "env_list",
    "env_restore",
    "env_undo_backup",
    "env_undo_restore",
    "give_own_team",
    "guest_canvas_ask",
    "guest_canvas_cursor",
    "guest_canvas_send",
    "guest_canvas_take",
    "guest_dismiss",
    "guest_hire",
    "guest_invite",
    "guest_link",
    "guest_link_revoke",
    "guest_links",
    "guest_members",
    "has_beads",
    "item_share_create",
    "item_share_get",
    "item_share_members_apart",
    "item_share_revoke",
    "item_share_visibility",
    "jobs_accept",
    "jobs_list",
    "jobs_set",
    "jobs_status",
    "kitchen_status",
    "knightwatch_pulls",
    "knightwatch_review",
    "last_project_action",
    "library_add",
    "library_add_attachment",
    "library_content",
    "library_download",
    "library_edit",
    "library_list",
    "library_make_memories",
    "library_memory_available",
    "library_open",
    "library_preview",
    "library_remove",
    "library_restore",
    "linear_destinations",
    "memories_list",
    "memory_feedback",
    "memory_forget",
    "memory_read",
    "memory_restore",
    "memory_save",
    "node_agent_start",
    "node_agent_stop",
    "node_agents",
    "open_local_web",
    "page_preview_open",
    "page_preview_share",
    "point_claude_md",
    "product_link_make",
    "product_link_remove",
    "product_links",
    "product_thumbnail",
    "project_accountable",
    "project_accountable_set",
    "project_registry",
    "pull_request",
    "pull_request_stage",
    "reading_answer",
    "reading_retry",
    "reading_undo",
    "readings_list",
    "remove_project",
    "rename_project",
    "request_cap",
    "request_cap_set",
    "request_cap_undo",
    "retry_kitchen_restart",
    "room_accountable",
    "room_act",
    "room_canvas_cursor",
    "room_canvas_refuse",
    "room_canvas_send",
    "room_canvas_send_for",
    "room_canvas_take",
    "room_create",
    "room_domain_add",
    "room_domain_remove",
    "room_domains",
    "room_invite",
    "room_invite_email",
    "room_invites",
    "room_join_request",
    "room_link",
    "room_link_revoke",
    "room_links_revoke_all",
    "room_memory",
    "room_move",
    "room_old_link_revoke",
    "room_old_links",
    "room_task_changes",
    "room_view",
    "server_move",
    "server_move_state",
    "session_connect",
    "session_disconnect",
    "session_launch",
    "session_members",
    "set_chief",
    "set_environment",
    "set_front_desk",
    "set_improving",
    "set_knightwatch_mode",
    "set_sparkle",
    "site_access_set",
    "site_deploy",
    "site_deploy_state",
    "site_preview_open",
    "site_roll_back",
    "site_take_down",
    "sketch_draft",
    "starter_ci_close",
    "starter_ci_open",
    "starter_ci_state",
    "stream_create",
    "stream_set_visibility",
    "stream_state",
    "sync_project_tasks",
    "team_offer",
    "team_shared_choice",
];

/// Answers about many projects, and leaves the closed ones out itself.
pub const FILTERS: &[&str] = &[
    "agent_aliases",
    "agent_last_move",
    "agent_move_paused",
    "agent_move_plan",
    "app_mode",
    "autoscale_set",
    "autoscale_state",
    "autoscale_undo",
    "ensure_project_swarms",
    "fleet_read",
    "front_desks",
    "get_settings",
    "guest_view",
    "hands_list",
    "hands_refresh",
    "hands_set_done",
    "instruction_update_accept",
    "instruction_update_skip",
    "instruction_update_undo",
    "instruction_updates",
    "item_shares_made_before",
    "kitchens_overview",
    "knightwatch_settings",
    "list_kitchens",
    "list_projects",
    "memory_noise",
    "orphan_previews",
    "products",
    "report_preview",
    "room_owned",
    "set_agent_alias",
    // Leave a closed project's copies and its shells out themselves.
    "presence_configure",
    "presence_retry",
    "presence_set",
    "presence_state",
    "terminal_still_open",
];

/// Reaches one project by something other than its id (a path, a room, a folder), and asks itself
/// whether that project is closed.
pub const FINDS: &[&str] = &[
    "add_project",
    "dismiss_project_action",
    "notify",
    "orphan_take_down",
    "pdf_pages",
    "reveal_file",
    "room_delete",
    "setup_open",
    "take_shared_item_link",
    // By an action's id, and by a shell's folder.
    "terminal_open",
    "undo_project_action",
];

/// Never refused: stopping work, ending a live stream, signing in, and keeping unsent text.
pub const ALWAYS: &[&str] = &[
    "auth_available",
    "auth_cancel_sign_in",
    "auth_person",
    "auth_sign_in",
    "auth_sign_out",
    "closed_projects",
    "drafts_keep",
    "drafts_return",
    "drafts_take",
    "resume_all",
    "stop_all",
    "stop_retry_reopen",
    "stop_state",
    "stop_suspended_kitchens",
    "stream_stop",
];

/// Holds nothing of a project: this Mac's own settings, accounts, voice and windows.
pub const NOTHING: &[&str] = &[
    "account_accept",
    "account_add",
    "account_keep_duplicate",
    "account_meter_on",
    "account_pending_done",
    "account_remove",
    "account_rename",
    "account_sign_in_again",
    "account_signin_cancel",
    "account_signin_code",
    "account_signin_name",
    "account_signin_poll",
    "account_signin_start",
    "account_stop_token",
    "account_trust",
    "accounts_list",
    "ai_status",
    "app_version",
    "auth_delete_account",
    "auth_photo",
    "auth_projects",
    "auth_remove_mac",
    "auth_remove_photo",
    "auth_save_export",
    "auth_set_name",
    "auth_set_photo",
    "autoscale_kept",
    "blog_connect",
    "blog_disconnect",
    "blog_draft",
    "blog_list",
    "blog_undo",
    "bot_poll",
    "bot_send",
    "canvas_export",
    "capacity_estimate",
    "choose_host",
    "drawing_save",
    "forget_builder_index",
    "guest_join",
    "guest_leave",
    "host_name",
    "install_knightwatch",
    "instruction_scan_status",
    "jobs_start_over",
    "knightwatch_setup",
    "list_plow_chats",
    "log_ui",
    "machine_pair",
    "machine_state",
    "machine_unpair",
    "machine_update",
    "memory_others",
    "memory_trash_others",
    "nearby_macs",
    "node_macs",
    "node_pair",
    "node_unpair",
    "op_choose",
    "op_status",
    "op_vaults",
    "open_in_app",
    "open_spoken_content",
    "open_url",
    "person_photo",
    "phone_devices",
    "phone_pair",
    "phone_unpair",
    "presence_destinations",
    "relay_up",
    "remove_bot_alias",
    "rename_bot_alias",
    "screenshot_access",
    "screenshot_open_settings",
    "screenshot_request_access",
    "screenshot_take",
    "selection_capture",
    "set_agent_sessions",
    "set_ai_enabled",
    "set_allocation",
    "set_auto_update",
    "set_autonomy_instructions",
    "set_backlog_sweep",
    "set_badge",
    "set_bot_alias",
    "set_builder_index",
    "set_builder_index_account",
    "set_default_instructions",
    "set_guidelines",
    "set_move_paused",
    "set_plow_home",
    "set_replacements",
    "set_risk_levels",
    "set_sparkle_key",
    "set_switch_at",
    "set_tool_path",
    "setup_install",
    "setup_status",
    "share_image",
    "short_clip_record",
    "start_plow_chat",
    "take_join_link",
    "terminal_close",
    "terminal_resize",
    "terminal_write",
    "tts_charge",
    "tts_natural",
    "tts_natural_preference",
    "tts_preview",
    "tts_speak",
    "tts_stop",
    "tts_voices",
    "update_check",
    "update_restart",
    "update_schedule",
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
    "voices_get",
    "voices_set",
    "whats_new",
    "whats_new_seen",
    "worker_authorize",
    "worker_contact",
    "worker_contact_undo",
    "worker_default_folder",
    "worker_folders",
    "worker_setup",
    "worker_trust",
    // The relay's room id, not a project's: the relay checks who may read it.
    "auth_project_read",
    // Sends the words and diagnostics the person saw and pressed Send on.
    "report_send",
];

/// Commands in `NOTHING` or `ALWAYS` whose argument is called like a project's (an id, a folder, a
/// path, a room, a thread) but isn't one, and why.
#[cfg(test)]
pub const NOT_A_PROJECT: &[(&str, &str)] = &[
    ("account_accept", "an agent login's id"),
    ("account_keep_duplicate", "an agent login's id"),
    ("account_meter_on", "an agent login's id"),
    ("account_remove", "an agent login's id"),
    ("account_rename", "an agent login's id"),
    ("account_sign_in_again", "an agent login's id"),
    ("account_stop_token", "an agent login's id"),
    ("account_trust", "an agent login's id"),
    (
        "auth_project_read",
        "the relay's room id; the relay checks who may read it",
    ),
    ("blog_disconnect", "a blog's id"),
    ("blog_draft", "a blog's id"),
    ("blog_undo", "a blog's id"),
    ("set_plow_home", "where Plow is installed"),
    ("set_tool_path", "where a tool is installed"),
    (
        "stream_stop",
        "a live stream's id; ending one is always allowed",
    ),
    (
        "terminal_close",
        "a shell's id; closing one is always allowed",
    ),
    (
        "terminal_resize",
        "a shell's id; a closed project's shell refuses it in terminal.rs",
    ),
    (
        "terminal_write",
        "a shell's id; a closed project's shell refuses it in terminal.rs",
    ),
    (
        "tts_speak",
        "a spoken reply's id; it says only the words the window gives it",
    ),
    (
        "voice_log",
        "a thread named in the voice timeline, which it only writes",
    ),
    ("worker_folders", "a folder on a worker Mac being set up"),
];

/// Whether a window's `cmd` is refused, given the closed projects' ids.
pub fn refused(cmd: &str, args: &InvokeBody, closed: &[String]) -> bool {
    if closed.is_empty() || ALWAYS.contains(&cmd) {
        return false;
    }
    if ![NAMES, FILTERS, FINDS, NOTHING]
        .iter()
        .any(|l| l.contains(&cmd))
    {
        return true;
    }
    match args {
        InvokeBody::Json(v) => names_one(v, closed),
        // Its project can't be read from the request.
        InvokeBody::Raw(_) => NAMES.contains(&cmd),
    }
}

/// Whether a closed project's id is anywhere in `args`. Letter case is ignored: a Mac's disk opens
/// `Yoke.jsonl` for `yoke.jsonl`.
fn names_one(args: &Value, closed: &[String]) -> bool {
    let is = |s: &str| {
        // A named product's preview is `<project>.<key>`.
        let s = s.trim();
        let project = crate::site_deploy::project_of(s);
        closed
            .iter()
            .any(|id| id.eq_ignore_ascii_case(s) || id.eq_ignore_ascii_case(project))
    };
    match args {
        Value::String(s) => is(s),
        Value::Array(vs) => vs.iter().any(|v| names_one(v, closed)),
        Value::Object(vs) => vs.iter().any(|(k, v)| is(k) || names_one(v, closed)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asks(cmd: &str, args: Value) -> bool {
        refused(cmd, &InvokeBody::Json(args), &["p-moved".to_string()])
    }

    #[test]
    fn every_command_that_names_a_closed_project_is_refused_and_an_open_one_never_is() {
        for cmd in NAMES {
            for key in ["id", "project"] {
                assert!(asks(cmd, json!({ key: "p-moved" })), "{cmd}");
                assert!(!asks(cmd, json!({ key: "p-here" })), "{cmd}");
            }
            assert!(
                refused(cmd, &InvokeBody::Raw(vec![]), &["p-moved".into()]),
                "{cmd}"
            );
        }
    }

    #[test]
    fn a_named_product_of_a_closed_project_is_refused_and_one_of_an_open_project_is_not() {
        for cmd in [
            "product_thumbnail",
            "product_links",
            "product_link_make",
            "site_access_set",
            "site_take_down",
        ] {
            assert!(
                asks(cmd, json!({"id": "p-moved.0123456789abcdef"})),
                "{cmd}"
            );
            assert!(
                !asks(cmd, json!({"id": "p-here.0123456789abcdef"})),
                "{cmd}"
            );
        }
    }

    #[test]
    fn a_closed_project_is_found_wherever_and_however_it_is_written() {
        for args in [
            json!({"id": "P-MOVED"}),
            json!({"id": " p-moved "}),
            json!({"rows": [{"x": ["p-moved"]}]}),
            json!({"modes": {"p-moved": "auto"}}),
        ] {
            assert!(asks("chat_history", args.clone()), "{args}");
        }
        assert!(!asks(
            "chat_send",
            json!({"id": "p-here", "text": "about p-moved"})
        ));
    }

    #[test]
    fn a_command_nobody_listed_is_refused_while_a_project_is_closed() {
        assert!(asks("added_later", json!({})));
        assert!(!refused("added_later", &InvokeBody::Json(json!({})), &[]));
    }

    #[test]
    fn stopping_and_signing_in_are_never_refused() {
        for cmd in ["stop_all", "resume_all", "stream_stop", "auth_sign_in"] {
            assert!(!asks(cmd, json!({"id": "p-moved"})), "{cmd}");
        }
    }

    #[test]
    fn with_no_closed_project_nothing_is_refused() {
        for cmd in [NAMES, FILTERS, FINDS, ALWAYS, NOTHING].concat() {
            for body in [
                InvokeBody::Json(json!({"id": "p-moved"})),
                InvokeBody::Raw(vec![]),
            ] {
                assert!(!refused(cmd, &body, &[]), "{cmd}");
            }
        }
    }
}
