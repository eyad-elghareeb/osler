// screens/configure.rs — Configure: the two-tab wrapper, and App settings.
//
// The Tauri window's Configure screen is a wrapper around two older views: the
// osler.config.json editor, which has its own inner bar of seven tabs, and App
// settings (language, theme, project root). This file builds the wrapper and
// the settings tab. The config editor is the next build; until it lands its tab
// says so in one line instead of showing an empty page.
//
// The tab bar is hand-painted from the stylesheet's `.tabbar` / `.tabbar-item`
// rules, because it is the second place a tab row appears and the first one
// that is not the sidebar: it has to carry Arabic and Latin labels through the
// same reordering every other line in this window goes through.

use std::path::PathBuf;
use std::sync::mpsc::Receiver;
use std::sync::Arc;

use egui::{pos2, Rect, Sense, Stroke, StrokeKind, Vec2};
use fastframe_ui::{Label, TextRole};

use crate::i18n::{self, Lang};
use crate::screens::{column, row, row_ui};
use crate::theme::Theme;
use crate::tokens::metrics;

/// The stylesheet's own numbers, in the order they appear down the page.
mod rhythm {
    /// `.view-header` to the tab bar: the header's own bottom margin.
    pub const HEADER_TO_TABS: f32 = 14.0;
    /// `.tabbar { padding: 0.25rem; gap: 0.25rem; margin-block: 0 1rem }`
    pub const TABS_PAD: f32 = 4.0;
    pub const TABS_GAP: f32 = 4.0;
    pub const TABS_TO_CARD: f32 = 16.0;
    /// `.card { padding-block: 1rem; padding-inline: 1.125rem }`
    pub const CARD_PAD: i8 = 16;
    pub const CARD_PAD_X: i8 = 18;
    pub const CARD_GAP: f32 = 16.0;
    /// `.label { font-size: 0.8125rem; margin-bottom: 0.375rem }`
    pub const LABEL_TO_BODY: f32 = 6.0;
    pub const BODY_TO_CONTROLS: f32 = 12.0;
    /// `.grid { gap: 0.75rem }`
    pub const GRID_GAP: f32 = 12.0;
    /// The language cards are capped: `maxWidth: "480px"`.
    pub const LANG_GRID_MAX: f32 = 480.0;
    pub const LANG_CARD_PAD: f32 = 12.0;
    pub const MARK: f32 = 36.0;
    /// `.grid-2` above the project's git facts.
    pub const META_TO_GRID: f32 = 8.0;
}

/// The two tabs, in the order the Tauri view lists them.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Config,
    Settings,
}

impl Tab {
    const ORDER: [Tab; 2] = [Tab::Config, Tab::Settings];

    fn label_key(self) -> &'static str {
        match self {
            Tab::Config => "configure.tab.config",
            Tab::Settings => "configure.tab.settings",
        }
    }
}

/// What a control asked the window to do. The screen does not own the window's
/// language, theme or project root, so it hands the request back.
pub enum Change {
    Lang(Lang),
    Theme(Theme),
    /// Open the folder dialog for a new project root.
    PickRoot,
}

pub struct Configure {
    tab: Tab,
    pub change: Option<Change>,
    /// A sentence the window shows as a toast, and whether it is a failure.
    pub toast: Option<(String, bool)>,
    /// A diagnostics file being chosen and written on its own thread: the
    /// dialog blocks, and the frame loop must not.
    diagnostics: Option<Receiver<Result<String, String>>>,
    diagnostics_result: Option<Result<String, String>>,
    /// The config editor's own bar, and the file it edits.
    config: ConfigEditor,
    /// The setup strip's button asks for the wizard; the window owns the route.
    open_wizard: bool,
    /// The GitHub release lookup, on its own thread for the same reason.
    update: Option<
        Receiver<(
            UpdateOutcome,
            Option<Result<osler_core::desktop_update::Check, String>>,
        )>,
    >,
    update_result: Option<UpdateOutcome>,
    /// The release that carries a manifest and a signature this build can
    /// verify, or the sentence saying why nothing will be offered.
    update_offer: Option<osler_core::desktop_update::Offer>,
    update_refusal: Option<String>,
    /// The verified download, on its own thread: fetch, check the signature,
    /// check the bytes, keep the file.
    update_job: Option<Receiver<Result<std::path::PathBuf, String>>>,
    /// What the last download did, in the window's language.
    update_note: Option<String>,
}

/// The config editor: the file, the tab, and the fields of every tab built so
/// far. Each section keeps what the file held when it was read, so a save with
/// no edit writes nothing and the file comes back byte for byte.
pub struct ConfigEditor {
    inner: InnerTab,
    loaded: bool,
    file: serde_json::Value,
    site: [String; 7],
    was_site: [String; 7],
    engines: Vec<EngineRow>,
    cloud: CloudState,
    email: EmailState,
    defaults: DefaultsState,
    themes: ThemesState,
    curriculum: CurriculumState,
    /// The raw JSON tab's text, and whether it has been filled from the file.
    raw: String,
    raw_initial: String,
    raw_loaded: bool,
    /// Which dropdown is open, by the key of the field it belongs to.
    open_select: Option<String>,
}

impl Default for ConfigEditor {
    fn default() -> Self {
        Self {
            inner: InnerTab::Site,
            loaded: false,
            file: serde_json::Value::Null,
            site: Default::default(),
            was_site: Default::default(),
            engines: EngineRow::all(),
            cloud: CloudState::default(),
            email: EmailState::default(),
            defaults: DefaultsState::default(),
            themes: ThemesState::default(),
            curriculum: CurriculumState::default(),
            raw: String::new(),
            raw_initial: String::new(),
            raw_loaded: false,
            open_select: None,
        }
    }
}

/// One row of the Features tab: the eight engines the student app ships, in the
/// order the reference lists them, with its enabled switch and the four
/// optional overrides.
struct EngineRow {
    id: &'static str,
    default_label: &'static str,
    enabled: bool,
    was_enabled: bool,
    overrides: [String; 4],
    were: [String; 4],
}

impl EngineRow {
    fn all() -> Vec<Self> {
        // id, the name the reference prints for it.
        const ENGINES: [(&str, &str); 8] = [
            ("quiz", "Quiz"),
            ("bank", "Bank"),
            ("written", "Written"),
            ("flashcard", "Flashcards"),
            ("osce", "OSCE"),
            ("library", "Library"),
            ("video", "Videos"),
            ("exam", "Exams"),
        ];
        ENGINES
            .iter()
            .map(|(id, label)| Self {
                id,
                default_label: label,
                enabled: true,
                was_enabled: true,
                overrides: Default::default(),
                were: Default::default(),
            })
            .collect()
    }
}

/// The Cloud tab. The three sync switches default to on when the file does not
/// say otherwise, which is how the reference reads them.
struct CloudState {
    enabled: bool,
    was_enabled: bool,
    api_url: String,
    was_api_url: String,
    turnstile: String,
    was_turnstile: String,
    sync: [bool; 3],
    was_sync: [bool; 3],
}

impl Default for CloudState {
    fn default() -> Self {
        Self {
            enabled: false,
            was_enabled: false,
            api_url: String::new(),
            was_api_url: String::new(),
            turnstile: String::new(),
            was_turnstile: String::new(),
            sync: [true; 3],
            was_sync: [true; 3],
        }
    }
}

/// The Starting-points tab. Every field keeps what the file had (or none, when
/// the file had no such key), so a save writes only what changed.
struct DefaultsState {
    view: String,
    was_view: Option<String>,
    ui: String,
    was_ui: Option<String>,
    content: String,
    was_content: Option<String>,
    quiz_count: String,
    was_quiz_count: Option<f64>,
    quiz_secs: String,
    was_quiz_secs: Option<f64>,
    quiz_tutor: bool,
    was_quiz_tutor: Option<bool>,
    quiz_shuffle: bool,
    was_quiz_shuffle: Option<bool>,
    ai_model: String,
    was_ai_model: Option<String>,
    ai_enabled: bool,
    was_ai_enabled: Option<bool>,
    ai_temp: String,
    was_ai_temp: Option<f64>,
    sync_method: String,
    was_sync_method: Option<String>,
    sync_room: String,
    was_sync_room: Option<String>,
}

impl Default for DefaultsState {
    fn default() -> Self {
        // The fallbacks are the reference's own schema defaults, which is what
        // it shows for a key the file does not carry yet.
        Self {
            view: "dashboard".into(),
            was_view: None,
            ui: "en".into(),
            was_ui: None,
            content: "all".into(),
            was_content: None,
            quiz_count: "10".into(),
            was_quiz_count: None,
            quiz_secs: "60".into(),
            was_quiz_secs: None,
            quiz_tutor: false,
            was_quiz_tutor: None,
            quiz_shuffle: true,
            was_quiz_shuffle: None,
            ai_model: "gemini-3.5-flash-lite".into(),
            was_ai_model: None,
            ai_enabled: true,
            was_ai_enabled: None,
            ai_temp: "0.4".into(),
            was_ai_temp: None,
            sync_method: "network".into(),
            was_sync_method: None,
            sync_room: "osler-default".into(),
            was_sync_room: None,
        }
    }
}

/// One custom theme. The file's object is kept whole, because it carries more
/// keys than this tab shows (card, popover, primaryForeground…) and the
/// reference never drops them: it mutates the object it read.
struct ThemeRow {
    original: Option<serde_json::Map<String, serde_json::Value>>,
    id: String,
    was_id: String,
    name: String,
    was_name: String,
    variant: String,
    was_variant: String,
    colors: [String; 6],
    was_colors: [String; 6],
    deleted: bool,
}

impl ThemeRow {
    fn from_value(value: &serde_json::Value) -> Self {
        fn text_of(map: &serde_json::Map<String, serde_json::Value>, key: &str) -> String {
            map.get(key)
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string()
        }
        let map = value.as_object().cloned().unwrap_or_default();
        let id = text_of(&map, "id");
        let name = text_of(&map, "name");
        let variant = text_of(&map, "variant");
        let colors = [
            text_of(&map, "primary"),
            text_of(&map, "background"),
            text_of(&map, "foreground"),
            text_of(&map, "accent"),
            text_of(&map, "border"),
            text_of(&map, "destructive"),
        ];
        Self {
            original: Some(map),
            was_id: id.clone(),
            id,
            was_name: name.clone(),
            name,
            was_variant: variant.clone(),
            variant,
            was_colors: colors.clone(),
            colors,
            deleted: false,
        }
    }

    /// What the reference's Add button appends.
    fn added(number: usize) -> Self {
        Self {
            original: None,
            id: format!("custom-{number}"),
            was_id: String::new(),
            name: format!("Custom {number}"),
            was_name: String::new(),
            variant: "dark".to_string(),
            was_variant: String::new(),
            colors: [
                "oklch(0.58 0.14 245)".to_string(),
                "oklch(0.14 0.018 260)".to_string(),
                "oklch(0.96 0.005 240)".to_string(),
                String::new(),
                String::new(),
                String::new(),
            ],
            was_colors: Default::default(),
            deleted: false,
        }
    }
}

/// The Look tab: the default theme, and the custom palettes beside the two
/// built-in ones.
struct ThemesState {
    default: String,
    was_default: Option<String>,
    rows: Vec<ThemeRow>,
    added: usize,
}

impl Default for ThemesState {
    fn default() -> Self {
        Self {
            default: "dark".to_string(),
            was_default: None,
            rows: Vec::new(),
            added: 0,
        }
    }
}

/// One to-do line: the text and nothing else. The reference edits to-do text
/// here and leaves the rest of the object to the raw JSON tab.
struct TodoRow {
    original: Option<serde_json::Map<String, serde_json::Value>>,
    text: String,
    was_text: String,
}

/// One content link: a kind, then a uid or a URL, then an optional title.
struct LinkRow {
    original: Option<serde_json::Map<String, serde_json::Value>>,
    kind: String,
    was_kind: String,
    uid: String,
    was_uid: String,
    url: String,
    was_url: String,
    title: String,
    was_title: String,
}

/// One lecture: its identity, its subject and date, and its links and to-dos.
struct LectureRow {
    original: Option<serde_json::Map<String, serde_json::Value>>,
    id: String,
    was_id: String,
    name: String,
    was_name: String,
    subject: String,
    was_subject: String,
    date: String,
    was_date: String,
    links: Vec<LinkRow>,
    todos: Vec<TodoRow>,
    deleted: bool,
}

/// One course: its identity and its lectures.
struct CourseRow {
    original: Option<serde_json::Map<String, serde_json::Value>>,
    id: String,
    was_id: String,
    name: String,
    was_name: String,
    lectures: Vec<LectureRow>,
    deleted: bool,
}

fn json_text(map: &serde_json::Map<String, serde_json::Value>, key: &str) -> String {
    map.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

impl TodoRow {
    fn from_value(value: &serde_json::Value) -> Self {
        let map = value.as_object().cloned().unwrap_or_default();
        let text = json_text(&map, "text");
        Self {
            original: Some(map),
            was_text: text.clone(),
            text,
        }
    }
}

impl LinkRow {
    fn from_value(value: &serde_json::Value) -> Self {
        let map = value.as_object().cloned().unwrap_or_default();
        let kind = {
            let kind = json_text(&map, "kind");
            if kind.is_empty() {
                "qbank".to_string()
            } else {
                kind
            }
        };
        let uid = json_text(&map, "uid");
        let url = json_text(&map, "url");
        let title = json_text(&map, "title");
        Self {
            original: Some(map),
            was_kind: kind.clone(),
            kind,
            was_uid: uid.clone(),
            uid,
            was_url: url.clone(),
            url,
            was_title: title.clone(),
            title,
        }
    }

    /// What the reference's Add link pushes.
    fn added() -> Self {
        Self {
            original: None,
            kind: "qbank".to_string(),
            was_kind: String::new(),
            uid: String::new(),
            was_uid: String::new(),
            url: String::new(),
            was_url: String::new(),
            title: String::new(),
            was_title: String::new(),
        }
    }
}

impl LectureRow {
    fn from_value(value: &serde_json::Value) -> Self {
        let map = value.as_object().cloned().unwrap_or_default();
        let id = json_text(&map, "id");
        let name = json_text(&map, "name");
        let subject = json_text(&map, "subject");
        let date = json_text(&map, "date");
        let links = map
            .get("links")
            .and_then(|v| v.as_array())
            .map(|links| links.iter().map(LinkRow::from_value).collect())
            .unwrap_or_default();
        let todos = map
            .get("todos")
            .and_then(|v| v.as_array())
            .map(|todos| todos.iter().map(TodoRow::from_value).collect())
            .unwrap_or_default();
        Self {
            original: Some(map),
            was_id: id.clone(),
            id,
            was_name: name.clone(),
            name,
            was_subject: subject.clone(),
            subject,
            was_date: date.clone(),
            date,
            links,
            todos,
            deleted: false,
        }
    }

    /// What the reference's Add lecture pushes: an id from the course number
    /// and the lecture count, an empty name, and empty links and to-dos.
    fn added(course_number: usize, lectures: usize) -> Self {
        Self {
            original: None,
            id: format!("lec-{}-{}", course_number + 1, lectures + 1),
            was_id: String::new(),
            name: String::new(),
            was_name: String::new(),
            subject: String::new(),
            was_subject: String::new(),
            date: String::new(),
            was_date: String::new(),
            links: Vec::new(),
            todos: Vec::new(),
            deleted: false,
        }
    }
}

impl CourseRow {
    fn from_value(value: &serde_json::Value) -> Self {
        let map = value.as_object().cloned().unwrap_or_default();
        let id = json_text(&map, "id");
        let name = json_text(&map, "name");
        let lectures = map
            .get("lectures")
            .and_then(|v| v.as_array())
            .map(|lectures| lectures.iter().map(LectureRow::from_value).collect())
            .unwrap_or_default();
        Self {
            original: Some(map),
            was_id: id.clone(),
            id,
            was_name: name.clone(),
            name,
            lectures,
            deleted: false,
        }
    }

    fn added(number: usize) -> Self {
        Self {
            original: None,
            id: format!("course-{number}"),
            was_id: String::new(),
            name: String::new(),
            was_name: String::new(),
            lectures: Vec::new(),
            deleted: false,
        }
    }
}

/// The Curriculum tab: courses, their lectures, and each lecture's links and
/// to-dos. The nested tree and the tracks belong to the web admin and the R2
/// document; this editor never touches them.
struct CurriculumState {
    courses: Vec<CourseRow>,
    has_tree: bool,
}

impl Default for CurriculumState {
    fn default() -> Self {
        Self {
            courses: Vec::new(),
            has_tree: false,
        }
    }
}

/// The Email tab: one switch.
struct EmailState {
    enabled: bool,
    was_enabled: bool,
    /// A file that predates the section reads as enabled, and the reference
    /// writes the switch on save, so this one does too.
    absent: bool,
}

impl Default for EmailState {
    fn default() -> Self {
        Self {
            enabled: true,
            was_enabled: true,
            absent: true,
        }
    }
}

/// The editor's inner bar: the reference has eight tabs, underlined, not the
/// pills the outer bar uses.
#[derive(Clone, Copy, PartialEq, Eq)]
enum InnerTab {
    Site,
    Engines,
    Themes,
    Defaults,
    Cloud,
    Email,
    Curriculum,
    Raw,
}

impl InnerTab {
    const ORDER: [InnerTab; 8] = [
        InnerTab::Site,
        InnerTab::Engines,
        InnerTab::Themes,
        InnerTab::Defaults,
        InnerTab::Cloud,
        InnerTab::Email,
        InnerTab::Curriculum,
        InnerTab::Raw,
    ];

    fn label_key(self) -> &'static str {
        match self {
            InnerTab::Site => "config.tab.site",
            InnerTab::Engines => "config.tab.engines",
            InnerTab::Themes => "config.tab.themes",
            InnerTab::Defaults => "config.tab.defaults",
            InnerTab::Cloud => "config.tab.cloud",
            InnerTab::Email => "config.tab.email",
            InnerTab::Curriculum => "config.tab.curriculum",
            InnerTab::Raw => "config.tab.raw",
        }
    }
}

