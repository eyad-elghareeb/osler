// error.rs — what a failure is in this crate.
//
// The Tauri app has always answered a command with `Result<_, String>`, and the
// frontend shows that sentence as it arrives. Two of those sentences are
// recognised by prefix and re-said in the window's language; the other 208 are
// shown in English inside an Arabic window today.
//
// So an error carries both halves:
//
//   • `message` is the sentence that exists today, byte for byte. The Tauri
//     adapter hands exactly this to the frontend, so nothing the shipped app
//     shows changes because of the extraction.
//   • `code` is a stable identifier the native app can look up in its own
//     dictionary. It starts as `"unknown"` for every sentence that came over
//     from the app, and gets filled in module by module, only where an Arabic
//     form is actually needed. No big-bang rewrite of 210 sentences.
//
// `From<String>` and `From<&str>` are what made the extraction mechanical: the
// moved code kept its `return Err("...".into())` shape untouched.

/// A failure with a sentence for the user and a code for the dictionary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OslerError {
    /// Stable identifier, never shown to anyone. `"unknown"` until a module
    /// gives its failures names.
    pub code: &'static str,
    /// The sentence the window shows. Must stay stable where the Tauri app
    /// already shows it.
    pub message: String,
}

impl OslerError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<String> for OslerError {
    fn from(message: String) -> Self {
        Self {
            code: "unknown",
            message,
        }
    }
}

impl From<&str> for OslerError {
    fn from(message: &str) -> Self {
        Self {
            code: "unknown",
            message: message.to_owned(),
        }
    }
}

impl std::fmt::Display for OslerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for OslerError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_string_keeps_its_sentence_and_gets_no_code_yet() {
        let err: OslerError = "Not a valid directory".into();
        assert_eq!(err.message, "Not a valid directory");
        assert_eq!(err.code, "unknown");
    }

    #[test]
    fn a_named_failure_keeps_both_halves() {
        let err = OslerError::new(
            "no-project",
            "No project root selected. Pick a folder first.",
        );
        assert_eq!(err.code, "no-project");
        assert_eq!(
            err.message,
            "No project root selected. Pick a folder first."
        );
    }

    #[test]
    fn display_is_the_sentence_so_format_strings_still_read_right() {
        let err: OslerError = "Path escapes project root: ../x".into();
        assert_eq!(format!("{err}"), "Path escapes project root: ../x");
    }
}
