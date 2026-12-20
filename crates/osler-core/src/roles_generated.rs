// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/roles.ts, the Worker's own role set.
// Regenerate with `npm run gen:roles`; `npm run audit:roles` fails when this
// file and the Worker's list disagree.
//
// Data only. `roles.rs` holds the predicates and the sentences.

/// Every role a `users.role` value may hold, lowest privilege first.
pub const ROLES: &[&str] = &["student", "content_admin", "admin"];

/// The admin namespace: roles that read across the whole instance.
pub const ADMIN_NAMESPACE_ROLES: &[&str] = &["content_admin", "admin"];