/// What the update check found.
pub enum UpdateOutcome {
    Newest(String),
    Newer {
        latest: String,
        date: String,
        url: String,
    },
    NoRelease(String),
    Failed(String),
}

impl Default for Configure {
    fn default() -> Self {
        Self {
            // The Tauri view opens on the config editor, so this one does too;
            // that tab is a single honest line until the editor lands.
            tab: Tab::Config,
            change: None,
            toast: None,
            config: ConfigEditor::default(),
            open_wizard: false,
            diagnostics: None,
            diagnostics_result: None,
            update: None,
            update_result: None,
            update_offer: None,
            update_refusal: None,
            update_job: None,
            update_note: None,
        }
    }
}

impl Configure {
    /// True once, when the setup strip's button was pressed: the window owns the
    /// route, so the screen asks rather than navigates.
    pub fn take_open_wizard(&mut self) -> bool {
        std::mem::take(&mut self.open_wizard)
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme, ctx: Arc<osler_core::Ctx>) {
        ui.with_layout(column(lang), |ui| {
            header(ui, lang, theme);
            ui.add_space(rhythm::HEADER_TO_TABS);

            let mut picked = None;
            tabbar(ui, lang, theme, self.tab, &mut picked);
            if let Some(tab) = picked {
                self.tab = tab;
            }

            ui.add_space(rhythm::TABS_TO_CARD);
            // The settings tab is taller than the window, as it is in the Tauri
            // view, so the tab host scrolls. A scroll area inherits the screen's
            // right-to-left layout, which stacks its contents sideways, so the
            // column is stated again inside it.
            egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    ui.with_layout(column(lang), |ui| match self.tab {
                        Tab::Config => self.config_tab(ui, lang, theme, &ctx),
                        Tab::Settings => self.settings_tab(ui, lang, theme, &ctx),
                    });
                });
        });
    }

    /// App settings: the three cards this cut builds, in the Tauri order.
    fn settings_tab(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        ctx: &Arc<osler_core::Ctx>,
    ) {
        // Both pieces of work finish on their own thread, and egui only draws
        // when something asks it to: without this the answer would sit in the
        // channel until the next mouse move, and the card would say "asking
        // GitHub" for ever.
        if self.diagnostics.is_some() || self.update.is_some() || self.update_job.is_some() {
            ui.ctx().request_repaint();
        }

        // Both pieces of work finish on their own thread; the frame picks the
        // answer up here.
        if let Some(rx) = &self.diagnostics {
            if let Ok(result) = rx.try_recv() {
                self.diagnostics = None;
                if let Err(message) = &result {
                    self.toast =
                        Some((i18n::t_args(lang, "toast.error", &[("msg", message)]), true));
                }
                self.diagnostics_result = Some(result);
            }
        }
        if let Some(rx) = &self.update {
            if let Ok((outcome, check)) = rx.try_recv() {
                self.update = None;
                self.update_result = Some(outcome);
                self.update_offer = None;
                self.update_refusal = None;
                match check {
                    Some(Ok(osler_core::desktop_update::Check::Available(offer))) => {
                        self.update_offer = Some(offer);
                    }
                    Some(Ok(osler_core::desktop_update::Check::Unsigned { version, .. })) => {
                        self.update_refusal = Some(i18n::t_args(
                            lang,
                            "settings.about.unsigned",
                            &[("version", &version)],
                        ));
                    }
                    Some(Ok(_)) => {}
                    Some(Err(error)) => {
                        self.update_refusal = Some(i18n::t_args(
                            lang,
                            "settings.about.cannotVerify",
                            &[("msg", &error)],
                        ));
                    }
                    None => {}
                }
            }
        }
        if let Some(rx) = &self.update_job {
            if let Ok(result) = rx.try_recv() {
                self.update_job = None;
                match result {
                    Ok(path) => {
                        self.update_note =
                            Some(i18n::t(lang, "settings.about.verified").to_string());
                        if let Err(error) = ctx
                            .platform()
                            .open_path(&path, osler_core::OpenMode::RunVerified)
                        {
                            self.update_note = Some(i18n::t_args(
                                lang,
                                "settings.about.cannotRun",
                                &[("msg", &error)],
                            ));
                        }
                    }
                    Err(error) => {
                        self.update_note = Some(i18n::t_args(
                            lang,
                            "settings.about.refused",
                            &[("msg", &error)],
                        ));
                    }
                }
            }
        }

        let root = ctx.root();
        let facts = root.as_ref().map(|root| git_facts(root));

        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.language");
            body(
                ui,
                lang,
                theme,
                i18n::t(lang, "settings.language.uiLangDesc"),
            );
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            if let Some(change) = language_grid(ui, lang, theme) {
                self.change = Some(change);
            }
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            note(ui, lang, theme, i18n::t(lang, "settings.language.rtlNote"));
        });

        ui.add_space(rhythm::CARD_GAP);
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.theme");
            ui.add_space(rhythm::LABEL_TO_BODY);
            let mut picked = None;
            row_ui(ui, lang, 36.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                for (theme_option, key) in [
                    (Theme::Dark, "settings.theme.dark"),
                    (Theme::Light, "settings.theme.light"),
                ] {
                    let label = i18n::t(lang, key);
                    let clicked = if theme == theme_option {
                        crate::screens::content::primary_button_for(ui, theme, label)
                    } else {
                        secondary_button_for(ui, theme, label)
                    };
                    if clicked {
                        picked = Some(theme_option);
                    }
                }
            });
            if let Some(theme_option) = picked {
                if theme_option != theme {
                    self.change = Some(Change::Theme(theme_option));
                }
            }
        });

        ui.add_space(rhythm::CARD_GAP);
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.project");
            let mut asked = false;
            // The reference's row is `flex` with the path block at `flex: 1`, so
            // the path holds the start of the line and the button sits at the
            // far end of it.
            let row_height = 36.0;
            let (row_rect, _) =
                ui.allocate_exact_size(Vec2::new(ui.available_width(), row_height), Sense::hover());
            let label = i18n::t(lang, "settings.project.change");
            let button_galley = crate::text::galley(
                ui,
                label.to_string(),
                egui::FontId::proportional(12.0),
                theme.text(),
            );
            let button_width = button_galley.size().x + 20.0;
            let button_height = button_galley.size().y + 10.0;
            let button_rect = Rect::from_min_size(
                pos2(
                    if lang.rtl() {
                        row_rect.left()
                    } else {
                        row_rect.right() - button_width
                    },
                    row_rect.center().y - button_height / 2.0,
                ),
                Vec2::new(button_width, button_height),
            );
            let response = ui.interact(
                button_rect,
                ui.scope_id().with("configure-pick-root"),
                Sense::click(),
            );
            let palette = theme.palette();
            let fill = if response.hovered() {
                palette.surface_3
            } else {
                palette.surface_2
            };
            ui.painter().rect(
                button_rect,
                metrics::RADIUS_SM,
                fill,
                Stroke::new(1.0, palette.border_strong),
                StrokeKind::Inside,
            );
            ui.painter().galley(
                button_rect.center() - button_galley.size() / 2.0,
                button_galley,
                theme.text(),
            );
            if response.clicked() {
                asked = true;
            }

            // The path reads left to right whatever the window's language.
            let text = match &root {
                Some(root) => root.to_string_lossy().to_string(),
                None => "—".to_string(),
            };
            let path = mono(ui, text, 13.0, theme.text());
            let pos = if lang.rtl() {
                pos2(
                    row_rect.right() - path.size().x,
                    row_rect.center().y - path.size().y / 2.0,
                )
            } else {
                pos2(row_rect.left(), row_rect.center().y - path.size().y / 2.0)
            };
            ui.painter().galley(pos, path, theme.text());
            if asked {
                self.change = Some(Change::PickRoot);
            }

            if let Some((remote, branch)) = facts {
                ui.add_space(rhythm::META_TO_GRID);
                meta_grid(ui, lang, theme, &remote, &branch);
            }
        });

        ui.add_space(rhythm::CARD_GAP);
        self.diagnostics_card(ui, lang, theme, ctx);

        ui.add_space(rhythm::CARD_GAP);
        self.about_card(ui, lang, theme, ctx);
    }

    /// The diagnostics card: one button, one file.
    fn diagnostics_card(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        ctx: &Arc<osler_core::Ctx>,
    ) {
        let busy = self.diagnostics.is_some();
        let saved = match &self.diagnostics_result {
            Some(Ok(path)) => Some(i18n::t_args(
                lang,
                "settings.diagnostics.saved",
                &[("path", path)],
            )),
            _ => None,
        };
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.diagnostics");
            body(ui, lang, theme, i18n::t(lang, "settings.diagnostics.desc"));
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            if crate::screens::content::primary_button_for(
                ui,
                theme,
                i18n::t(lang, "settings.diagnostics.save"),
            ) && !busy
            {
                self.start_diagnostics(ctx, lang, theme);
            }
            if let Some(line) = saved {
                ui.add_space(8.0);
                ui.add(Label::new(line).text_size(12.0).color(theme.text()));
            }
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "settings.diagnostics.privacy"))
                    .text_size(12.0)
                    .color(theme.dim()),
            );
        });
    }

    fn start_diagnostics(&mut self, ctx: &Arc<osler_core::Ctx>, lang: Lang, theme: Theme) {
        // A render has no dialog to answer, so a path in the environment stands
        // in for the one the person would pick.
        if let Some(path) = std::env::var_os("OSLER_DIAGNOSTICS_PATH") {
            let path = PathBuf::from(path);
            let result = crate::diagnostics::write(ctx, &path, lang, theme);
            self.diagnostics_result = Some(result);
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let ctx = Arc::clone(ctx);
        let title = i18n::t(lang, "settings.diagnostics.save").to_string();
        let default_name = format!("osler-diagnostics-{}.txt", today());
        std::thread::spawn(move || {
            let picked = rfd::FileDialog::new()
                .set_title(title)
                .set_file_name(default_name)
                .add_filter("Text", &["txt"])
                .save_file();
            let result = match picked {
                Some(path) => crate::diagnostics::write(&ctx, &path, lang, theme),
                None => Err(String::new()),
            };
            let _ = tx.send(result);
        });
        self.diagnostics = Some(rx);
    }

    /// The about card: which build this is, and whether a newer one exists.
    /// Check and open only; this window installs nothing.
    fn about_card(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        ctx: &Arc<osler_core::Ctx>,
    ) {
        let busy = self.update.is_some();
        let mut asked = false;
        let mut open_url: Option<String> = None;
        let running = i18n::t_args(
            lang,
            "settings.about.running",
            &[("version", crate::DESKTOP_VERSION)],
        );
        let result_line = match &self.update_result {
            Some(UpdateOutcome::Newest(version)) => Some(i18n::t_args(
                lang,
                "settings.about.upToDate",
                &[("version", version)],
            )),
            Some(UpdateOutcome::Newer { latest, date, .. }) => Some(i18n::t_args(
                lang,
                "settings.about.available",
                &[("latest", latest), ("date", date)],
            )),
            Some(UpdateOutcome::NoRelease(repo)) => Some(i18n::t_args(
                lang,
                "settings.about.noRelease",
                &[("repo", repo)],
            )),
            Some(UpdateOutcome::Failed(message)) => Some(i18n::t_args(
                lang,
                "settings.about.failed",
                &[("msg", message)],
            )),
            None if busy => Some(i18n::t(lang, "settings.about.checking").to_string()),
            None => None,
        };
        let release_url = match &self.update_result {
            Some(UpdateOutcome::Newer { url, .. }) => Some(url.clone()),
            _ => None,
        };

        let offer = self.update_offer.clone();
        let mut verify = false;
        card(ui, lang, theme, |ui| {
            section_label(ui, lang, theme, "settings.section.about");
            ui.add(Label::new(running).text_size(14.0).color(theme.text()));
            if let Some(line) = &result_line {
                ui.add_space(6.0);
                ui.add(Label::new(line).text_size(13.0).color(theme.muted()));
            }
            if let Some(line) = &self.update_refusal {
                ui.add_space(6.0);
                ui.add(
                    Label::new(line.clone())
                        .text_size(13.0)
                        .color(theme.muted()),
                );
            }
            if let Some(line) = &self.update_note {
                ui.add_space(6.0);
                ui.add(Label::new(line.clone()).text_size(13.0).color(theme.text()));
            }
            ui.add_space(rhythm::BODY_TO_CONTROLS);
            row_ui(ui, lang, 32.0, |ui| {
                ui.spacing_mut().item_spacing.x = 8.0;
                if crate::screens::content::button_for(
                    ui,
                    theme,
                    i18n::t(lang, "settings.about.check"),
                ) && !busy
                {
                    asked = true;
                }
                if offer.is_some() && self.update_job.is_none() {
                    if crate::screens::content::button_for(
                        ui,
                        theme,
                        i18n::t(lang, "settings.about.download"),
                    ) {
                        verify = true;
                    }
                }
                if let Some(url) = &release_url {
                    let label = format!("{} ↗", i18n::t(lang, "settings.about.open"));
                    if crate::screens::content::primary_button_for(ui, theme, &label) {
                        open_url = Some(url.clone());
                    }
                }
            });
            ui.add_space(8.0);
            ui.add(
                Label::new(i18n::t(lang, "settings.about.manual"))
                    .text_size(12.0)
                    .color(theme.dim()),
            );
        });

        if asked {
            self.start_update_check();
        }
        if verify {
            self.start_verified_download();
        }
        if let Some(url) = open_url {
            let _ = ctx.platform().open_url(&url);
        }
    }

    fn start_update_check(&mut self) {
        if self.update.is_some() {
            return;
        }
        self.update_note = None;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let outcome = check_release();
            // The release page link and the offer come from the same lookup,
            // but only the second one decides whether anything may be run.
            let check = osler_core::desktop_update::check(
                crate::DESKTOP_VERSION,
                osler_core::desktop_update::Platform::WindowsX64,
            )
            .map_err(|error| update_error_text(error));
            let _ = tx.send((outcome, Some(check)));
        });
        self.update = Some(rx);
    }

    /// Download and verify the offered release on its own thread. Nothing is
    /// opened unless the manifest signature and the asset digest both hold.
    fn start_verified_download(&mut self) {
        let Some(offer) = self.update_offer.clone() else {
            return;
        };
        if self.update_job.is_some() {
            return;
        }
        self.update_note = Some(i18n::t(Lang::En, "settings.about.downloading").to_string());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = osler_core::desktop_update::prepare(&offer, &std::env::temp_dir())
                .map(|stage| stage.keep())
                .map_err(|error| update_error_text(error));
            let _ = tx.send(result);
        });
        self.update_job = Some(rx);
    }
}

