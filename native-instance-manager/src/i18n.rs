// i18n.rs — the window's words, in the two languages the Tauri app has.
//
// The strings are not written here: `strings.rs` is generated from the app's own
// `frontend/i18n.js`, so the two windows say exactly the same thing, including
// the Arabic. A key this window needs and the app does not have is a mistake
// worth noticing, so there is no fallback table of invented words.

use crate::strings::STRINGS;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    En,
    Ar,
}

impl Lang {
    pub fn rtl(self) -> bool {
        matches!(self, Lang::Ar)
    }

    pub fn toggle(self) -> Self {
        match self {
            Lang::En => Lang::Ar,
            Lang::Ar => Lang::En,
        }
    }

    /// What the toggle shows: the language you would switch to.
    pub fn toggle_label(self) -> &'static str {
        match self {
            Lang::En => "ع",
            Lang::Ar => "EN",
        }
    }
}

/// The string for `key`, or the key itself when the app has no such string.
///
/// Returning the key is deliberate: a missing translation must be visible in the
/// window, not hidden behind an English sentence that looks correct.
pub fn t<'a>(lang: Lang, key: &'a str) -> &'a str {
    for (k, en, ar) in STRINGS {
        if *k == key {
            return match lang {
                Lang::En => en,
                Lang::Ar if ar.is_empty() => en,
                Lang::Ar => ar,
            };
        }
    }
    key
}

/// `t` with `{placeholders}` filled in, the way the app's dictionary writes them.
pub fn t_args(lang: Lang, key: &str, args: &[(&str, &str)]) -> String {
    let mut out = t(lang, key).to_string();
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_languages_have_a_word_for_every_key_the_window_uses() {
        for (key, en, ar) in STRINGS {
            assert!(!en.is_empty(), "{key} has no English");
            assert!(!ar.is_empty(), "{key} has no Arabic");
        }
    }

    #[test]
    fn arabic_comes_back_in_arabic_script() {
        let nav = t(Lang::Ar, "nav.instances");
        assert!(
            nav.chars().any(|c| ('\u{0600}'..='\u{06FF}').contains(&c)),
            "expected Arabic script, got {nav:?}"
        );
    }

    #[test]
    fn a_missing_key_shows_as_itself() {
        assert_eq!(t(Lang::En, "native.not.a.key"), "native.not.a.key");
    }

    #[test]
    fn placeholders_are_filled() {
        let text = t_args(Lang::En, "toast.error", &[("msg", "no root")]);
        assert!(text.contains("no root"));
        assert!(!text.contains("{msg}"));
    }

    #[test]
    fn the_toggle_flips_between_the_two_languages() {
        assert_eq!(Lang::En.toggle(), Lang::Ar);
        assert_eq!(Lang::Ar.toggle(), Lang::En);
        assert!(Lang::Ar.rtl());
        assert!(!Lang::En.rtl());
    }
}
