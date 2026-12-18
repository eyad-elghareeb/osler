// screens/mod.rs — the ten screens the sidebar lists, and the honest stub for
// the ones that are not built yet.
//
// The order, the labels and the titles are the Tauri window's: they come from
// the same dictionary (see `i18n.rs`). A screen that exists but does nothing
// says so, in both languages, rather than showing an empty page that looks
// broken.

pub mod admin;
pub mod cloud;
pub mod configure;
pub mod content;
pub mod dashboard;
mod guarded_d1;
pub mod instance_gen;
pub mod migrations;
pub mod instances;
pub mod prereq;
pub mod run_publish;
pub mod updater;
pub mod upgrade;
pub mod wizard;

use crate::i18n::{self, Lang};
use crate::theme::Theme;

/// The eleven routes, in sidebar order. Matches `NAV_ITEMS` in the Tauri app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Admin,
    /// The project's front page. Not in the sidebar: `NAV_ITEMS` in the Tauri
    /// app does not list it either, and Instances → Open is how it is reached.
    Dashboard,
    /// The first-time setup wizard. Also outside the sidebar: the reference
    /// reaches it from the Dashboard's config banner.
    Wizard,
    Instances,
    Instance,
    InstanceUpdater,
    Upgrade,
    Configure,
    CloudServices,
    RunPublish,
    Content,
    Migrations,
    Prereq,
}

impl Route {
    pub const NAV: [Route; 11] = [
        Route::Admin,
        Route::Instances,
        Route::Instance,
        Route::InstanceUpdater,
        Route::Upgrade,
        Route::Configure,
        Route::CloudServices,
        Route::RunPublish,
        Route::Content,
        Route::Migrations,
        Route::Prereq,
    ];

    pub fn label_key(self) -> &'static str {
        match self {
            Route::Admin => "nav.admin",
            Route::Dashboard => "nav.dashboard",
            Route::Wizard => "wizard.title",
            Route::Instances => "nav.instances",
            Route::Instance => "nav.instanceGenerator",
            Route::InstanceUpdater => "nav.instanceUpdater",
            Route::Upgrade => "nav.upgrade",
            Route::Configure => "nav.configure",
            Route::CloudServices => "nav.cloudServices",
            Route::RunPublish => "nav.runPublish",
            Route::Content => "nav.content",
            Route::Migrations => "nav.migrations",
            Route::Prereq => "nav.prereqs",
        }
    }

    /// The icon the sidebar draws beside the label: the file names under
    /// `icons/`, which are the paths `NAV_ITEMS` in `main.js` declares.
    pub fn icon_name(self) -> &'static str {
        match self {
            Route::Admin => "admin",
            // Not drawn: the dashboard is not in the sidebar.
            Route::Dashboard => "content",
            Route::Wizard => "content",
            Route::Instances => "instances",
            Route::Instance => "instance",
            Route::InstanceUpdater => "instance-updater",
            Route::Upgrade => "upgrade",
            Route::Configure => "configure",
            Route::CloudServices => "cloud-services",
            Route::RunPublish => "run-publish",
            Route::Content => "content",
            Route::Migrations => "migrations",
            Route::Prereq => "prereq",
        }
    }

    pub fn title_key(self) -> &'static str {
        match self {
            Route::Admin => "admin.title",
            Route::Dashboard => "dashboard.title",
            Route::Wizard => "wizard.title",
            Route::Instances => "instances.title",
            Route::Instance => "instance.title",
            Route::InstanceUpdater => "updater.title",
            Route::Upgrade => "upgrade.title",
            Route::Configure => "configure.title",
            Route::CloudServices => "services.title",
            Route::RunPublish => "runPublish.title",
            Route::Content => "content.title",
            Route::Migrations => "migrations.title",
            Route::Prereq => "prereq.title",
        }
    }

    pub fn subtitle_key(self) -> &'static str {
        match self {
            Route::Admin => "admin.subtitle",
            Route::Dashboard => "dashboard.subtitle",
            Route::Wizard => "wizard.subtitle",
            Route::Instances => "instances.subtitle",
            Route::Instance => "instance.subtitle",
            Route::InstanceUpdater => "updater.subtitle",
            Route::Upgrade => "upgrade.subtitle",
            Route::Configure => "configure.subtitle",
            Route::CloudServices => "services.subtitle",
            Route::RunPublish => "runPublish.subtitle",
            Route::Content => "content.subtitle",
            Route::Migrations => "migrations.subtitle",
            Route::Prereq => "prereq.subtitle",
        }
    }
}

