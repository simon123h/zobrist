//! The one command that the view calls.

use std::io;
use std::path::PathBuf;

use tauri::async_runtime::{block_on, spawn_blocking};
use tauri::{Manager as _, State, Window};

use crate::ipc::{
    AssistantState, CloudState, DesktopRequest, Knowledge, Response, SessionRequest, SharedGames,
    puzzle_packages,
};

#[tauri::command]
pub(crate) async fn answer(
    request: DesktopRequest,
    games: State<'_, SharedGames>,
    window: Window,
) -> Result<Response, String> {
    let write = games
        .start_write(&request)
        .map_err(|error| error.to_string())?;
    let task = match request {
        DesktopRequest::Editor(request) => {
            return games
                .answer(request)
                .await
                .map_err(|error| error.to_string());
        }
        DesktopRequest::Session(request) => {
            let quitting = matches!(request, SessionRequest::QuitWithBoards { .. });
            let on_error = |error: io::Error| {
                if quitting {
                    games.resume_writes();
                }
                error.to_string()
            };
            let directory = data_directory(&window).map_err(on_error)?;
            let response = games
                .answer_session(request, directory)
                .await
                .map_err(on_error)?;
            if quitting {
                window
                    .destroy()
                    .map_err(io::Error::other)
                    .map_err(on_error)?;
            }
            return Ok(response);
        }
        DesktopRequest::Analysis(request) => {
            let directory = data_directory(&window).map_err(|error| error.to_string())?;
            return request
                .answer(&games, directory)
                .await
                .map_err(|error| error.to_string());
        }
        DesktopRequest::Collection(request) => {
            spawn_blocking(move || request.answer(&window, write.as_ref()))
        }
        DesktopRequest::Broadcast(request) => spawn_blocking(move || {
            Ok(request.answer(
                &window.state::<SharedGames>(),
                &data_directory(&window)?,
                write.as_ref(),
            ))
        }),
        DesktopRequest::Databases(request) => {
            spawn_blocking(move || request.answer(&window, write.as_ref()))
        }
        DesktopRequest::Account(request) => {
            spawn_blocking(move || request.answer(&window, write.as_ref()))
        }
        DesktopRequest::Appearance(request) => {
            spawn_blocking(move || request.answer(&data_directory(&window)?))
        }
        DesktopRequest::Welcome(request) => {
            spawn_blocking(move || request.answer(&data_directory(&window)?))
        }
        DesktopRequest::PuzzlePackages(request) => {
            return puzzle_packages::answer(&request).map_err(|error| error.to_string());
        }
        DesktopRequest::Cloud(request) => spawn_blocking(move || {
            Ok(window
                .state::<CloudState>()
                .answer(request, &window.state::<SharedGames>()))
        }),
        DesktopRequest::Assistant(request) => spawn_blocking(move || {
            let directory = data_directory(&window)?;
            window.state::<AssistantState>().answer(
                request,
                &directory,
                &window.config().identifier,
                |board| {
                    let app = window.clone();
                    Knowledge::of(window.clone(), directory.clone(), board, move |request| {
                        block_on(answer(request, app.state(), app.clone()))
                    })
                },
            )
        }),
        DesktopRequest::CloudCopies(request) => spawn_blocking(move || {
            request.answer(
                &window.state::<CloudState>(),
                &window.state::<SharedGames>(),
                &data_directory(&window)?,
                write.as_ref(),
            )
        }),
    };
    task.await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

fn data_directory(window: &Window) -> io::Result<PathBuf> {
    window.path().app_local_data_dir().map_err(io::Error::other)
}
