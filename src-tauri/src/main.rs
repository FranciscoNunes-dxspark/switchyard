// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started by Claude Code as a hook or as the conductor's MCP server (see
    // `bridge`): do that job and leave, without ever opening a window.
    if let Some(mode) = std::env::args().nth(1).filter(|a| a == "hook" || a == "mcp") {
        std::process::exit(switchyard_lib::helper(&mode));
    }
    switchyard_lib::run()
}