/// What a refused update says. A missing signature is a refusal with a reason,
/// not a silent "nothing happened".
fn update_error_text(error: osler_core::desktop_update::Error) -> String {
    use osler_core::desktop_update::Error as E;
    match error {
        E::NoTrustAnchor => "this build has no update key, so it cannot check an update. Open the release page and install it yourself.".to_string(),
        E::Signature => "the release's signature does not match this build's key. Nothing was downloaded or run.".to_string(),
        E::Manifest => "the release's manifest is missing, malformed or too large. Nothing was downloaded or run.".to_string(),
        E::Mismatch => "the signed manifest describes a different file than the one published. Nothing was downloaded or run.".to_string(),
        E::Unsigned => "the release carries no signature. Nothing was downloaded or run.".to_string(),
        E::DigestMismatch => "the downloaded file is not the one the manifest names. It was deleted, and nothing was run.".to_string(),
        E::SizeMismatch => "the download was cut short or too long, so it was deleted and nothing was run.".to_string(),
        E::InvalidDigest => "the release publishes no usable digest, so nothing was offered.".to_string(),
        E::InvalidSize => "the release asset has no usable size, so nothing was offered.".to_string(),
        E::Transfer => "GitHub could not be reached. Nothing was downloaded or run.".to_string(),
        E::Staging => "the verified download could not be stored on this computer. Nothing was run.".to_string(),
        E::Metadata => "GitHub's answer was not the shape this app expects. Nothing was downloaded or run.".to_string(),
    }
}

/// `admin-v0.4.4` names version `0.4.4`; anything else is not an admin release.
fn version_from_tag(tag: &str) -> Option<String> {
    let rest = tag.trim().strip_prefix("admin-v")?.trim().to_string();
    if rest.is_empty() || !rest.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    Some(rest)
}

fn version_parts(version: &str) -> Vec<u64> {
    let mut out = Vec::new();
    for piece in version.trim().trim_start_matches('v').split('.') {
        let digits: String = piece.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() {
            break;
        }
        match digits.parse::<u64>() {
            Ok(number) => out.push(number),
            Err(_) => break,
        }
    }
    out
}

fn is_newer(latest: &str, current: &str) -> bool {
    let a = version_parts(latest);
    let b = version_parts(current);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    for index in 0..a.len().max(b.len()) {
        let x = a.get(index).copied().unwrap_or(0);
        let y = b.get(index).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// The newest published admin release: highest version, drafts and prereleases
/// skipped, so a hotfix published out of order still wins.
fn check_release() -> UpdateOutcome {
    let repo = osler_core::core_sync::DEFAULT_REPO;
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=30");
    let body: serde_json::Value = match osler_core::github::agent().get(&url).call() {
        Ok(response) => match response.into_json() {
            Ok(value) => value,
            Err(error) => return UpdateOutcome::Failed(error.to_string()),
        },
        Err(error) => return UpdateOutcome::Failed(error.to_string()),
    };
    let Some(list) = body.as_array() else {
        return UpdateOutcome::Failed("unexpected answer".to_string());
    };
    let mut best: Option<(Vec<u64>, UpdateOutcome)> = None;
    for release in list {
        if release
            .get("draft")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
            || release
                .get("prerelease")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false)
        {
            continue;
        }
        let tag = release
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let Some(version) = version_from_tag(tag) else {
            continue;
        };
        let parts = version_parts(&version);
        if best
            .as_ref()
            .is_some_and(|(best_parts, _)| *best_parts >= parts)
        {
            continue;
        }
        let date = release
            .get("published_at")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(10)
            .collect::<String>();
        let page = release
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        best = Some((
            parts,
            UpdateOutcome::Newer {
                latest: version,
                date,
                url: page,
            },
        ));
    }
    match best {
        Some((_, outcome)) => {
            let current = crate::DESKTOP_VERSION;
            match &outcome {
                UpdateOutcome::Newer { latest, .. } if !is_newer(latest, current) => {
                    UpdateOutcome::Newest(current.to_string())
                }
                _ => outcome,
            }
        }
        None => UpdateOutcome::NoRelease(repo.to_string()),
    }
}

fn today() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = seconds / 86_400;
    // Civil date from the epoch, so the file name needs no clock crate.
    let (mut year, mut month, mut day) = (1970i64, 1i64, 1i64);
    let mut remaining = days as i64;
    loop {
        let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
        let length = if leap { 366 } else { 365 };
        if remaining < length {
            break;
        }
        remaining -= length;
        year += 1;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let months = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    for (index, length) in months.iter().enumerate() {
        if remaining < *length {
            month = index as i64 + 1;
            day = remaining + 1;
            break;
        }
        remaining -= length;
    }
    format!("{year:04}-{month:02}-{day:02}")
}

fn header(ui: &mut egui::Ui, lang: Lang, theme: Theme) {
    ui.add(Label::new(i18n::t(lang, "configure.title")).font(TextRole::Title));
    ui.add_space(6.0);
    ui.add(
        Label::new(i18n::t(lang, "configure.subtitle"))
            .font(TextRole::Subheadline)
            .color(theme.muted()),
    );
}

/// `.tabbar` plus its items: a rounded strip on --surface-2, each item 8/14
/// padding at 13px, the active one filled with the primary colour.
fn tabbar(ui: &mut egui::Ui, lang: Lang, theme: Theme, active: Tab, picked: &mut Option<Tab>) {
    let palette = theme.palette();
    let font = egui::FontId::proportional(13.0);
    let items: Vec<(&'static str, f32)> = Tab::ORDER
        .iter()
        .map(|tab| {
            let galley = crate::text::galley(
                ui,
                i18n::t(lang, tab.label_key()).to_string(),
                font.clone(),
                palette.text,
            );
            (i18n::t(lang, tab.label_key()), galley.size().x + 28.0)
        })
        .collect();
    let item_height = ui
        .painter()
        .layout_no_wrap("ا".to_string(), font.clone(), palette.text)
        .size()
        .y
        + 16.0;
    // `.tabbar` is a block, so the strip spans the content width and the items
    // sit together at the start of the line, the right in Arabic.
    let width = ui.available_width();
    let (bar, _) = ui.allocate_exact_size(
        Vec2::new(width, item_height + rhythm::TABS_PAD * 2.0),
        Sense::hover(),
    );
    ui.painter().rect(
        bar,
        metrics::RADIUS,
        palette.surface_2,
        Stroke::new(1.0, theme.border()),
        StrokeKind::Inside,
    );

    let rtl = lang.rtl();
    let mut x = if rtl {
        bar.right() - rhythm::TABS_PAD
    } else {
        bar.left() + rhythm::TABS_PAD
    };
    for (index, (text, item_width)) in items.iter().enumerate() {
        let rect = Rect::from_min_size(
            pos2(
                if rtl { x - item_width } else { x },
                bar.top() + rhythm::TABS_PAD,
            ),
            Vec2::new(*item_width, item_height),
        );
        let response = ui.interact(
            rect,
            ui.scope_id().with(("configure-tab", index)),
            Sense::click(),
        );
        let is_active = Tab::ORDER[index] == active;
        let color = if is_active {
            palette.primary_foreground
        } else if response.hovered() {
            theme.text()
        } else {
            theme.muted()
        };
        if is_active {
            ui.painter().rect(
                rect,
                metrics::RADIUS_SM,
                palette.primary,
                Stroke::new(1.0, palette.primary),
                StrokeKind::Inside,
            );
        } else if response.hovered() {
            ui.painter()
                .rect_filled(rect, metrics::RADIUS_SM, theme.surface());
        }
        let galley = crate::text::galley(ui, (*text).to_string(), font.clone(), color);
        ui.painter()
            .galley(rect.center() - galley.size() / 2.0, galley, color);
        if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
            let ppp = ui.ctx().pixels_per_point();
            eprintln!(
                "OSLER_RECT tab label={:?} px={:.0},{:.0} ppp={ppp}",
                text,
                rect.center().x * ppp,
                rect.center().y * ppp,
            );
        }
        if response.clicked() {
            *picked = Some(Tab::ORDER[index]);
        }
        x = if rtl {
            x - item_width - rhythm::TABS_GAP
        } else {
            x + item_width + rhythm::TABS_GAP
        };
    }
}

impl Configure {
    /// Write the raw tab's text. The text is the file: it is parsed, and only
    /// a document that parses is written. Anything that does not is refused
    /// with the reason, and the file on disk is left alone.
    fn commit_raw(&mut self, root: &PathBuf, lang: Lang) {
        match serde_json::from_str::<serde_json::Value>(&self.config.raw) {
            Ok(value) => {
                self.config.file = value;
                match self.config.save(root, lang) {
                    Ok(()) => {
                        self.toast = Some((i18n::t(lang, "config.saved").to_string(), false));
                        // The other tabs are now stale, so the whole editor is
                        // read again from the file that was just written.
                        self.config.loaded = false;
                        self.config.raw_loaded = false;
                    }
                    Err(message) => {
                        self.toast = Some((
                            i18n::t_args(lang, "toast.error", &[("msg", &message)]),
                            true,
                        ));
                    }
                }
            }
            Err(error) => {
                let message = format!("{}", error);
                self.toast = Some((
                    i18n::t_args(lang, "toast.error", &[("msg", &message)]),
                    true,
                ));
            }
        }
    }

    /// Write the editor's tabs back to osler.config.json and say so.
    fn commit(&mut self, root: &PathBuf, lang: Lang) {
        match self.config.save(root, lang) {
            Ok(()) => {
                self.toast = Some((i18n::t(lang, "config.saved").to_string(), false));
            }
            Err(message) => {
                self.toast = Some((
                    i18n::t_args(lang, "toast.error", &[("msg", &message)]),
                    true,
                ));
            }
        }
    }

    /// `.config-wizard-strip`: a dot, what the wizard still owes the file, the
    /// file's own version, and the way to finish it. An admin who cannot see
    /// that settings are still at their starting values will trust them.
    fn setup_strip(&mut self, ui: &mut egui::Ui, lang: Lang, theme: Theme) {
        let done = self
            .config
            .file
            .pointer("/wizard/completedAt")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|at| !at.is_empty());
        let schema = self
            .config
            .file
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(1);
        let palette = theme.palette();
        let width = ui.available_width();
        egui::Frame::NONE
            .fill(palette.surface_2)
            .stroke(egui::Stroke::new(1.0, palette.border))
            .corner_radius(metrics::RADIUS_SM)
            .inner_margin(egui::Margin::symmetric(12, 8))
            .show(ui, |ui| {
                ui.set_width((width - 26.0).max(220.0));
                row_ui(ui, lang, 20.0, |ui| {
                    let (dot, _) = ui.allocate_exact_size(Vec2::splat(8.0), Sense::hover());
                    ui.painter().circle_filled(
                        dot.center(),
                        4.0,
                        if done {
                            palette.success
                        } else {
                            palette.accent
                        },
                    );
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(if done {
                            i18n::t(lang, "config.wizard.done")
                        } else {
                            i18n::t(lang, "config.wizard.pendingPlain")
                        })
                        .text_size(12.0)
                        .color(theme.muted()),
                    );
                    ui.add_space(8.0);
                    ui.add(
                        Label::new(i18n::t_args(
                            lang,
                            "config.wizard.schema",
                            &[("version", &schema.to_string())],
                        ))
                        .text_size(12.0)
                        .color(theme.muted()),
                    );
                    if !done {
                        ui.add_space(12.0);
                        if crate::screens::content::button_for(
                            ui,
                            theme,
                            i18n::t(lang, "config.wizard.finish"),
                        ) {
                            self.open_wizard = true;
                        }
                    }
                });
            });
    }

    /// The config editor: its own bar of eight tabs, and the first tab built.
    fn config_tab(
        &mut self,
        ui: &mut egui::Ui,
        lang: Lang,
        theme: Theme,
        ctx: &Arc<osler_core::Ctx>,
    ) {
        if !self.config.loaded {
            self.config.load(ctx);
        }
        let Some(root) = ctx.root() else {
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "project.notPicked"))
                        .font(TextRole::Subheadline)
                        .color(theme.muted()),
                );
            });
            return;
        };
        if !self.config.file.is_object() {
            card(ui, lang, theme, |ui| {
                ui.add(
                    Label::new(i18n::t(lang, "config.title"))
                        .text_size(18.0)
                        .color(theme.muted()),
                );
            });
            return;
        }

        // The page's editor carries its own title above its own tabs: "Configure"
        // is the window's, this one is the editor's.
        ui.add(
            Label::new(i18n::t(lang, "config.title"))
                .text_size(20.0)
                .color(theme.text()),
        );
        ui.add_space(4.0);
        ui.add(
            Label::new(i18n::t(lang, "config.subtitle"))
                .text_size(12.5)
                .color(theme.muted()),
        );
        ui.add_space(12.0);

        let mut picked = None;
        inner_bar(ui, lang, theme, self.config.inner, &mut picked);
        if let Some(tab) = picked {
            self.config.inner = tab;
        }
        if self.config.inner == InnerTab::Raw && !self.config.raw_loaded {
            self.config.raw = serde_json::to_string_pretty(&self.config.file)
                .unwrap_or_else(|_| "{}".to_string());
            self.config.raw_initial = self.config.raw.clone();
            self.config.raw_loaded = true;
        }
        ui.add_space(rhythm::TABS_TO_CARD);
        self.setup_strip(ui, lang, theme);
        ui.add_space(rhythm::TABS_TO_CARD);

        match self.config.inner {
            InnerTab::Site => {
                let save = false;
                card(ui, lang, theme, |ui| {
                    ui.add(Label::new(i18n::t(lang, "config.tab.site")).text_size(18.0));
                    ui.add_space(10.0);
                    let keys = [
                        ("config.site.name", "config.site.nameHelp"),
                        ("config.site.shortName", "config.site.shortNameHelp"),
                        ("config.site.tagline", "config.site.taglineHelp"),
                        ("config.site.githubRepo", "config.site.githubRepoHelp"),
                        ("config.site.organisation", "config.site.organisationHelp"),
                        ("config.site.supportEmail", "config.site.supportEmailHelp"),
                        ("config.site.url", "config.site.urlHelp"),
                    ];
                    for (index, (label, help)) in keys.iter().enumerate() {
                        field(ui, lang, theme, label, help, &mut self.config.site[index]);
                        if index + 1 < keys.len() {
                            // `.field { margin-bottom: 0.875rem }`
                            ui.add_space(14.0);
                        }
                    }
                });
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Engines => {
                let save = false;
                {
                    let engines = &mut self.config.engines;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.engines")).text_size(18.0));
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.engines.desc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(16.0);
                        for (index, row) in engines.iter_mut().enumerate() {
                            if index > 0 {
                                ui.add_space(12.0);
                            }
                            engine_card(ui, lang, theme, row);
                        }
                    });
                }
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Cloud => {
                let save = false;
                {
                    let cloud = &mut self.config.cloud;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.cloud")).text_size(18.0));
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.cloud.desc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(16.0);
                        switch_row(ui, lang, theme, "config.cloud.enabled", &mut cloud.enabled);
                        ui.add_space(16.0);
                        field(
                            ui,
                            lang,
                            theme,
                            "config.cloud.apiUrl",
                            "config.cloud.apiUrlHint",
                            &mut cloud.api_url,
                        );
                        ui.add_space(12.0);
                        field(
                            ui,
                            lang,
                            theme,
                            "config.cloud.turnstile",
                            "config.cloud.turnstileHint",
                            &mut cloud.turnstile,
                        );
                        ui.add_space(16.0);
                        section_label(ui, lang, theme, "config.cloud.sync");
                        let gap = 12.0;
                        let cell = ((ui.available_width() - gap * 2.0) / 3.0).max(80.0);
                        row_ui(ui, lang, 54.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            for (index, key) in [
                                "config.cloud.syncQbank",
                                "config.cloud.syncFlashcards",
                                "config.cloud.syncContent",
                            ]
                            .iter()
                            .enumerate()
                            {
                                // The reference labels the cell and puts the
                                // switch under the label, as every other
                                // labelled cell in the editor does.
                                ui.allocate_ui_with_layout(
                                    Vec2::new(cell, 54.0),
                                    column(lang),
                                    |ui| {
                                        // Three equal columns, as the
                                        // reference's grid-3: the cell keeps
                                        // its width whatever the label says.
                                        ui.set_min_width(cell);
                                        ui.add(
                                            Label::new(i18n::t(lang, key))
                                                .text_size(12.0)
                                                .color(theme.muted()),
                                        );
                                        ui.add_space(6.0);
                                        switch(ui, theme, &mut cloud.sync[index]);
                                    },
                                );
                            }
                        });
                    });
                }
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Email => {
                let save = false;
                {
                    let email = &mut self.config.email;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.email")).text_size(18.0));
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.email.desc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(16.0);
                        switch_row(ui, lang, theme, "config.email.enabled", &mut email.enabled);
                        ui.add_space(16.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.email.relayHint"))
                                .text_size(12.0)
                                .color(theme.muted()),
                        );
                    });
                }
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Raw => {
                let save = false;
                {
                    let palette = theme.palette();
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.raw")).text_size(18.0));
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.raw.desc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(12.0);
                        let invalid =
                            serde_json::from_str::<serde_json::Value>(&self.config.raw).is_err();
                        let border = if invalid {
                            palette.danger
                        } else {
                            palette.border_strong
                        };
                        egui::Frame::NONE
                            .fill(palette.surface_2)
                            .stroke(Stroke::new(1.0, border))
                            .corner_radius(metrics::RADIUS_SM)
                            .inner_margin(egui::Margin::symmetric(12, 10))
                            .show(ui, |ui| {
                                if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                                    let ppp = ui.ctx().pixels_per_point();
                                    let rect = ui.available_rect_before_wrap();
                                    eprintln!(
                                        "OSLER_RECT raw px={:.0},{:.0} ppp={ppp}",
                                        (rect.left() + rect.width() / 2.0) * ppp,
                                        (rect.top() + 40.0) * ppp
                                    );
                                }
                                // The reference's textarea is 480px tall and
                                // scrolls inside itself; a multiline editor
                                // left to size itself would grow to the whole
                                // document and push Save off the window.
                                egui::ScrollArea::vertical()
                                    .max_height(480.0)
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        ui.add(
                                            egui::TextEdit::multiline(&mut self.config.raw)
                                                .frame(egui::Frame::NONE)
                                                .text_color(theme.text())
                                                .desired_rows(24)
                                                .desired_width(ui.available_width())
                                                .font(egui::FontId::monospace(12.0)),
                                        );
                                    });
                            });
                    });
                }
                if save {
                    self.commit_raw(&root, lang);
                }
            }
            InnerTab::Curriculum => {
                let save = false;
                let mut open = self.config.open_select.clone();
                let mut add_course = false;
                let mut course_actions: Vec<(usize, CourseAction)> = Vec::new();
                {
                    let c = &mut self.config.curriculum;
                    let has_tree = c.has_tree;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.curriculum")).text_size(18.0));
                        ui.add_space(8.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.curriculum.desc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(6.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.curriculum.uidHint"))
                                .text_size(12.0)
                                .color(theme.dim()),
                        );
                        ui.add_space(12.0);
                        if has_tree {
                            note(
                                ui,
                                lang,
                                theme,
                                i18n::t(lang, "config.curriculum.treeNotice"),
                            );
                            ui.add_space(12.0);
                        }
                        let visible: Vec<usize> = (0..c.courses.len())
                            .filter(|index| !c.courses[*index].deleted)
                            .collect();
                        if visible.is_empty() {
                            note(
                                ui,
                                lang,
                                theme,
                                i18n::t(lang, "config.curriculum.noCourses"),
                            );
                        }
                        for (position, index) in visible.iter().enumerate() {
                            if position > 0 {
                                ui.add_space(12.0);
                            }
                            let action = course_tile(
                                ui,
                                lang,
                                theme,
                                &mut c.courses[*index],
                                *index,
                                &mut open,
                            );
                            course_actions.push((*index, action));
                        }
                        ui.add_space(12.0);
                        let label = format!("+ {}", i18n::t(lang, "config.curriculum.addCourse"));
                        if secondary_button_for(ui, theme, &label) {
                            add_course = true;
                        }
                    });
                }
                self.config.open_select = open;
                for (index, action) in course_actions {
                    if action.delete {
                        self.config.curriculum.courses[index].deleted = true;
                    }
                    if action.add_lecture {
                        let lectures = self.config.curriculum.courses[index].lectures.len();
                        self.config.curriculum.courses[index]
                            .lectures
                            .push(LectureRow::added(index, lectures));
                    }
                    if let Some(lecture) = action.delete_lecture {
                        self.config.curriculum.courses[index].lectures[lecture].deleted = true;
                    }
                    if let Some((lecture, link)) = action.delete_link {
                        self.config.curriculum.courses[index].lectures[lecture]
                            .links
                            .remove(link);
                    }
                    if let Some((lecture, todo)) = action.delete_todo {
                        self.config.curriculum.courses[index].lectures[lecture]
                            .todos
                            .remove(todo);
                    }
                    if let Some(lecture) = action.add_link {
                        self.config.curriculum.courses[index].lectures[lecture]
                            .links
                            .push(LinkRow::added());
                    }
                    if let Some(lecture) = action.add_todo {
                        self.config.curriculum.courses[index].lectures[lecture]
                            .todos
                            .push(TodoRow {
                                original: None,
                                text: String::new(),
                                was_text: String::new(),
                            });
                    }
                }
                if add_course {
                    let number = self.config.curriculum.courses.len() + 1;
                    self.config
                        .curriculum
                        .courses
                        .push(CourseRow::added(number));
                }
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Themes => {
                let save = false;
                let mut open = self.config.open_select.clone();
                let mut add = false;
                let mut remove: Option<usize> = None;
                {
                    let t = &mut self.config.themes;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.themes")).text_size(18.0));
                        ui.add_space(12.0);

                        cell_label(ui, lang, theme, "config.themes.default");
                        let mut options: Vec<(String, String)> = vec![
                            (
                                "dark".to_string(),
                                i18n::t(lang, "config.themeDark").to_string(),
                            ),
                            (
                                "light".to_string(),
                                i18n::t(lang, "config.themeLight").to_string(),
                            ),
                        ];
                        for row in t.rows.iter().filter(|row| !row.deleted) {
                            options.push((row.id.clone(), row.name.clone()));
                        }
                        let borrowed: Vec<(&str, &str)> = options
                            .iter()
                            .map(|(value, label)| (value.as_str(), label.as_str()))
                            .collect();
                        select(
                            ui,
                            lang,
                            theme,
                            "default",
                            &mut open,
                            &mut t.default,
                            &borrowed,
                        );

                        ui.add_space(16.0);
                        section_label(ui, lang, theme, "config.themes.custom");
                        ui.add(
                            Label::new(i18n::t(lang, "config.themes.customDesc"))
                                .text_size(13.0)
                                .color(theme.muted()),
                        );
                        ui.add_space(12.0);

                        let visible: Vec<usize> = (0..t.rows.len())
                            .filter(|index| !t.rows[*index].deleted)
                            .collect();
                        if visible.is_empty() {
                            note(ui, lang, theme, i18n::t(lang, "config.themes.noCustom"));
                        }
                        for (position, index) in visible.iter().enumerate() {
                            if position > 0 {
                                ui.add_space(12.0);
                            }
                            if theme_tile(ui, lang, theme, &mut t.rows[*index], *index, &mut open) {
                                remove = Some(*index);
                            }
                        }
                        ui.add_space(12.0);
                        let label = format!("+ {}", i18n::t(lang, "config.themes.add"));
                        if secondary_button_for(ui, theme, &label) {
                            add = true;
                        }
                    });
                }
                self.config.open_select = open;
                if add {
                    let number = self.config.themes.rows.len() + 1;
                    self.config.themes.rows.push(ThemeRow::added(number));
                }
                if let Some(index) = remove {
                    self.config.themes.rows[index].deleted = true;
                }
                if save {
                    self.commit(&root, lang);
                }
            }
            InnerTab::Defaults => {
                let save = false;
                let mut open = self.config.open_select.clone();
                {
                    let d = &mut self.config.defaults;
                    card(ui, lang, theme, |ui| {
                        ui.add(Label::new(i18n::t(lang, "config.tab.defaults")).text_size(18.0));
                        ui.add_space(12.0);

                        cell_label(ui, lang, theme, "config.defaults.view");
                        let views: Vec<(&'static str, &'static str)> = [
                            "dashboard",
                            "learn",
                            "library",
                            "qbank",
                            "flashcards",
                            "osce",
                            "videos",
                            "profile",
                            "settings",
                        ]
                        .iter()
                        .map(|v| (*v, *v))
                        .collect();
                        select(ui, lang, theme, "view", &mut open, &mut d.view, &views);
                        ui.add_space(16.0);

                        let gap = 16.0;
                        let cell = ((ui.available_width() - gap) / 2.0).max(80.0);
                        row_ui(ui, lang, 58.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.uiLang");
                                select(
                                    ui,
                                    lang,
                                    theme,
                                    "ui",
                                    &mut open,
                                    &mut d.ui,
                                    &[("en", "English"), ("ar", "العربية")],
                                );
                            });
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.contentFilter");
                                select(
                                    ui,
                                    lang,
                                    theme,
                                    "content",
                                    &mut open,
                                    &mut d.content,
                                    &[("all", "all"), ("en", "en"), ("ar", "ar")],
                                );
                            });
                        });

                        ui.add_space(16.0);
                        section_label(ui, lang, theme, "config.defaults.quiz");
                        row_ui(ui, lang, 58.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.quizCount");
                                input_box(ui, theme, &mut d.quiz_count, cell);
                            });
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.quizSecPerQ");
                                input_box(ui, theme, &mut d.quiz_secs, cell);
                            });
                        });
                        ui.add_space(12.0);
                        row_ui(ui, lang, 54.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 54.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.quizTutor");
                                switch(ui, theme, &mut d.quiz_tutor);
                            });
                            ui.allocate_ui_with_layout(Vec2::new(cell, 54.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.quizShuffle");
                                switch(ui, theme, &mut d.quiz_shuffle);
                            });
                        });

                        ui.add_space(16.0);
                        section_label(ui, lang, theme, "config.defaults.ai");
                        row_ui(ui, lang, 58.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.aiModel");
                                input_box(ui, theme, &mut d.ai_model, cell);
                            });
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.aiTemp");
                                input_box(ui, theme, &mut d.ai_temp, cell);
                            });
                        });
                        ui.add_space(12.0);
                        row_ui(ui, lang, 54.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 54.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.aiEnabled");
                                switch(ui, theme, &mut d.ai_enabled);
                            });
                        });

                        ui.add_space(16.0);
                        section_label(ui, lang, theme, "config.defaults.sync");
                        row_ui(ui, lang, 58.0, |ui| {
                            ui.spacing_mut().item_spacing.x = gap;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.syncMethod");
                                select(
                                    ui,
                                    lang,
                                    theme,
                                    "method",
                                    &mut open,
                                    &mut d.sync_method,
                                    &[("network", "network"), ("qr", "qr"), ("file", "file")],
                                );
                            });
                            ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, "config.defaults.syncRoom");
                                input_box(ui, theme, &mut d.sync_room, cell);
                            });
                        });
                    });
                }
                self.config.open_select = open;
                if save {
                    self.commit(&root, lang);
                }
            }
            other => {
                let _ = other;
                card(ui, lang, theme, |ui| {
                    ui.add(
                        Label::new(i18n::t(lang, "configure.configPending"))
                            .font(TextRole::Subheadline)
                            .color(theme.muted()),
                    );
                });
            }
        }

        // The save bar, one for the whole editor as in the reference: a ghost
        // Undo that re-reads the file and drops the edits, and a primary Save
        // that does nothing until something changed and says so with a star.
        ui.add_space(16.0);
        let dirty = self.config.dirty();
        let mut undo = false;
        let mut save = false;
        save_bar(ui, lang, theme, dirty, &mut undo, &mut save);
        if undo {
            self.config.loaded = false;
            self.config.raw_loaded = false;
            self.toast = Some((i18n::t(lang, "config.resetDone").to_string(), false));
        }
        if save {
            if self.config.inner == InnerTab::Raw {
                self.commit_raw(&root, lang);
            } else {
                self.commit(&root, lang);
            }
        }
    }
}

