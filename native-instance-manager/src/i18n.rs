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
        // A value dropped into an Arabic sentence is a path, a URL, a repo
        // slug, a version or a name, and the bidi algorithm will happily move
        // its punctuation to the other end of the line. A first-strong isolate
        // keeps the value in one piece: Latin inside it stays left to right,
        // Arabic inside it stays right to left.
        let value = if lang.rtl() {
            format!("\u{2068}{value}\u{2069}")
        } else {
            value.to_string()
        };
        out = out.replace(&format!("{{{name}}}"), &value);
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

    #[test]
    fn arabic_counts_take_the_form_the_number_asks_for() {
        let cases = [
            // Zero takes the bare singular: "0 سؤال", not "0 أسئلة".
            (0, "0 سؤال"),
            (1, "سؤال واحد"),
            (2, "سؤالان"),
            (3, "3 أسئلة"),
            (8, "8 أسئلة"),
            (10, "10 أسئلة"),
            (11, "11 سؤالًا"),
            (12, "12 سؤالًا"),
            (63, "63 عنصرًا"),
            (154, "154 عنصرًا"),
        ];
        for (n, want) in cases {
            let stem = if want.contains("عنصر") {
                "content.noun.item"
            } else {
                "content.noun.question"
            };
            assert_eq!(count(Lang::Ar, n, stem), want, "count {n}");
        }
        assert_eq!(count(Lang::Ar, 7, "content.noun.pack"), "7 حزم");
        assert_eq!(count(Lang::Ar, 5, "content.noun.type"), "5 أنواع");
        assert_eq!(count(Lang::Ar, 1, "common.noun.file"), "ملف واحد");
        assert_eq!(count(Lang::Ar, 2, "common.noun.file"), "ملفان");
        assert_eq!(count(Lang::Ar, 3, "common.noun.file"), "3 ملفات");
        assert_eq!(count(Lang::Ar, 11, "common.noun.file"), "11 ملفًا");
    }

    #[test]
    fn english_counts_only_need_one_and_the_rest() {
        assert_eq!(count(Lang::En, 1, "common.noun.file"), "1 file");
        assert_eq!(count(Lang::En, 0, "common.noun.file"), "0 files");
        assert_eq!(count(Lang::En, 3, "common.noun.file"), "3 files");
    }

    #[test]
    fn a_latin_value_in_an_arabic_sentence_is_isolated() {
        let ar = t_args(Lang::Ar, "instances.defaultRoot", &[("path", "/home/x/Osler Instances")]);
        assert!(ar.contains('\u{2068}'), "the value is opened with a first-strong isolate");
        assert!(ar.contains('\u{2069}'), "and closed again");
        let en = t_args(Lang::En, "instances.defaultRoot", &[("path", "/home/x/Osler Instances")]);
        assert!(!en.contains('\u{2068}'), "English needs no isolate");
    }
}

/// A count with its noun in the form Arabic asks for: `1` takes واحد after the
/// noun, `2` is the dual with no numeral, `3`–`10` take a plural, `11` and up go
/// back to a singular accusative. English only needs one and the rest.
///
/// The four forms live in the dictionary under `<stem>.one`, `.two`, `.few` and
/// `.many`, so the words stay where every other word is.
pub fn count(lang: Lang, n: u64, stem: &str) -> String {
    let form = |suffix: &str| -> String {
        let key = format!("{stem}.{suffix}");
        t(lang, &key).to_string()
    };
    match lang {
        Lang::En => {
            if n == 1 {
                format!("{} {}", n, form("one"))
            } else {
                format!("{} {}", n, form("many"))
            }
        }
        Lang::Ar => match n {
            1 => form("one"),
            2 => form("two"),
            // Zero takes the singular: "0 ملف", not "0 ملفات".
            0 => format!("{} {}", n, form("zero")),
            3..=10 => format!("{} {}", n, form("few")),
            _ => format!("{} {}", n, form("many")),
        },
    }

}

#[cfg(test)]
mod counted_nouns {
    use super::*;

    /// Zero takes the bare singular, so every counted noun needs that form;
    /// a missing one would print its own key on screen.
    #[test]
    fn every_counted_noun_has_a_zero_form() {
        let stems: Vec<String> = STRINGS
            .iter()
            .filter_map(|(k, _, _)| k.strip_suffix(".few").map(str::to_string))
            .collect();
        assert!(!stems.is_empty());
        for stem in stems {
            let zero = format!("{stem}.zero");
            assert!(
                STRINGS.iter().any(|(k, _, _)| *k == zero),
                "{zero} is missing: a count of zero would print the key"
            );
            assert_eq!(count(Lang::Ar, 0, &stem), format!("0 {}", t(Lang::Ar, &zero)));
        }
    }
}
