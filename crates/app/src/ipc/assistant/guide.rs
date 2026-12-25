//! The guide to the app, which the build of the view makes from its own texts.

use serde::Deserialize;

/// The parts of the app with what their screens say.
#[derive(Default, Deserialize)]
#[serde(transparent)]
pub(super) struct Guide(Vec<GuidePart>);

#[derive(Deserialize)]
struct GuidePart {
    name: String,
    screens: Vec<GuideScreen>,
}

#[derive(Deserialize)]
struct GuideScreen {
    name: String,
    /// The screens that show this one.
    within: Vec<String>,
    texts: Vec<String>,
}

impl Guide {
    pub(super) fn parts(&self) -> Vec<String> {
        self.0.iter().map(|part| part.name.clone()).collect()
    }

    /// One line for each part, so that the model knows where to look.
    pub(super) fn contents(&self) -> String {
        let lines = self.0.iter().map(|GuidePart { name, screens }| {
            let screens: Vec<_> = screens.iter().map(|screen| screen.name.as_str()).collect();
            format!("{name}: {}\n", screens.join(", "))
        });
        lines.collect()
    }

    pub(super) fn part(&self, name: &str) -> Option<String> {
        let part = self.0.iter().find(|part| part.name == name)?;
        let screens = part.screens.iter().map(|screen| {
            let within = if screen.within.is_empty() {
                String::new()
            } else {
                format!(" (within {})", screen.within.join(", "))
            };
            format!(
                "## {}{within}\n{}\n\n",
                screen.name,
                screen.texts.join("\n")
            )
        });
        Some(screens.collect())
    }
}
