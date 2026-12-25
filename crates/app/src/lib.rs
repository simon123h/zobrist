//! The zobrist app: a Tauri shell with a React view, for the desktop and for a phone.
//!
//! The view owns no logic. [`ipc`] holds everything that crosses between the view and Rust.

mod command;
pub mod ipc;
#[cfg(mobile)]
mod mobile;

/// Answers the view through its one command.
pub fn answer_requests() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![command::answer]
}
