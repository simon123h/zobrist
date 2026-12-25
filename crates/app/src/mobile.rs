//! The start of the app on a phone.
//!
//! The system runs the app once and gives it a folder of its own, so it needs no profile lock.

use tauri::{Manager as _, WebviewWindowBuilder};

use crate::answer_requests;
use crate::ipc::{AccountConnection, AssistantState, CloudState, SharedGames, ZobristAccount};

#[tauri::mobile_entry_point]
#[expect(
    clippy::expect_used,
    reason = "Without its window the app has no other way to report a failure than the system log"
)]
fn start() {
    let account = ZobristAccount::disabled();
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(crate::ipc::picked_files::plugin());
    let app = builder
        .manage(AccountConnection::default())
        .manage(account.clone())
        .manage(AssistantState::default())
        .manage(CloudState::new(None, account))
        .setup(|app| {
            let directory = app.path().app_local_data_dir()?;
            app.manage(SharedGames::with_history(Ok(directory)));
            // The configuration leaves the window to this place, because the view asks for the
            // boards as soon as it runs.
            for window in &app.config().app.windows {
                WebviewWindowBuilder::from_config(app.handle(), window)?.build()?;
            }
            Ok(())
        })
        .invoke_handler(answer_requests())
        .build(tauri::generate_context!())
        .expect("zobrist could not start");
    #[cfg(target_os = "android")]
    app.run(|app, event| {
        if let tauri::RunEvent::Opened { urls } = event {
            crate::ipc::picked_files::receive(app, urls);
        }
    });
    #[cfg(not(target_os = "android"))]
    app.run(|_, _| {});
}