/// The foot of the config editor: `--border` rule, the ghost Undo and the
/// primary Save, both at the end of the line. Save is disabled until `dirty`.
fn save_bar(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    dirty: bool,
    undo: &mut bool,
    save: &mut bool,
) {
    let palette = theme.palette();
    let width = ui.available_width();
    let (bar, _) = ui.allocate_exact_size(Vec2::new(width, 57.0), Sense::hover());
    ui.painter().rect_filled(
        Rect::from_min_size(pos2(bar.left(), bar.top()), Vec2::new(bar.width(), 1.0)),
        0.0,
        palette.border,
    );
    let rtl = lang.rtl();
    let mut cursor = if rtl { bar.left() } else { bar.right() };
    // Save first in paint order at the end of the line, Undo before it.
    let save_label = if dirty {
        format!("{} *", i18n::t(lang, "config.save"))
    } else {
        i18n::t(lang, "config.save").to_string()
    };
    let save_width = 96.0;
    let save_rect = Rect::from_min_size(
        pos2(
            if rtl { cursor } else { cursor - save_width },
            bar.top() + 17.0,
        ),
        Vec2::new(save_width, 34.0),
    );
    let response = ui.interact(
        save_rect,
        ui.scope_id().with("config-save"),
        if dirty {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    let fill = if dirty {
        palette.primary
    } else {
        palette.surface_2
    };
    let text_color = if dirty {
        palette.primary_foreground
    } else {
        theme.dim()
    };
    ui.painter().rect(
        save_rect,
        metrics::RADIUS_SM,
        fill,
        Stroke::new(
            1.0,
            if dirty {
                palette.primary
            } else {
                palette.border
            },
        ),
        StrokeKind::Inside,
    );
    let galley = crate::text::galley(ui, save_label, egui::FontId::proportional(13.0), text_color);
    ui.painter()
        .galley(save_rect.center() - galley.size() / 2.0, galley, text_color);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT save-bar dirty={dirty} px={:.0},{:.0} ppp={ppp}",
            save_rect.center().x * ppp,
            save_rect.center().y * ppp
        );
    }
    if response.clicked() && dirty {
        *save = true;
    }
    cursor = if rtl {
        save_rect.right() + 8.0
    } else {
        save_rect.left() - 8.0
    };
    let undo_label = i18n::t(lang, "config.reset");
    let galley = crate::text::galley(
        ui,
        undo_label.to_string(),
        egui::FontId::proportional(13.0),
        theme.muted(),
    );
    let undo_width = galley.size().x + 24.0;
    let undo_rect = Rect::from_min_size(
        pos2(
            if rtl { cursor } else { cursor - undo_width },
            bar.top() + 17.0,
        ),
        Vec2::new(undo_width, 34.0),
    );
    let response = ui.interact(undo_rect, ui.scope_id().with("config-undo"), Sense::click());
    let color = if response.hovered() {
        theme.text()
    } else {
        theme.muted()
    };
    ui.painter()
        .galley(undo_rect.center() - galley.size() / 2.0, galley, color);
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT undo-bar px={:.0},{:.0} ppp={ppp}",
            undo_rect.center().x * ppp,
            undo_rect.center().y * ppp
        );
    }
    if response.clicked() {
        *undo = true;
    }
}

