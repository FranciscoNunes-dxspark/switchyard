use tauri::{Emitter, Manager};

mod bridge;
mod digest;
mod docs;
mod extras;
mod git;
mod migrate;
mod pty;
mod tasks;
mod usage;
mod yard;

pub use bridge::helper;

pub fn run() {
    // Before any web view exists: bring over the data kept under the old identifier.
    migrate::from_old_identifier();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(pty::PtyState::default())
        // Artifact previews in the documents panel (docs::preview).
        .register_uri_scheme_protocol("swpreview", |_ctx, request| docs::preview(&request))
        .setup(|app| {
            // Claude Code's hooks and the conductor's tools reach the web view through this.
            let handle = app.handle().clone();
            app.manage(bridge::Bridge::start(move |request| {
                let _ = handle.emit("bridge-request", request);
            }));
            if let Some(window) = app.get_webview_window("main") {
                // Windows: the app draws its own title bar and window buttons (index.html
                // #win-controls); the window keeps its resize edges, snapping and shadow.
                // macOS keeps its native buttons over the app's top bar (titleBarStyle
                // "Overlay"); Linux keeps the system frame, as an undecorated window there
                // can't be resized from its edges.
                #[cfg(windows)]
                let _ = window.set_decorations(false);
                // The window starts hidden (tauri.conf.json) so the system frame never
                // flashes before it's removed.
                let _ = window.show();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_ack,
            pty::pty_kill,
            pty::pty_status,
            pty::claude_version,
            extras::list_conversations,
            extras::list_all_conversations,
            git::worktree_info,
            git::git_changes,
            git::git_diff,
            git::git_commit,
            git::git_push,
            extras::conversation_exists,
            extras::git_branch,
            extras::save_clipboard_image,
            extras::read_clipboard_text,
            extras::write_clipboard_text,
            usage::conversation_usage,
            docs::conversation_activity,
            docs::read_document,
            bridge::bridge_reply,
            digest::conversation_digest,
            digest::conversation_fork,
            digest::claude_summary,
            tasks::run_script,
            tasks::copy_files,
            tasks::gh_issues,
            yard::git_snapshot,
            yard::git_checkpoints,
            yard::git_drop_checkpoints,
            yard::git_changes_since,
            yard::git_diff_since,
            yard::git_rollback,
            yard::git_revert_hunk,
            yard::git_discard_file,
            yard::git_forecast,
            yard::git_land_info,
            yard::git_rebase,
            yard::git_ff,
            yard::git_worktree_add,
            yard::git_worktree_remove,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