/// The layout of a row of widgets: the first one at the start of the line,
/// which is the right in Arabic.
///
/// egui lays a `horizontal` out left to right whatever the text inside it does,
/// so a row that should read right to left has to say so. This is the one place
/// that knows which way "start" is.
pub fn row(lang: Lang) -> egui::Layout {
    if lang.rtl() {
        egui::Layout::right_to_left(egui::Align::Center)
    } else {
        egui::Layout::left_to_right(egui::Align::Center)
    }
}

/// One row of widgets, `height` tall, laid out in the direction of the
/// language, and only as tall as it says: a right-to-left layout that is left to
/// size itself takes the whole remaining height and centers its widgets in it,
/// which inside a page pushes everything after the row out of the window.
pub fn row_ui<R>(
    ui: &mut egui::Ui,
    lang: Lang,
    height: f32,
    add: impl FnOnce(&mut egui::Ui) -> R,
) -> R {
    let width = ui.available_width();
    ui.allocate_ui_with_layout(egui::Vec2::new(width, height), row(lang), add)
        .inner
}

/// A label of something whose own direction may not be the window's: a file
/// path reads left to right even in Arabic, and should still sit at the start of
/// the line, which is the right edge there.
pub fn data_label<'a>(
    text: impl Into<std::borrow::Cow<'a, str>>,
    lang: Lang,
) -> fastframe_ui::Label<'a> {
    fastframe_ui::Label::new(text).align(if lang.rtl() {
        egui::Align::Max
    } else {
        egui::Align::Min
    })
}

/// The layout of a column: widgets stacked top to bottom, aligned to the start
/// of the line, so text begins at the right edge in Arabic.
pub fn column(lang: Lang) -> egui::Layout {
    if lang.rtl() {
        egui::Layout::top_down(egui::Align::Max)
    } else {
        egui::Layout::top_down(egui::Align::Min)
    }
}

/// What a screen that is not built yet says. Ours, not the app's: the Tauri
/// window has no such sentence because it has no unbuilt screens.
pub fn stub_note(lang: Lang) -> &'static str {
    match lang {
        Lang::En => "This screen is not built yet. It arrives after the Instances list, in the order the parity checklist sets.",
        Lang::Ar => "هذه الشاشة لم تُبنَ بعد. تأتي بعد قائمة النسخ، بالترتيب الذي تحدده قائمة التكافؤ.",
    }
}

pub fn stub(ui: &mut egui::Ui, lang: Lang, route: Route, theme: Theme) {
    ui.with_layout(column(lang), |ui| stub_body(ui, lang, route, theme));
}

fn stub_body(ui: &mut egui::Ui, lang: Lang, route: Route, theme: Theme) {
    ui.add_space(24.0);
    ui.add(
        fastframe_ui::Label::new(i18n::t(lang, route.title_key()))
            .font(fastframe_ui::TextRole::Title),
    );
    ui.add_space(6.0);
    ui.add(
        fastframe_ui::Label::new(i18n::t(lang, route.subtitle_key()))
            .font(fastframe_ui::TextRole::Subheadline)
            .color(theme.muted()),
    );
    ui.add_space(20.0);
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(10.0)
        .inner_margin(16.0)
        .show(ui, |ui| {
            ui.add(
                fastframe_ui::Label::new(stub_note(lang))
                    .font(fastframe_ui::TextRole::Subheadline)
                    .color(theme.muted()),
            );
        });
}