impl ConfigEditor {
    /// Write the eight engine entries. A key the user did not touch is left
    /// exactly as the file had it, including its absence, so an untouched save
    /// rewrites nothing. A cleared override is removed, which is what the
    /// reference does when it sets the field to undefined.
    fn save_engines(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("engines")
            .map(|e| e.is_object())
            .unwrap_or(false)
        {
            self.file["engines"] = serde_json::json!({});
        }
        let Some(engines) = self.file["engines"].as_object_mut() else {
            return Ok(());
        };
        for row in self.engines.iter() {
            let entry = engines
                .entry(row.id.to_string())
                .or_insert_with(|| serde_json::json!({}));
            if !entry.is_object() {
                // A bare boolean is the old shape; the reference turns it into
                // an object that keeps the same switch position.
                let on = entry.as_bool().unwrap_or(true);
                *entry = serde_json::json!({ "enabled": on });
            }
            let Some(map) = entry.as_object_mut() else {
                continue;
            };
            if row.enabled != row.was_enabled {
                map.insert("enabled".to_string(), serde_json::Value::Bool(row.enabled));
            }
            for (index, field) in ["label", "singular", "color", "icon"].iter().enumerate() {
                let now = row.overrides[index].trim();
                if now == row.were[index] {
                    continue;
                }
                if now.is_empty() {
                    map.remove(*field);
                } else {
                    map.insert(
                        (*field).to_string(),
                        serde_json::Value::String(now.to_string()),
                    );
                }
            }
        }
        Ok(())
    }

    fn save_cloud(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("cloud")
            .map(|c| c.is_object())
            .unwrap_or(false)
        {
            // The reference fills the section from the schema when a file
            // predates it, and then saves it, so this window does the same.
            self.file["cloud"] = serde_json::json!({});
        }
        let Some(map) = self.file["cloud"].as_object_mut() else {
            return Ok(());
        };
        if self.cloud.enabled != self.cloud.was_enabled {
            map.insert(
                "enabled".to_string(),
                serde_json::Value::Bool(self.cloud.enabled),
            );
        }
        for (field, now, was) in [
            ("apiUrl", &self.cloud.api_url, &self.cloud.was_api_url),
            (
                "turnstileSiteKey",
                &self.cloud.turnstile,
                &self.cloud.was_turnstile,
            ),
        ] {
            let now = now.trim();
            if now == was {
                continue;
            }
            map.insert(
                field.to_string(),
                serde_json::Value::String(now.to_string()),
            );
        }
        for (index, field) in ["syncQbank", "syncFlashcards", "syncContent"]
            .iter()
            .enumerate()
        {
            if self.cloud.sync[index] != self.cloud.was_sync[index] {
                map.insert(
                    (*field).to_string(),
                    serde_json::Value::Bool(self.cloud.sync[index]),
                );
            }
        }
        Ok(())
    }

    /// Write the starting points. A section the file does not carry is created
    /// first, the way the reference fills it from the schema; inside it, only
    /// the fields that changed are written.
    fn save_defaults(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("defaults")
            .map(|d| d.is_object())
            .unwrap_or(false)
        {
            self.file["defaults"] = serde_json::json!({});
        }
        let now = &self.defaults;
        let view = now.view.clone();
        let was_view = now.was_view.clone();
        let ui = now.ui.clone();
        let was_ui = now.was_ui.clone();
        let content = now.content.clone();
        let was_content = now.was_content.clone();
        let model = now.ai_model.clone();
        let was_model = now.was_ai_model.clone();
        let method = now.sync_method.clone();
        let was_method = now.was_sync_method.clone();
        let room = now.sync_room.clone();
        let was_room = now.was_sync_room.clone();
        for section in ["language", "quiz", "ai", "sync"] {
            if !self.file["defaults"]
                .get(section)
                .map(|s| s.is_object())
                .unwrap_or(false)
            {
                self.file["defaults"][section] = serde_json::json!({});
            }
        }
        let defaults = self.file["defaults"].as_object_mut().unwrap();
        put_str(defaults, "view", &view, &was_view);
        if let Some(map) = defaults.get_mut("language").and_then(|s| s.as_object_mut()) {
            put_str(map, "ui", &ui, &was_ui);
            put_str(map, "content", &content, &was_content);
        }
        if let Some(map) = defaults.get_mut("ai").and_then(|s| s.as_object_mut()) {
            put_str(map, "model", &model, &was_model);
        }
        if let Some(map) = defaults.get_mut("sync").and_then(|s| s.as_object_mut()) {
            put_str(map, "method", &method, &was_method);
            put_str(map, "defaultRoom", &room, &was_room);
        }
        if let Some(map) = defaults.get_mut("quiz").and_then(|s| s.as_object_mut()) {
            put_num(map, "questionCount", &now.quiz_count, now.was_quiz_count);
            put_num(map, "secondsPerQuestion", &now.quiz_secs, now.was_quiz_secs);
            put_flag(map, "tutorMode", now.quiz_tutor, now.was_quiz_tutor);
            put_flag(map, "shuffle", now.quiz_shuffle, now.was_quiz_shuffle);
        }
        if let Some(map) = defaults.get_mut("ai").and_then(|s| s.as_object_mut()) {
            put_num(map, "temperature", &now.ai_temp, now.was_ai_temp);
            put_flag(map, "enabled", now.ai_enabled, now.was_ai_enabled);
        }
        Ok(())
    }

    /// Write the look: the default theme, and the custom palettes. A palette
    /// keeps every key the file gave it; only the fields this tab shows are
    /// touched, and only when they changed.
    fn save_themes(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("themes")
            .map(|t| t.is_object())
            .unwrap_or(false)
        {
            self.file["themes"] = serde_json::json!({});
        }
        let now = &self.themes;
        let default = now.default.clone();
        let was_default = now.was_default.clone();
        let mut custom: Vec<serde_json::Value> = Vec::new();
        for row in now.rows.iter() {
            if row.deleted {
                continue;
            }
            let mut map = row.original.clone().unwrap_or_default();
            for (key, now, was) in [
                ("id", &row.id, &row.was_id),
                ("name", &row.name, &row.was_name),
                ("variant", &row.variant, &row.was_variant),
            ] {
                if now != was {
                    map.insert(key.to_string(), serde_json::Value::String(now.clone()));
                }
            }
            for (index, key) in [
                "primary",
                "background",
                "foreground",
                "accent",
                "border",
                "destructive",
            ]
            .iter()
            .enumerate()
            {
                let value = row.colors[index].trim();
                if value == row.was_colors[index] {
                    continue;
                }
                if value.is_empty() {
                    map.remove(*key);
                } else {
                    map.insert(
                        (*key).to_string(),
                        serde_json::Value::String(value.to_string()),
                    );
                }
            }
            custom.push(serde_json::Value::Object(map));
        }
        if let Some(themes) = self.file["themes"].as_object_mut() {
            if was_default.as_deref() != Some(default.as_str()) {
                themes.insert("default".to_string(), serde_json::Value::String(default));
            }
            themes.insert("custom".to_string(), serde_json::Value::Array(custom));
        }
        Ok(())
    }

    /// Write the course plan. Everything the editor does not show (the nested
    /// tree, the tracks, any key a course or lecture carries) is kept: each
    /// object starts from the one the file gave and is changed in place.
    fn save_curriculum(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("curriculum")
            .map(|c| c.is_object())
            .unwrap_or(false)
        {
            self.file["curriculum"] = serde_json::json!({});
        }
        let mut courses: Vec<serde_json::Value> = Vec::new();
        for course in self.curriculum.courses.iter().filter(|c| !c.deleted) {
            let mut map = course.original.clone().unwrap_or_default();
            if course.original.is_none() {
                // What the reference's Add course pushes, keys and all.
                map.insert(
                    "id".to_string(),
                    serde_json::Value::String(course.id.clone()),
                );
                map.insert(
                    "name".to_string(),
                    serde_json::Value::String(course.name.clone()),
                );
            }
            for (key, now, was) in [
                ("id", &course.id, &course.was_id),
                ("name", &course.name, &course.was_name),
            ] {
                if now != was {
                    map.insert(key.to_string(), serde_json::Value::String(now.clone()));
                }
            }
            let mut lectures: Vec<serde_json::Value> = Vec::new();
            for lecture in course.lectures.iter().filter(|l| !l.deleted) {
                let mut lec = lecture.original.clone().unwrap_or_default();
                if lecture.original.is_none() {
                    lec.insert(
                        "id".to_string(),
                        serde_json::Value::String(lecture.id.clone()),
                    );
                    lec.insert(
                        "name".to_string(),
                        serde_json::Value::String(lecture.name.clone()),
                    );
                }
                for (key, now, was) in [
                    ("id", &lecture.id, &lecture.was_id),
                    ("name", &lecture.name, &lecture.was_name),
                ] {
                    if now != was {
                        lec.insert(key.to_string(), serde_json::Value::String(now.clone()));
                    }
                }
                for (key, now, was) in [
                    ("subject", &lecture.subject, &lecture.was_subject),
                    ("date", &lecture.date, &lecture.was_date),
                ] {
                    let value = now.trim();
                    if value == was {
                        continue;
                    }
                    if value.is_empty() {
                        lec.remove(key);
                    } else {
                        lec.insert(
                            (*key).to_string(),
                            serde_json::Value::String(value.to_string()),
                        );
                    }
                }
                let mut links: Vec<serde_json::Value> = Vec::new();
                for link in lecture.links.iter() {
                    let mut l = link.original.clone().unwrap_or_default();
                    if link.original.is_none() {
                        // The reference pushes kind, the address field and the
                        // title, empty strings included.
                        l.insert(
                            "kind".to_string(),
                            serde_json::Value::String(link.kind.clone()),
                        );
                        let key = if link.kind == "external" {
                            "url"
                        } else {
                            "uid"
                        };
                        let value = if link.kind == "external" {
                            link.url.clone()
                        } else {
                            link.uid.clone()
                        };
                        l.insert(key.to_string(), serde_json::Value::String(value));
                        l.insert(
                            "title".to_string(),
                            serde_json::Value::String(link.title.clone()),
                        );
                    }
                    if link.kind != link.was_kind {
                        l.insert(
                            "kind".to_string(),
                            serde_json::Value::String(link.kind.clone()),
                        );
                    }
                    if link.kind == "external" {
                        if link.url != link.was_url {
                            l.insert(
                                "url".to_string(),
                                serde_json::Value::String(link.url.clone()),
                            );
                        }
                    } else if link.uid != link.was_uid {
                        l.insert(
                            "uid".to_string(),
                            serde_json::Value::String(link.uid.clone()),
                        );
                    }
                    if link.title != link.was_title {
                        if link.title.is_empty() {
                            l.remove("title");
                        } else {
                            l.insert(
                                "title".to_string(),
                                serde_json::Value::String(link.title.clone()),
                            );
                        }
                    }
                    links.push(serde_json::Value::Object(l));
                }
                let todos: Vec<serde_json::Value> = lecture
                    .todos
                    .iter()
                    .map(|todo| {
                        let mut t = todo.original.clone().unwrap_or_default();
                        if todo.original.is_none() {
                            t.insert(
                                "text".to_string(),
                                serde_json::Value::String(todo.text.clone()),
                            );
                        }
                        if todo.text != todo.was_text {
                            t.insert(
                                "text".to_string(),
                                serde_json::Value::String(todo.text.clone()),
                            );
                        }
                        serde_json::Value::Object(t)
                    })
                    .collect();
                lec.insert("links".to_string(), serde_json::Value::Array(links));
                lec.insert("todos".to_string(), serde_json::Value::Array(todos));
                lectures.push(serde_json::Value::Object(lec));
            }
            map.insert("lectures".to_string(), serde_json::Value::Array(lectures));
            courses.push(serde_json::Value::Object(map));
        }
        if let Some(curriculum) = self.file["curriculum"].as_object_mut() {
            curriculum.insert("courses".to_string(), serde_json::Value::Array(courses));
        }
        Ok(())
    }

    fn save_email(&mut self, lang: Lang) -> Result<(), String> {
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if self.email.absent {
            self.file["email"] = serde_json::json!({ "enabled": self.email.enabled });
            self.email.absent = false;
            self.email.was_enabled = self.email.enabled;
            return Ok(());
        }
        if let Some(map) = self.file["email"].as_object_mut() {
            if self.email.enabled != self.email.was_enabled {
                map.insert(
                    "enabled".to_string(),
                    serde_json::Value::Bool(self.email.enabled),
                );
                self.email.was_enabled = self.email.enabled;
            }
        }
        Ok(())
    }

    fn path(root: &std::path::Path) -> PathBuf {
        root.join("public").join("osler.config.json")
    }

    fn load(&mut self, ctx: &osler_core::Ctx) {
        self.loaded = true;
        let Some(root) = ctx.root() else { return };
        let text = std::fs::read_to_string(Self::path(&root)).unwrap_or_default();
        self.file = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        let site = self.file.get("site");
        let take = |field: &str| {
            site.and_then(|site| site.get(field))
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string()
        };
        self.site = [
            take("name"),
            take("shortName"),
            take("tagline"),
            take("githubRepo"),
            take("organisation"),
            take("supportEmail"),
            take("url"),
        ];
        self.was_site = self.site.clone();
        self.load_engines();
        self.load_cloud();
        self.load_email();
        self.load_defaults();
        self.load_themes();
        self.load_curriculum();
    }

    /// Whether anything on any tab differs from what the file holds. The
    /// reference's Save is disabled until this is true, and reads "Save *".
    fn dirty(&self) -> bool {
        if self.site != self.was_site {
            return true;
        }
        for row in &self.engines {
            if row.enabled != row.was_enabled || row.overrides != row.were {
                return true;
            }
        }
        let c = &self.cloud;
        if c.enabled != c.was_enabled
            || c.api_url != c.was_api_url
            || c.turnstile != c.was_turnstile
            || c.sync != c.was_sync
        {
            return true;
        }
        if !self.email.absent && self.email.enabled != self.email.was_enabled {
            return true;
        }
        let d = &self.defaults;
        if d.view != d.was_view.clone().unwrap_or(d.view.clone())
            || d.ui != d.was_ui.clone().unwrap_or(d.ui.clone())
            || d.content != d.was_content.clone().unwrap_or(d.content.clone())
            || d.ai_model != d.was_ai_model.clone().unwrap_or(d.ai_model.clone())
            || d.sync_method != d.was_sync_method.clone().unwrap_or(d.sync_method.clone())
            || d.sync_room != d.was_sync_room.clone().unwrap_or(d.sync_room.clone())
        {
            return true;
        }
        if Some(d.quiz_tutor) != d.was_quiz_tutor && d.was_quiz_tutor.is_some() {
            return true;
        }
        if Some(d.quiz_shuffle) != d.was_quiz_shuffle && d.was_quiz_shuffle.is_some() {
            return true;
        }
        if Some(d.ai_enabled) != d.was_ai_enabled && d.was_ai_enabled.is_some() {
            return true;
        }
        let t = &self.themes;
        if t.was_default.as_deref() != Some(t.default.as_str()) {
            return true;
        }
        for row in &t.rows {
            if row.deleted || row.original.is_none() {
                return true;
            }
            if row.id != row.was_id
                || row.name != row.was_name
                || row.variant != row.was_variant
                || row.colors != row.was_colors
            {
                return true;
            }
        }
        for course in &self.curriculum.courses {
            if course.deleted || course.original.is_none() {
                return true;
            }
            if course.id != course.was_id || course.name != course.was_name {
                return true;
            }
            for lecture in &course.lectures {
                if lecture.deleted || lecture.original.is_none() {
                    return true;
                }
                if lecture.id != lecture.was_id
                    || lecture.name != lecture.was_name
                    || lecture.subject != lecture.was_subject
                    || lecture.date != lecture.was_date
                {
                    return true;
                }
                for link in &lecture.links {
                    if link.original.is_none()
                        || link.kind != link.was_kind
                        || link.uid != link.was_uid
                        || link.url != link.was_url
                        || link.title != link.was_title
                    {
                        return true;
                    }
                }
                for todo in &lecture.todos {
                    if todo.original.is_none() || todo.text != todo.was_text {
                        return true;
                    }
                }
            }
        }
        self.raw_loaded && self.raw != self.raw_initial
    }

