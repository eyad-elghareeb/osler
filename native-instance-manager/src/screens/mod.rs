// screens/mod.rs — the ten screens the sidebar lists, and the honest stub for
// the ones that are not built yet.
//
// The order, the labels and the titles are the Tauri window's: they come from
// the same dictionary (see `i18n.rs`). A screen that exists but does nothing
// says so, in both languages, rather than showing an empty page that looks
// broken.

pub mod instances;

use crate::i18n::{self, Lang};
use crate::theme::Theme;

/// The ten routes, in sidebar order. Matches `NAV_ITEMS` in the Tauri app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Admin,
    Instances,
    Instance,
    InstanceUpdater,
    Configure,
    CloudServices,
    RunPublish,
    Content,
    Migrations,
    Prereq,
}

impl Route {
    pub const NAV: [Route; 10] = [
        Route::Admin,
        Route::Instances,
        Route::Instance,
        Route::InstanceUpdater,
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
            Route::Instances => "nav.instances",
            Route::Instance => "nav.instanceGenerator",
            Route::InstanceUpdater => "nav.instanceUpdater",
            Route::Configure => "nav.configure",
            Route::CloudServices => "nav.cloudServices",
            Route::RunPublish => "nav.runPublish",
            Route::Content => "nav.content",
            Route::Migrations => "nav.migrations",
            Route::Prereq => "nav.prereqs",
        }
    }

    pub fn title_key(self) -> &'static str {
        match self {
            Route::Admin => "admin.title",
            Route::Instances => "instances.title",
            Route::Instance => "instance.title",
            Route::InstanceUpdater => "updater.title",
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
            Route::Instances => "instances.subtitle",
            Route::Instance => "instance.subtitle",
            Route::InstanceUpdater => "updater.subtitle",
            Route::Configure => "configure.subtitle",
            Route::CloudServices => "services.subtitle",
            Route::RunPublish => "runPublish.subtitle",
            Route::Content => "content.subtitle",
            Route::Migrations => "migrations.subtitle",
            Route::Prereq => "prereq.subtitle",
        }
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
    ui.add_space(24.0);
    ui.add(
        fastframe_ui::Label::new(i18n::t(lang, route.title_key()))
            .font(fastframe_ui::TextRole::Title),
    );
    ui.add_space(6.0);
    ui.add(fastframe_ui::Label::new(i18n::t(lang, route.subtitle_key())).color(theme.muted()));
    ui.add_space(20.0);
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(egui::Stroke::new(1.0, theme.border()))
        .corner_radius(10.0)
        .inner_margin(16.0)
        .show(ui, |ui| {
            ui.add(fastframe_ui::Label::new(stub_note(lang)).color(theme.muted()));
        });
}
