//! The print dialog of the system.

use std::io;

use serde::Deserialize;
#[cfg(desktop)]
use tauri::Manager as _;
use tauri::Window;
use ts_rs::TS;

use super::Response;

/// The paper sizes that the print window offers.
#[derive(Clone, Copy, Debug, Deserialize, TS)]
pub enum Paper {
    /// 210 × 297 mm.
    A4,
    /// 148 × 210 mm.
    A5,
    /// 8.5 × 11 inches.
    Letter,
}

/// Opens the print dialog for the page that the window shows. The answer does not wait for the
/// player, because the dialogs of the three systems report their end in different ways.
#[cfg(desktop)]
pub(super) fn print(window: &Window, paper: Paper) -> io::Result<Response> {
    let view = window
        .get_webview_window(window.label())
        .ok_or_else(|| io::Error::other("The window is closed."))?;
    // The other systems read the paper size from the stylesheet of the page.
    #[cfg(all(desktop, not(target_os = "linux")))]
    let opened = {
        let _: Paper = paper;
        view.print()
    };
    #[cfg(target_os = "linux")]
    let opened = view.with_webview(move |view| {
        use gtk::prelude::{Cast as _, WidgetExt as _};
        use webkit2gtk::PrintOperationExt as _;

        let setup = gtk::PageSetup::new();
        setup.set_paper_size(&gtk::PaperSize::new(Some(match paper {
            Paper::A4 => gtk::PAPER_NAME_A4.as_str(),
            Paper::A5 => gtk::PAPER_NAME_A5.as_str(),
            Paper::Letter => gtk::PAPER_NAME_LETTER.as_str(),
        })));
        // The pages have margins of their own.
        setup.set_top_margin(0.0, gtk::Unit::Mm);
        setup.set_bottom_margin(0.0, gtk::Unit::Mm);
        setup.set_left_margin(0.0, gtk::Unit::Mm);
        setup.set_right_margin(0.0, gtk::Unit::Mm);
        let view = view.inner();
        let operation = webkit2gtk::PrintOperation::new(&view);
        operation.set_page_setup(&setup);
        let window = view
            .toplevel()
            .and_then(|window| window.downcast::<gtk::Window>().ok());
        operation.run_dialog(window.as_ref());
    });
    opened.map_err(io::Error::other)?;
    Ok(Response::PrintPages)
}

/// A phone does not print yet.
#[cfg(mobile)]
pub(super) fn print(_window: &Window, _paper: Paper) -> io::Result<Response> {
    Err(io::ErrorKind::Unsupported.into())
}