    fn load_curriculum(&mut self) {
        let curriculum = self.file.get("curriculum");
        let mut state = CurriculumState::default();
        state.has_tree = curriculum
            .and_then(|c| c.get("tree"))
            .and_then(|t| t.as_array())
            .map(|tree| !tree.is_empty())
            .unwrap_or(false);
        if let Some(courses) = curriculum
            .and_then(|c| c.get("courses"))
            .and_then(|c| c.as_array())
        {
            state.courses = courses.iter().map(CourseRow::from_value).collect();
        }
        self.curriculum = state;
    }

    fn load_themes(&mut self) {
        let themes = self.file.get("themes");
        let mut state = ThemesState::default();
        if let Some(default) = themes
            .and_then(|t| t.get("default"))
            .and_then(|v| v.as_str())
        {
            state.default = default.to_string();
            state.was_default = Some(default.to_string());
        }
        if let Some(custom) = themes
            .and_then(|t| t.get("custom"))
            .and_then(|v| v.as_array())
        {
            state.rows = custom.iter().map(ThemeRow::from_value).collect();
        }
        self.themes = state;
    }

    fn load_defaults(&mut self) {
        let d = self.file.get("defaults");
        let text = |section: &str, field: &str| -> Option<String> {
            d.and_then(|d| d.get(section))
                .and_then(|s| s.get(field))
                .and_then(|v| v.as_str())
                .map(|v| v.to_string())
        };
        let number = |section: &str, field: &str| -> Option<f64> {
            d.and_then(|d| d.get(section))
                .and_then(|s| s.get(field))
                .and_then(|v| v.as_f64())
        };
        let flag = |section: &str, field: &str| -> Option<bool> {
            d.and_then(|d| d.get(section))
                .and_then(|s| s.get(field))
                .and_then(|v| v.as_bool())
        };
        let mut state = DefaultsState::default();
        if let Some(view) = d.and_then(|d| d.get("view")).and_then(|v| v.as_str()) {
            state.view = view.to_string();
            state.was_view = Some(view.to_string());
        }
        if let Some(v) = text("language", "ui") {
            state.ui = v.clone();
            state.was_ui = Some(v);
        }
        if let Some(v) = text("language", "content") {
            state.content = v.clone();
            state.was_content = Some(v);
        }
        if let Some(n) = number("quiz", "questionCount") {
            state.quiz_count = plain_number(n);
            state.was_quiz_count = Some(n);
        }
        if let Some(n) = number("quiz", "secondsPerQuestion") {
            state.quiz_secs = plain_number(n);
            state.was_quiz_secs = Some(n);
        }
        if let Some(b) = flag("quiz", "tutorMode") {
            state.quiz_tutor = b;
            state.was_quiz_tutor = Some(b);
        }
        if let Some(b) = flag("quiz", "shuffle") {
            state.quiz_shuffle = b;
            state.was_quiz_shuffle = Some(b);
        }
        if let Some(v) = text("ai", "model") {
            state.ai_model = v.clone();
            state.was_ai_model = Some(v);
        }
        if let Some(b) = flag("ai", "enabled") {
            state.ai_enabled = b;
            state.was_ai_enabled = Some(b);
        }
        if let Some(n) = number("ai", "temperature") {
            state.ai_temp = plain_number(n);
            state.was_ai_temp = Some(n);
        }
        if let Some(v) = text("sync", "method") {
            state.sync_method = v.clone();
            state.was_sync_method = Some(v);
        }
        if let Some(v) = text("sync", "defaultRoom") {
            state.sync_room = v.clone();
            state.was_sync_room = Some(v);
        }
        self.defaults = state;
    }

    /// The eight engine entries. A missing entry, or one the file stores as a
    /// bare boolean, reads the way the reference reads it: on unless it says
    /// otherwise.
    fn load_engines(&mut self) {
        let engines = self.file.get("engines");
        for row in self.engines.iter_mut() {
            let entry = engines.and_then(|engines| engines.get(row.id));
            row.enabled = match entry {
                Some(serde_json::Value::Bool(on)) => *on,
                Some(serde_json::Value::Object(map)) => map
                    .get("enabled")
                    .and_then(|on| on.as_bool())
                    .unwrap_or(true),
                _ => true,
            };
            row.was_enabled = row.enabled;
            for (index, field) in ["label", "singular", "color", "icon"].iter().enumerate() {
                let value = entry
                    .and_then(|entry| entry.get(*field))
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string();
                row.overrides[index] = value.clone();
                row.were[index] = value;
            }
        }
    }

    fn load_cloud(&mut self) {
        let cloud = self.file.get("cloud");
        let get = |field: &str| {
            cloud
                .and_then(|cloud| cloud.get(field))
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string()
        };
        let on = |field: &str, fallback: bool| {
            cloud
                .and_then(|cloud| cloud.get(field))
                .and_then(|value| value.as_bool())
                .unwrap_or(fallback)
        };
        self.cloud = CloudState {
            enabled: on("enabled", false),
            was_enabled: on("enabled", false),
            api_url: get("apiUrl"),
            was_api_url: get("apiUrl"),
            turnstile: get("turnstileSiteKey"),
            was_turnstile: get("turnstileSiteKey"),
            sync: [
                on("syncQbank", true),
                on("syncFlashcards", true),
                on("syncContent", true),
            ],
            was_sync: [
                on("syncQbank", true),
                on("syncFlashcards", true),
                on("syncContent", true),
            ],
        };
    }

    fn load_email(&mut self) {
        let email = self.file.get("email");
        let enabled = email
            .and_then(|email| email.get("enabled"))
            .and_then(|value| value.as_bool())
            .unwrap_or(true);
        self.email = EmailState {
            enabled,
            was_enabled: enabled,
            absent: email.is_none(),
        };
    }

    /// Write the file back, keeping every key this window does not show.
    fn save(&mut self, root: &std::path::Path, lang: Lang) -> Result<(), String> {
        let fields = [
            "name",
            "shortName",
            "tagline",
            "githubRepo",
            "organisation",
            "supportEmail",
            "url",
        ];
        if !self.file.is_object() {
            return Err(i18n::t(lang, "config.title").to_string());
        }
        if !self
            .file
            .get("site")
            .map(|site| site.is_object())
            .unwrap_or(false)
        {
            self.file["site"] = serde_json::json!({});
        }
        if let Some(map) = self.file["site"].as_object_mut() {
            for (index, field) in fields.iter().enumerate() {
                // An empty field is written as an empty string, not deleted:
                // the file keeps every key it had, in the order it had them.
                let value = self.site[index].trim().to_string();
                map.insert((*field).to_string(), serde_json::Value::String(value));
            }
        }
        self.save_engines(lang)?;
        self.save_cloud(lang)?;
        self.save_email(lang)?;
        self.save_defaults(lang)?;
        self.save_themes(lang)?;
        self.save_curriculum(lang)?;
        let pretty = serde_json::to_string_pretty(&self.file).map_err(|e| e.to_string())?;
        std::fs::write(Self::path(root), format!("{pretty}\n")).map_err(|e| e.to_string())?;
        // Read back what was just written, so every section's "what the file
        // held" matches the file. Without this a second save would compare
        // against the state from load time and skip the write.
        let text = std::fs::read_to_string(Self::path(root)).unwrap_or_default();
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
            self.file = value;
        }
        self.load_engines();
        self.load_cloud();
        self.load_email();
        self.load_defaults();
        self.load_themes();
        self.load_curriculum();
        Ok(())
    }
}

/// The editor's inner bar: eight underlined labels, the active one in the
/// primary colour with a 2px rule under it.
fn inner_bar(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    active: InnerTab,
    picked: &mut Option<InnerTab>,
) {
    let palette = theme.palette();
    let font = egui::FontId::proportional(13.0);
    let height = 34.0;
    let width = ui.available_width();
    let (bar, _) = ui.allocate_exact_size(Vec2::new(width, height), Sense::hover());
    let rtl = lang.rtl();
    let mut x = if rtl { bar.right() } else { bar.left() };
    for (index, tab) in InnerTab::ORDER.iter().enumerate() {
        let text = i18n::t(lang, tab.label_key());
        let measured = crate::text::galley(ui, text.to_string(), font.clone(), theme.muted());
        let item_width = measured.size().x + 24.0;
        let rect = Rect::from_min_size(
            pos2(if rtl { x - item_width } else { x }, bar.top()),
            Vec2::new(item_width, height),
        );
        let response = ui.interact(
            rect,
            ui.scope_id().with(("config-inner-tab", index)),
            Sense::click(),
        );
        let is_active = *tab == active;
        let color = if is_active {
            palette.primary
        } else if response.hovered() {
            theme.text()
        } else {
            theme.muted()
        };
        let galley = crate::text::galley(ui, text.to_string(), font.clone(), color);
        ui.painter().galley(
            pos2(
                rect.center().x - galley.size().x / 2.0,
                rect.center().y - galley.size().y / 2.0,
            ),
            galley,
            color,
        );
        if is_active {
            let rule = Rect::from_min_size(
                pos2(rect.left(), rect.bottom() - 2.0),
                Vec2::new(rect.width(), 2.0),
            );
            ui.painter().rect_filled(rule, 0.0, palette.primary);
        }
        if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
            let ppp = ui.ctx().pixels_per_point();
            eprintln!(
                "OSLER_RECT inner label={:?} px={:.0},{:.0} ppp={ppp}",
                text,
                rect.center().x * ppp,
                rect.center().y * ppp,
            );
        }
        if response.clicked() {
            *picked = Some(*tab);
        }
        x = if rtl { x - item_width } else { x + item_width };
    }
    let line = Rect::from_min_size(
        pos2(bar.left(), bar.bottom() - 1.0),
        Vec2::new(bar.width(), 1.0),
    );
    ui.painter().rect_filled(line, 0.0, theme.border());
}

/// A number as the reference prints it: 60, not 60.0.
fn plain_number(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn put_str(
    map: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    now: &str,
    was: &Option<String>,
) {
    if was.as_deref() == Some(now) {
        return;
    }
    map.insert(key.to_string(), serde_json::Value::String(now.to_string()));
}

/// A number field the reader may leave unreadable: the file keeps its value
/// rather than taking a zero.
fn put_num(
    map: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    text: &str,
    was: Option<f64>,
) {
    let Ok(now) = text.trim().parse::<f64>() else {
        return;
    };
    if was == Some(now) {
        return;
    }
    if let Some(number) = serde_json::Number::from_f64(now) {
        map.insert(key.to_string(), serde_json::Value::Number(number));
    }
}

fn put_flag(
    map: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    now: bool,
    was: Option<bool>,
) {
    if was == Some(now) {
        return;
    }
    map.insert(key.to_string(), serde_json::Value::Bool(now));
}

/// One labelled field: the label, the input, and the line that says what it
/// feeds and what happens when it is left empty.
fn field(ui: &mut egui::Ui, lang: Lang, theme: Theme, label: &str, help: &str, value: &mut String) {
    ui.add(
        Label::new(i18n::t(lang, label))
            .text_size(13.0)
            .color(theme.muted()),
    );
    ui.add_space(6.0);
    input_box(ui, theme, value, ui.available_width());
    // `.hint { margin-top: 0.375rem }`
    ui.add_space(6.0);
    ui.add(
        Label::new(i18n::t(lang, help))
            .text_size(11.0)
            .color(theme.dim()),
    );
}

/// The input itself: `--surface-2`, a strong border, 6/12 padding, 13px text.
/// Its width is the box, not the text: the box fills what it is given.
pub(crate) fn input_box(ui: &mut egui::Ui, theme: Theme, value: &mut String, width: f32) {
    let palette = theme.palette();
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        let rect = ui.available_rect_before_wrap();
        eprintln!(
            "OSLER_RECT input text={:?} px={:.0},{:.0} ppp={ppp}",
            value.as_str(),
            (rect.left() + width / 2.0) * ppp,
            (rect.top() + 16.0) * ppp,
        );
    }
    egui::Frame::NONE
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0, palette.border_strong))
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.add_sized(
                [(width - 26.0).max(24.0), 20.0],
                egui::TextEdit::singleline(value)
                    .frame(egui::Frame::NONE)
                    .text_color(theme.text())
                    .font(egui::FontId::proportional(13.0)),
            );
        });
}

/// The reference's switch: a 40x22 pill, --primary when on and --border when
/// off, with an 18px white dot inset 2px that sits at the end when on.
fn switch(ui: &mut egui::Ui, theme: Theme, on: &mut bool) -> bool {
    let palette = theme.palette();
    let (rect, response) = ui.allocate_exact_size(Vec2::new(40.0, 22.0), Sense::click());
    let fill = if *on { palette.primary } else { theme.border() };
    ui.painter().rect_filled(rect, 11.0, fill);
    let dot_x = if *on {
        rect.left() + 2.0 + 18.0
    } else {
        rect.left() + 2.0
    };
    ui.painter().circle_filled(
        pos2(dot_x + 9.0, rect.center().y),
        9.0,
        egui::Color32::WHITE,
    );
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT switch id={:?} px={:.0},{:.0} ppp={ppp}",
            ui.next_auto_id(),
            rect.center().x * ppp,
            rect.center().y * ppp,
        );
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if response.clicked() {
        *on = !*on;
        return true;
    }
    false
}

/// The small label over a control inside a grid cell.
pub(crate) fn cell_label(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str) {
    ui.add(
        Label::new(i18n::t(lang, key))
            .text_size(13.0)
            .color(theme.muted()),
    );
    ui.add_space(6.0);
}

/// A dropdown, the reference's `select.input`: closed it is the input box with
/// the current value at the start and a chevron at the end; open, it lists the
/// options under the box. `open` holds the key of the dropdown that is open, so
/// only one is ever open.
pub(crate) fn select(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    key: &str,
    open: &mut Option<String>,
    value: &mut String,
    options: &[(&str, &str)],
) -> bool {
    let palette = theme.palette();
    let width = ui.available_width();
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 32.0), Sense::click());
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        palette.surface_2,
        Stroke::new(1.0, palette.border_strong),
        StrokeKind::Inside,
    );
    let rtl = lang.rtl();
    let shown = options
        .iter()
        .find(|(option, _)| option == value)
        .map(|(_, label)| *label)
        .unwrap_or(value.as_str());
    let galley = crate::text::galley(
        ui,
        shown.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let text_x = if rtl {
        rect.right() - 12.0 - galley.size().x
    } else {
        rect.left() + 12.0
    };
    ui.painter().galley(
        pos2(text_x, rect.center().y - galley.size().y / 2.0),
        galley,
        theme.text(),
    );
    let chevron_x = if rtl {
        rect.left() + 14.0
    } else {
        rect.right() - 14.0
    };
    let stroke = Stroke::new(1.5, theme.muted());
    ui.painter().line_segment(
        [
            pos2(chevron_x - 4.0, rect.center().y - 2.0),
            pos2(chevron_x, rect.center().y + 2.0),
        ],
        stroke,
    );
    ui.painter().line_segment(
        [
            pos2(chevron_x, rect.center().y + 2.0),
            pos2(chevron_x + 4.0, rect.center().y - 2.0),
        ],
        stroke,
    );
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT select key={key} px={:.0},{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp,
        );
    }
    if response.clicked() {
        *open = if open.as_deref() == Some(key) {
            None
        } else {
            Some(key.to_string())
        };
    }
    let mut changed = false;
    if open.as_deref() == Some(key) {
        let height = options.len() as f32 * 26.0 + 12.0;
        egui::Area::new(ui.scope_id().with(("config-select", key)))
            .order(egui::Order::Foreground)
            .fixed_pos(pos2(rect.left(), rect.bottom() + 4.0))
            .show(ui.ctx(), |ui| {
                egui::Frame::NONE
                    .fill(theme.surface())
                    .stroke(Stroke::new(1.0, palette.border_strong))
                    .corner_radius(metrics::RADIUS_SM)
                    .inner_margin(egui::Margin::symmetric(6, 6))
                    .show(ui, |ui| {
                        ui.set_min_size(Vec2::new(rect.width() - 12.0, height));
                        for (option, label) in options {
                            let selected = option == value;
                            let (row, response) = ui.allocate_exact_size(
                                Vec2::new(rect.width() - 14.0, 26.0),
                                Sense::click(),
                            );
                            if selected {
                                ui.painter().rect_filled(
                                    row,
                                    metrics::RADIUS_SM,
                                    palette.primary_dim,
                                );
                            }
                            let color = if selected {
                                palette.primary
                            } else {
                                theme.text()
                            };
                            let galley = crate::text::galley(
                                ui,
                                label.to_string(),
                                egui::FontId::proportional(13.0),
                                color,
                            );
                            let x = if rtl {
                                row.right() - 6.0 - galley.size().x
                            } else {
                                row.left() + 6.0
                            };
                            ui.painter().galley(
                                pos2(x, row.center().y - galley.size().y / 2.0),
                                galley,
                                color,
                            );
                            if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                                let ppp = ui.ctx().pixels_per_point();
                                eprintln!(
                                    "OSLER_RECT select-option value={option} px={:.0},{:.0} ppp={ppp}",
                                    row.center().x * ppp,
                                    row.center().y * ppp,
                                );
                            }
                            if response.hovered() {
                                ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                            }
                            if response.clicked() {
                                *value = (*option).to_string();
                                changed = true;
                            }
                        }
                    });
            });
        if changed {
            *open = None;
        } else if ui.ctx().input(|i| i.pointer.any_click()) && !response.clicked() {
            // A click anywhere else closes the list.
            *open = None;
        }
    }
    changed
}

