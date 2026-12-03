// Prevents a console window flashing up on Windows each time a hook runs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod helper;

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    std::process::exit(helper::helper(&mode));
}
