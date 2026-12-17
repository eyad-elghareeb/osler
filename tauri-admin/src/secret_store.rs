//! Secrets at rest — now osler-core's, so both windows seal and read the same
//! files. Kept as a re-export so this app's call sites do not change.
//!
//! The reasoning that used to live here is in `osler_core::secret_store`: the
//! Credential Manager on Windows, the caller's own 0600 handling on Unix, and
//! the ordering rule that the secret is written before the marker.

pub use osler_core::secret_store::{forget, read, write};