/// One custom theme: its swatch, name and variant on a line with Delete at the
/// end, then the nine fields in three columns of three. Returns true when
/// Delete was clicked.
fn theme_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    row: &mut ThemeRow,
    index: usize,
    open: &mut Option<String>,
) -> bool {
    let palette = theme.palette();
    let mut deleted = false;
    egui::Frame::NONE
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(14, 14))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), |ui| {
                let rtl = lang.rtl();
                let width = ui.available_width();
                let (bar, _) = ui.allocate_exact_size(Vec2::new(width, 22.0), Sense::hover());
                let swatch = Rect::from_min_size(
                    pos2(
                        if rtl { bar.right() - 16.0 } else { bar.left() },
                        bar.center().y - 8.0,
                    ),
                    Vec2::splat(16.0),
                );
                let swatch_fill = parse_oklch(&row.colors[0]).unwrap_or(palette.primary);
                ui.painter().rect(
                    swatch,
                    4.0,
                    swatch_fill,
                    Stroke::new(1.0, theme.border()),
                    StrokeKind::Inside,
                );
                let name_x = if rtl {
                    swatch.left() - 8.0
                } else {
                    swatch.right() + 8.0
                };
                let name = crate::text::galley(
                    ui,
                    row.name.clone(),
                    egui::FontId::proportional(13.0),
                    theme.text(),
                );
                let name_pos = if rtl {
                    pos2(name_x - name.size().x, bar.center().y - name.size().y / 2.0)
                } else {
                    pos2(name_x, bar.center().y - name.size().y / 2.0)
                };
                ui.painter().galley(name_pos, name.clone(), theme.text());

                // The delete button sits at the end of the line.
                let delete_text = crate::text::galley(
                    ui,
                    i18n::t(lang, "common.delete").to_string(),
                    egui::FontId::proportional(13.0),
                    palette.danger,
                );
                let delete_width = delete_text.size().x + 16.0;
                let delete_rect = Rect::from_min_size(
                    pos2(
                        if rtl {
                            bar.left()
                        } else {
                            bar.right() - delete_width
                        },
                        bar.top(),
                    ),
                    Vec2::new(delete_width, 22.0),
                );
                ui.painter().galley(
                    pos2(
                        delete_rect.center().x - delete_text.size().x / 2.0,
                        delete_rect.center().y - delete_text.size().y / 2.0,
                    ),
                    delete_text,
                    palette.danger,
                );
                let response = ui.interact(
                    delete_rect,
                    ui.scope_id().with(("theme-delete", index)),
                    Sense::click(),
                );
                if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                    let ppp = ui.ctx().pixels_per_point();
                    eprintln!(
                        "OSLER_RECT theme-delete index={index} px={:.0},{:.0} ppp={ppp}",
                        delete_rect.center().x * ppp,
                        delete_rect.center().y * ppp,
                    );
                }
                if response.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if response.clicked() {
                    deleted = true;
                }

                // variant · id, small and muted, just before the delete button.
                // The reference prints this line in caps, with letter spacing
                // the font cannot take here; the caps it can.
                let meta_text = format!("{} · {}", row.variant, row.id).to_uppercase();
                let meta = crate::text::galley(
                    ui,
                    meta_text,
                    egui::FontId::proportional(11.0),
                    theme.muted(),
                );
                let meta_x = if rtl {
                    delete_rect.right() + 12.0
                } else {
                    delete_rect.left() - 12.0 - meta.size().x
                };
                ui.painter().galley(
                    pos2(meta_x, bar.center().y - meta.size().y / 2.0),
                    meta,
                    theme.muted(),
                );

                ui.add_space(12.0);
                let gap = 12.0;
                let cell = ((ui.available_width() - gap * 2.0) / 3.0).max(70.0);
                let labels = [
                    "config.themes.field.primary",
                    "config.themes.field.background",
                    "config.themes.field.foreground",
                    "config.themes.field.accent",
                    "config.themes.field.border",
                    "config.themes.field.destructive",
                ];
                // Row one: id, name, variant.
                row_ui(ui, lang, 52.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "ID");
                        input_box(ui, theme, &mut row.id, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.themes.field.name");
                        input_box(ui, theme, &mut row.name, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.themes.field.variant");
                        let key = format!("variant-{index}");
                        select(
                            ui,
                            lang,
                            theme,
                            &key,
                            open,
                            &mut row.variant,
                            &[("dark", "dark"), ("light", "light")],
                        );
                    });
                });
                ui.add_space(10.0);
                for (line, keys) in labels.chunks(3).enumerate() {
                    if line > 0 {
                        ui.add_space(10.0);
                    }
                    let base = line * 3;
                    row_ui(ui, lang, 52.0, |ui| {
                        ui.spacing_mut().item_spacing.x = gap;
                        for (offset, key) in keys.iter().enumerate() {
                            let index_in_colors = base + offset;
                            ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                                ui.set_min_width(cell);
                                cell_label(ui, lang, theme, key);
                                input_box(ui, theme, &mut row.colors[index_in_colors], cell);
                            });
                        }
                    });
                }
            });
        });
    deleted
}

/// What one course's tile asked for, collected so the borrow of the course
/// ends before the editor changes it.
#[derive(Default)]
struct CourseAction {
    delete: bool,
    add_lecture: bool,
    delete_lecture: Option<usize>,
    delete_link: Option<(usize, usize)>,
    delete_todo: Option<(usize, usize)>,
    add_link: Option<usize>,
    add_todo: Option<usize>,
}

/// A small destructive × at the end of a line. Returns true when clicked.
fn small_delete(ui: &mut egui::Ui, theme: Theme, id: egui::Id) -> bool {
    let palette = theme.palette();
    let (rect, response) = ui.allocate_exact_size(Vec2::new(22.0, 22.0), Sense::click());
    let galley = crate::text::galley(
        ui,
        "×".to_string(),
        egui::FontId::proportional(15.0),
        palette.danger,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, palette.danger);
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT small-delete px={:.0},{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp
        );
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let _ = id;
    response.clicked()
}

/// A small button with a label, the reference's `btn btn-sm`: used for the
/// Add lecture / Add link / Add to-do lines inside a course.
fn small_button(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(12.0),
        theme.text(),
    );
    let size = Vec2::new(galley.size().x + 20.0, 26.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        palette.surface_3
    } else {
        palette.surface_2
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS_SM,
        fill,
        Stroke::new(1.0, palette.border_strong),
        StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, theme.text());
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT small-button label={label:?} px={:.0},{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp
        );
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    response.clicked()
}

/// One course: its id and name, then each lecture, then Add lecture.
fn course_tile(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    course: &mut CourseRow,
    index: usize,
    open: &mut Option<String>,
) -> CourseAction {
    let palette = theme.palette();
    let mut action = CourseAction::default();
    egui::Frame::NONE
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(14, 14))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), |ui| {
                let gap = 12.0;
                let cell = ((ui.available_width() - gap * 2.0) / 3.0).max(70.0);
                row_ui(ui, lang, 52.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.courseId");
                        input_box(ui, theme, &mut course.id, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.courseName");
                        input_box(ui, theme, &mut course.name, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        ui.add_space(18.0);
                        if secondary_button_for(ui, theme, i18n::t(lang, "common.delete")) {
                            action.delete = true;
                        }
                    });
                });

                ui.add_space(10.0);
                let lectures_label = format!(
                    "{} ({})",
                    i18n::t(lang, "config.curriculum.lectures"),
                    course.lectures.iter().filter(|l| !l.deleted).count()
                );
                ui.add(
                    Label::new(lectures_label)
                        .text_size(13.0)
                        .color(theme.muted()),
                );
                ui.add_space(8.0);
                let visible: Vec<usize> = (0..course.lectures.len())
                    .filter(|i| !course.lectures[*i].deleted)
                    .collect();
                for (position, lecture_index) in visible.iter().enumerate() {
                    if position > 0 {
                        ui.add_space(10.0);
                    }
                    let (delete, add_link, add_todo, delete_link, delete_todo) = lecture_box(
                        ui,
                        lang,
                        theme,
                        &mut course.lectures[*lecture_index],
                        index,
                        *lecture_index,
                        open,
                    );
                    if delete {
                        action.delete_lecture = Some(*lecture_index);
                    }
                    if add_link {
                        action.add_link = Some(*lecture_index);
                    }
                    if add_todo {
                        action.add_todo = Some(*lecture_index);
                    }
                    if let Some(link) = delete_link {
                        action.delete_link = Some((*lecture_index, link));
                    }
                    if let Some(todo) = delete_todo {
                        action.delete_todo = Some((*lecture_index, todo));
                    }
                }
                ui.add_space(10.0);
                let label = format!("+ {}", i18n::t(lang, "config.curriculum.addLecture"));
                if small_button(ui, theme, &label) {
                    action.add_lecture = true;
                }
            });
        });
    action
}

/// One lecture: its identity, its subject and date, then its links and to-dos.
#[allow(clippy::type_complexity)]
fn lecture_box(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    lecture: &mut LectureRow,
    course_index: usize,
    index: usize,
    open: &mut Option<String>,
) -> (bool, bool, bool, Option<usize>, Option<usize>) {
    let palette = theme.palette();
    let mut delete = false;
    let mut add_link = false;
    let mut add_todo = false;
    let mut delete_link = None;
    let mut delete_todo = None;
    egui::Frame::NONE
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), |ui| {
                let gap = 12.0;
                let cell = ((ui.available_width() - gap * 2.0) / 3.0).max(70.0);
                row_ui(ui, lang, 52.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.lectureId");
                        input_box(ui, theme, &mut lecture.id, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.lectureName");
                        input_box(ui, theme, &mut lecture.name, cell);
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        ui.add_space(18.0);
                        if secondary_button_for(ui, theme, i18n::t(lang, "common.delete")) {
                            delete = true;
                        }
                    });
                });
                ui.add_space(8.0);
                row_ui(ui, lang, 58.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.subject");
                        input_box(ui, theme, &mut lecture.subject, cell);
                        ui.add_space(2.0);
                        ui.add(
                            Label::new(i18n::t(lang, "config.curriculum.subjectHint"))
                                .text_size(11.0)
                                .color(theme.dim()),
                        );
                    });
                    ui.allocate_ui_with_layout(Vec2::new(cell, 58.0), column(lang), |ui| {
                        ui.set_min_width(cell);
                        cell_label(ui, lang, theme, "config.curriculum.date");
                        input_box(ui, theme, &mut lecture.date, cell);
                    });
                });

                ui.add_space(10.0);
                ui.add(
                    Label::new(i18n::t(lang, "config.curriculum.links"))
                        .text_size(13.0)
                        .color(theme.muted()),
                );
                ui.add_space(6.0);
                for (link_index, link) in lecture.links.iter_mut().enumerate() {
                    let kind_cell = 150.0_f32.min(cell);
                    let rest =
                        ((ui.available_width() - kind_cell - gap * 3.0 - 26.0) / 2.0).max(70.0);
                    let mut removed = false;
                    row_ui(ui, lang, 54.0, |ui| {
                        ui.spacing_mut().item_spacing.x = gap;
                        ui.allocate_ui_with_layout(
                            Vec2::new(kind_cell, 54.0),
                            column(lang),
                            |ui| {
                                ui.set_min_width(kind_cell);
                                cell_label(ui, lang, theme, "config.curriculum.linkKind");
                                let key = format!("link-{course_index}-{index}-{link_index}");
                                select(
                                    ui,
                                    lang,
                                    theme,
                                    &key,
                                    open,
                                    &mut link.kind,
                                    &[
                                        ("qbank", "QBank pack"),
                                        ("flashcard", "Flashcard deck"),
                                        ("osce", "OSCE station"),
                                        ("video", "Video"),
                                        ("library", "Library article"),
                                        ("external", "External URL"),
                                    ],
                                );
                            },
                        );
                        let external = link.kind == "external";
                        let (key, value) = if external {
                            ("config.curriculum.linkUrl", &mut link.url)
                        } else {
                            ("config.curriculum.linkUid", &mut link.uid)
                        };
                        ui.allocate_ui_with_layout(Vec2::new(rest, 54.0), column(lang), |ui| {
                            ui.set_min_width(rest);
                            cell_label(ui, lang, theme, key);
                            input_box(ui, theme, value, rest);
                        });
                        ui.allocate_ui_with_layout(Vec2::new(rest, 54.0), column(lang), |ui| {
                            ui.set_min_width(rest);
                            cell_label(ui, lang, theme, "config.curriculum.linkTitle");
                            input_box(ui, theme, &mut link.title, rest);
                        });
                        ui.allocate_ui_with_layout(Vec2::new(26.0, 54.0), column(lang), |ui| {
                            ui.add_space(18.0);
                            if small_delete(ui, theme, ui.scope_id().with(("link-del", link_index)))
                            {
                                removed = true;
                            }
                        });
                    });
                    if removed {
                        delete_link = Some(link_index);
                    }
                    ui.add_space(6.0);
                }
                let label = format!("+ {}", i18n::t(lang, "config.curriculum.addLink"));
                if small_button(ui, theme, &label) {
                    add_link = true;
                }

                ui.add_space(10.0);
                ui.add(
                    Label::new(i18n::t(lang, "config.curriculum.todos"))
                        .text_size(13.0)
                        .color(theme.muted()),
                );
                ui.add_space(6.0);
                let todo_width = (ui.available_width() - 34.0).max(80.0);
                for (todo_index, todo) in lecture.todos.iter_mut().enumerate() {
                    let mut removed = false;
                    row_ui(ui, lang, 54.0, |ui| {
                        ui.spacing_mut().item_spacing.x = gap;
                        ui.allocate_ui_with_layout(
                            Vec2::new(todo_width, 54.0),
                            column(lang),
                            |ui| {
                                ui.set_min_width(todo_width);
                                cell_label(ui, lang, theme, "config.curriculum.todoText");
                                input_box(ui, theme, &mut todo.text, todo_width);
                            },
                        );
                        ui.allocate_ui_with_layout(Vec2::new(26.0, 54.0), column(lang), |ui| {
                            ui.add_space(18.0);
                            if small_delete(ui, theme, ui.scope_id().with(("todo-del", todo_index)))
                            {
                                removed = true;
                            }
                        });
                    });
                    if removed {
                        delete_todo = Some(todo_index);
                    }
                    ui.add_space(6.0);
                }
                let label = format!("+ {}", i18n::t(lang, "config.curriculum.addTodo"));
                if small_button(ui, theme, &label) {
                    add_todo = true;
                }
            });
        });
    (delete, add_link, add_todo, delete_link, delete_todo)
}

