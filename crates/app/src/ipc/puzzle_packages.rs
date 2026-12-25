//! The packages of ready-made puzzles, which only the web app can download so far.

use std::io;

use zobrist_board::PuzzlePackageRequest;

use super::Response;

/// Tells the page Tactics that there are no packages here, so that it does not offer any.
pub fn answer(request: &PuzzlePackageRequest) -> io::Result<Response> {
    match request {
        PuzzlePackageRequest::ListPuzzlePackages => {
            Ok(Response::ListPuzzlePackages { packages: None })
        }
        PuzzlePackageRequest::DownloadPuzzlePackage { .. }
        | PuzzlePackageRequest::PollPuzzleDownload
        | PuzzlePackageRequest::CancelPuzzleDownload
        | PuzzlePackageRequest::RemovePuzzlePackage { .. }
        | PuzzlePackageRequest::OpenPuzzlePackage { .. }
        | PuzzlePackageRequest::ListPackagePuzzles { .. }
        | PuzzlePackageRequest::AnswerPackagePuzzle(_)
        | PuzzlePackageRequest::OpenPackagePuzzle { .. } => Err(io::Error::other(
            "Zobrist on this device cannot open puzzle packages yet.",
        )),
    }
}
