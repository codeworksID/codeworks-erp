//! Session token storage and lookup.
//!
//! Sessions are keyed by the window identity (`sender.id`). The renderer can
//! never set a binding itself: it sends credentials or a token and the main
//! side decides. Only the token hash is kept.

use std::collections::HashMap;

use sha2::{Digest, Sha256};

/// A session bound to one window.
#[derive(Clone, Debug)]
pub struct Bound {
    pub user_id: String,
    pub username: String,
    /// The role in the company the session is in.
    pub role: String,
    pub company_id: i64,
    /// Whether the person is an administrator of company 1 (the main company).
    pub home_admin: bool,
    pub token_hash: String,
    pub expires_at: i64,
}

/// Window-to-session map.
#[derive(Default)]
pub struct Sessions {
    bindings: HashMap<u64, Bound>,
}

/// Lowercase hex sha256 of a raw session token.
pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    hex::encode(digest)
}

impl Sessions {
    pub fn new() -> Self {
        Self::default()
    }

    /// Bind (or replace) the session for a window, in company 1.
    pub fn bind(
        &mut self,
        sender_id: u64,
        user_id: String,
        username: String,
        role: String,
        token: &str,
        expires_at: i64,
    ) {
        self.bindings.insert(
            sender_id,
            Bound {
                user_id,
                username,
                home_admin: role == "admin",
                role,
                company_id: 1,
                token_hash: hash_token(token),
                expires_at,
            },
        );
    }

    /// Move a window's session to a company. Returns the token hash of the
    /// session, or `None` when the window has none.
    pub fn enter_company(
        &mut self,
        sender_id: u64,
        company_id: i64,
        role: &str,
        home_admin: bool,
    ) -> Option<String> {
        let bound = self.bindings.get_mut(&sender_id)?;
        bound.company_id = company_id;
        bound.role = role.to_string();
        bound.home_admin = home_admin;
        Some(bound.token_hash.clone())
    }

    /// The live binding for a window; an expired binding is removed and
    /// reported as absent.
    pub fn actor(&mut self, sender_id: u64, now: i64) -> Option<&Bound> {
        let expired = self
            .bindings
            .get(&sender_id)
            .is_some_and(|bound| bound.expires_at <= now);
        if expired {
            self.bindings.remove(&sender_id);
            return None;
        }
        self.bindings.get(&sender_id)
    }

    /// Remove the binding for one window.
    pub fn clear(&mut self, sender_id: u64) {
        self.bindings.remove(&sender_id);
    }

    /// Remove every binding that uses this raw token.
    pub fn clear_for_token(&mut self, token: &str) {
        let token_hash = hash_token(token);
        self.bindings
            .retain(|_, bound| bound.token_hash != token_hash);
    }

    /// Remove every binding that belongs to a user.
    pub fn clear_for_user(&mut self, user_id: &str) {
        self.bindings.retain(|_, bound| bound.user_id != user_id);
    }

    /// Drop every binding (renderer reload / test reset).
    pub fn reset(&mut self) {
        self.bindings.clear();
    }
}