/// The swatch's colour: an oklch() string turned into a pixel colour, so the
/// theme's own primary shows beside its name. Anything unreadable falls back to
/// the window's primary.
fn parse_oklch(text: &str) -> Option<egui::Color32> {
    let inner = text.trim().strip_prefix("oklch(")?.strip_suffix(')')?;
    let mut parts = inner.split_whitespace();
    let lightness: f32 = parts.next()?.parse().ok()?;
    let chroma: f32 = parts.next()?.parse().ok()?;
    let hue: f32 = parts.next()?.parse().ok()?;
    Some(crate::tokens::Oklch::new(lightness, chroma, hue).to_color32())
}

/// A checkbox and its sentence, on one line: the reference's
/// `<input type=checkbox>` with its label. Returns true when it flipped.
pub(crate) fn check_row(ui: &mut egui::Ui, theme: Theme, on: &mut bool, text: &str) -> bool {
    let palette = theme.palette();
    let (box_rect, response) = ui.allocate_exact_size(Vec2::new(16.0, 16.0), Sense::click());
    let fill = if *on {
        palette.primary
    } else {
        palette.surface_2
    };
    ui.painter().rect(
        box_rect,
        3.0,
        fill,
        Stroke::new(1.0, palette.border_strong),
        StrokeKind::Inside,
    );
    if *on {
        let galley = crate::text::galley(
            ui,
            "✓".to_string(),
            egui::FontId::proportional(11.0),
            palette.primary_foreground,
        );
        ui.painter().galley(
            box_rect.center() - galley.size() / 2.0,
            galley,
            palette.primary_foreground,
        );
    }
    ui.add_space(8.0);
    ui.add(Label::new(text).text_size(13.0).color(theme.text()));
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT check px={:.0},{:.0} ppp={ppp}",
            box_rect.center().x * ppp,
            box_rect.center().y * ppp
        );
    }
    if response.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    if response.clicked() {
        *on = !*on;
        return true;
    }
    false
}

/// A switch and its sentence, side by side: the switch at the start of the
/// line, the words after it.
fn switch_row(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str, on: &mut bool) {
    row_ui(ui, lang, 22.0, |ui| {
        switch(ui, theme, on);
        ui.add_space(8.0);
        ui.add(
            Label::new(i18n::t(lang, key))
                .text_size(14.0)
                .color(theme.text()),
        );
    });
}

/// One engine in the Features tab: its name and switch on one line, then the
/// four optional overrides in a grid of four, on `--surface-2`.
fn engine_card(ui: &mut egui::Ui, lang: Lang, theme: Theme, row: &mut EngineRow) {
    let palette = theme.palette();
    egui::Frame::NONE
        .fill(palette.surface_2)
        .stroke(Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(16, 16))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), |ui| {
                // Name at the start of the line, then the state and the switch
                // at the end, drawn into one measured row.
                let width = ui.available_width();
                let (bar, _) = ui.allocate_exact_size(Vec2::new(width, 22.0), Sense::hover());
                let rtl = lang.rtl();
                let name = crate::text::galley(
                    ui,
                    row.default_label.to_string(),
                    egui::FontId::proportional(14.0),
                    theme.text(),
                );
                let name_x = if rtl {
                    bar.right() - name.size().x
                } else {
                    bar.left()
                };
                ui.painter().galley(
                    pos2(name_x, bar.center().y - name.size().y / 2.0),
                    name,
                    theme.text(),
                );
                let switch_rect = Rect::from_min_size(
                    pos2(
                        if rtl { bar.left() } else { bar.right() - 40.0 },
                        bar.center().y - 11.0,
                    ),
                    Vec2::new(40.0, 22.0),
                );
                let state_color = if row.enabled {
                    palette.primary
                } else {
                    theme.muted()
                };
                let state_key = if row.enabled {
                    "config.engines.enabled"
                } else {
                    "config.engines.disabled"
                };
                let state = crate::text::galley(
                    ui,
                    i18n::t(lang, state_key).to_string(),
                    egui::FontId::proportional(12.0),
                    state_color,
                );
                let state_x = if rtl {
                    switch_rect.right() + 8.0
                } else {
                    switch_rect.left() - 8.0 - state.size().x
                };
                ui.painter().galley(
                    pos2(state_x, bar.center().y - state.size().y / 2.0),
                    state,
                    state_color,
                );
                let response = ui.interact(
                    switch_rect,
                    ui.scope_id().with(("config-engine-switch", row.id)),
                    Sense::click(),
                );
                let fill = if row.enabled {
                    palette.primary
                } else {
                    theme.border()
                };
                ui.painter().rect_filled(switch_rect, 11.0, fill);
                let dot_x = if row.enabled {
                    switch_rect.left() + 2.0 + 18.0
                } else {
                    switch_rect.left() + 2.0
                };
                ui.painter().circle_filled(
                    pos2(dot_x + 9.0, switch_rect.center().y),
                    9.0,
                    egui::Color32::WHITE,
                );
                if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
                    let ppp = ui.ctx().pixels_per_point();
                    eprintln!(
                        "OSLER_RECT engine-switch id={:?} px={:.0},{:.0} ppp={ppp}",
                        row.id,
                        switch_rect.center().x * ppp,
                        switch_rect.center().y * ppp,
                    );
                }
                if response.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if response.clicked() {
                    row.enabled = !row.enabled;
                }

                ui.add_space(12.0);
                let gap = 12.0;
                let cell = ((ui.available_width() - gap * 3.0) / 4.0).max(60.0);
                row_ui(ui, lang, 52.0, |ui| {
                    ui.spacing_mut().item_spacing.x = gap;
                    for (index, key) in [
                        "config.engines.overrideLabel",
                        "config.engines.overrideSingular",
                        "config.engines.overrideColor",
                        "config.engines.overrideIcon",
                    ]
                    .iter()
                    .enumerate()
                    {
                        ui.allocate_ui_with_layout(Vec2::new(cell, 52.0), column(lang), |ui| {
                            ui.add(
                                Label::new(i18n::t(lang, key))
                                    .text_size(12.0)
                                    .color(theme.muted()),
                            );
                            ui.add_space(4.0);
                            input_box(ui, theme, &mut row.overrides[index], cell);
                        });
                    }
                });
            });
        });
}

/// The language card's two options: `grid grid-2` capped at 480px, each a card
/// with a 36px mark and two lines, the current one outlined in the primary.
fn language_grid(ui: &mut egui::Ui, lang: Lang, theme: Theme) -> Option<Change> {
    let palette = theme.palette();
    let grid_width = ui.available_width().min(rhythm::LANG_GRID_MAX);
    let option_width = (grid_width - rhythm::GRID_GAP) / 2.0;
    let line_one = 14.0;
    let line_two = 12.0;
    let height = (rhythm::MARK.max(line_one + line_two + 6.0)) + rhythm::LANG_CARD_PAD * 2.0;

    let mut picked = None;
    row_ui(ui, lang, height, |ui| {
        ui.spacing_mut().item_spacing.x = rhythm::GRID_GAP;
        for (option, key, mark) in [
            (Lang::En, "settings.language.enName", "EN"),
            (Lang::Ar, "settings.language.arName", "ع"),
        ] {
            let active = lang == option;
            let (rect, response) =
                ui.allocate_exact_size(Vec2::new(option_width, height), Sense::click());
            let fill = if active {
                palette.primary_dim
            } else {
                theme.surface()
            };
            let stroke = if active {
                Stroke::new(2.0, palette.primary)
            } else {
                Stroke::new(1.0, theme.border())
            };
            ui.painter()
                .rect(rect, metrics::RADIUS_LG, fill, stroke, StrokeKind::Inside);

            let pad = rhythm::LANG_CARD_PAD;
            let mark_rect = Rect::from_min_size(
                pos2(
                    if lang.rtl() {
                        rect.right() - pad - rhythm::MARK
                    } else {
                        rect.left() + pad
                    },
                    rect.center().y - rhythm::MARK / 2.0,
                ),
                Vec2::splat(rhythm::MARK),
            );
            let mark_fill = if active {
                palette.primary
            } else {
                palette.surface_2
            };
            let mark_color = if active {
                palette.primary_foreground
            } else {
                theme.muted()
            };
            ui.painter().rect(
                mark_rect,
                metrics::RADIUS,
                mark_fill,
                Stroke::new(1.0, palette.primary.gamma_multiply(0.3)),
                StrokeKind::Inside,
            );
            let glyph = crate::text::galley(
                ui,
                mark.to_string(),
                egui::FontId::proportional(14.0),
                mark_color,
            );
            ui.painter()
                .galley(mark_rect.center() - glyph.size() / 2.0, glyph, mark_color);

            // The two lines start where the row starts, past the mark.
            let text_left = if lang.rtl() {
                rect.left() + pad
            } else {
                rect.left() + pad + rhythm::MARK + 12.0
            };
            let text_width = if lang.rtl() {
                rect.width() - pad * 2.0 - rhythm::MARK - 12.0
            } else {
                rect.width() - pad * 2.0 - rhythm::MARK - 12.0
            };
            let name = crate::text::galley(
                ui,
                i18n::t(lang, key).to_string(),
                egui::FontId::proportional(line_one),
                theme.text(),
            );
            let sub = crate::text::galley(
                ui,
                format!(
                    "{} · {}",
                    if option == Lang::Ar {
                        "العربية"
                    } else {
                        "English"
                    },
                    if option == Lang::Ar { "RTL" } else { "LTR" }
                ),
                egui::FontId::proportional(line_two),
                theme.muted(),
            );
            let name_x = if lang.rtl() {
                text_left + text_width - name.size().x
            } else {
                text_left
            };
            let sub_x = if lang.rtl() {
                text_left + text_width - sub.size().x
            } else {
                text_left
            };
            ui.painter().galley(
                pos2(name_x, rect.center().y - name.size().y - 2.0),
                name,
                theme.text(),
            );
            ui.painter()
                .galley(pos2(sub_x, rect.center().y + 2.0), sub, theme.muted());
            if response.clicked() && !active {
                picked = Some(Change::Lang(option));
            }
        }
    });
    picked
}

/// `.card`: the surface, a hairline border, and the stylesheet's padding.
pub(crate) fn card<R>(
    ui: &mut egui::Ui,
    lang: Lang,
    theme: Theme,
    add: impl FnOnce(&mut egui::Ui) -> R,
) -> R {
    egui::Frame::NONE
        .fill(theme.surface())
        .stroke(Stroke::new(1.0, theme.border()))
        .corner_radius(metrics::RADIUS_LG)
        .inner_margin(egui::Margin::symmetric(
            rhythm::CARD_PAD_X,
            rhythm::CARD_PAD,
        ))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            ui.with_layout(column(lang), add).inner
        })
        .inner
}

/// `.label`: 13px, 600, muted, and the body sits 6px under it.
pub(crate) fn section_label(ui: &mut egui::Ui, lang: Lang, theme: Theme, key: &str) {
    ui.add(
        Label::new(i18n::t(lang, key))
            .font(TextRole::Headline)
            .color(theme.muted()),
    );
    ui.add_space(rhythm::LABEL_TO_BODY);
}

/// Body copy inside a card: 14px, --text.
fn body(ui: &mut egui::Ui, _lang: Lang, theme: Theme, text: &str) {
    ui.add(Label::new(text).text_size(14.0).color(theme.text()));
}

/// The note strip inside the language card: --surface-2, 12px, muted.
fn note(ui: &mut egui::Ui, _lang: Lang, theme: Theme, text: &str) {
    let palette = theme.palette();
    egui::Frame::NONE
        .fill(palette.surface_2)
        .corner_radius(metrics::RADIUS_SM)
        .inner_margin(egui::Margin::symmetric(12, 12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width() - 2.0);
            // The stylesheet's note strip carries a "ℹ" glyph; this window's
            // font has none, so the strip is the sentence alone rather than a
            // box the reader has to ignore.
            ui.add(Label::new(text).text_size(12.0).color(theme.muted()));
        });
}

/// `.btn` without `btn-primary`: 13px, 8/14 padding, --surface-2, strong border.
pub(crate) fn secondary_button_for(ui: &mut egui::Ui, theme: Theme, label: &str) -> bool {
    let palette = theme.palette();
    let galley = crate::text::galley(
        ui,
        label.to_string(),
        egui::FontId::proportional(13.0),
        theme.text(),
    );
    let size = Vec2::new(galley.size().x + 28.0, galley.size().y + 16.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::click());
    let fill = if response.hovered() {
        palette.surface_3
    } else {
        palette.surface_2
    };
    ui.painter().rect(
        rect,
        metrics::RADIUS,
        fill,
        Stroke::new(1.0, palette.border_strong),
        StrokeKind::Inside,
    );
    ui.painter()
        .galley(rect.center() - galley.size() / 2.0, galley, theme.text());
    if std::env::var_os("OSLER_DEBUG_RECTS").is_some() {
        let ppp = ui.ctx().pixels_per_point();
        eprintln!(
            "OSLER_RECT secondary button label={label:?} px={:.0},{:.0} size={:.0}x{:.0} ppp={ppp}",
            rect.center().x * ppp,
            rect.center().y * ppp,
            rect.width() * ppp,
            rect.height() * ppp,
        );
    }
    response.clicked()
}

/// The project's git remote and branch, read from the folder itself.
fn git_facts(root: &PathBuf) -> (String, String) {
    let config = std::fs::read_to_string(root.join(".git").join("config")).unwrap_or_default();
    let remote = config
        .lines()
        .map(str::trim)
        .skip_while(|line| !line.starts_with("[remote \"origin\"]"))
        .skip(1)
        .take_while(|line| !line.starts_with('['))
        .find_map(|line| {
            line.strip_prefix("url = ")
                .map(|url| url.trim().to_string())
        })
        .unwrap_or_default();
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).unwrap_or_default();
    let branch = head
        .trim()
        .strip_prefix("ref: refs/heads/")
        .unwrap_or_default()
        .to_string();
    (remote, branch)
}

/// `grid grid-2`: the git remote and branch, each a small caption over a
/// monospace value.
fn meta_grid(ui: &mut egui::Ui, lang: Lang, theme: Theme, remote: &str, branch: &str) {
    let width = ui.available_width();
    let column_width = (width - rhythm::GRID_GAP) / 2.0;
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 34.0), Sense::hover());
    let painter = ui.painter();
    for (index, (key, value)) in [
        ("settings.project.gitRemote", remote),
        ("settings.project.gitBranch", branch),
    ]
    .iter()
    .enumerate()
    {
        let left = if lang.rtl() {
            rect.right() - index as f32 * (column_width + rhythm::GRID_GAP) - column_width
        } else {
            rect.left() + index as f32 * (column_width + rhythm::GRID_GAP)
        };
        let caption = crate::text::galley(
            ui,
            i18n::t(lang, key).to_string(),
            egui::FontId::proportional(11.0),
            theme.dim(),
        );
        let shown = if value.is_empty() {
            "—".to_string()
        } else {
            value.to_string()
        };
        let text = mono(ui, shown, 13.0, theme.text());
        let x = if lang.rtl() {
            left + column_width - caption.size().x
        } else {
            left
        };
        let text_x = if lang.rtl() {
            left + column_width - text.size().x
        } else {
            left
        };
        painter.galley(pos2(x, rect.top()), caption, theme.dim());
        painter.galley(pos2(text_x, rect.top() + 16.0), text, theme.text());
    }
    let _ = row(lang);
}

fn mono(ui: &egui::Ui, text: String, size: f32, color: egui::Color32) -> Arc<egui::Galley> {
    crate::text::galley(ui, text, egui::FontId::monospace(size), color)
}
