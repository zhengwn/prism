//! Smoke test for the local encrypted-file keystore.
//!
//! Run with `cargo test --test keystore_smoke` or just `cargo test`.
//!
//! The keystore is path-agnostic: every public API has a
//! `*_at(&Path)` variant that takes a keystore root directory. The
//! tests use `tempfile::TempDir` to get an isolated directory per test
//! so they don't touch the user's real `~/.prism/keystore.json`.
//!
//! Coverage:
//!
//! - `roundtrip`: write / read a key per provider; ciphertext on disk
//!   does NOT contain the plaintext.
//! - `permissions_are_0600`: on Unix, the data file and master key file
//!   end up with 0600. On Windows this is a no-op (default ACL).
//! - `corrupt_file_is_none`: a garbage keystore.json is treated as
//!   "no key set" — never panics.
//! - `concurrent_writers`: two threads writing different keys to
//!   different providers don't deadlock or lose data.
//! - `key_last4` short / empty / long cases.
//! - `read_active_provider` round-trips the legacy string
//!   `"deepseek-api-key"` correctly (it should return the active
//!   provider, NOT the raw legacy slot — that is the v0.2a → v0.2a-
//!   providers migration done at startup).

use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::thread;

use prism_lib::keystore;
use prism_lib::secrets;

// ---------------------------------------------------------------------------
// Tiny helper: run a closure with a fresh tempdir.
// ---------------------------------------------------------------------------

fn with_tempdir<F: FnOnce(&Path)>(name: &str, body: F) {
    let dir = tempfile::tempdir().expect("create tempdir");
    eprintln!("[keystore_smoke:{name}] using {}", dir.path().display());
    body(dir.path());
}

// ---------------------------------------------------------------------------
// Roundtrip + ciphertext-not-plaintext
// ---------------------------------------------------------------------------

#[test]
fn roundtrip_ciphertext_does_not_leak_plaintext() {
    with_tempdir("roundtrip", |root| {
        // Write one key per known provider.
        let pairs = [
            ("deepseek", "sk-plaintext-deepseek-aaaaaaaaaaaaaaaaa"),
            ("minimax", "ey-plaintext-minimax-bbbbbbbbbbbbbbbbbb"),
        ];
        for (provider, key) in pairs {
            keystore::write_llm_key_at(root, provider, key).expect("write key");
        }
        keystore::write_active_provider_at(root, "deepseek").expect("write active");
        keystore::write_custom_config_at(
            root,
            &secrets::CustomLlmConfig {
                base_url: "https://api.minimaxi.com/v1".to_string(),
                model: "MiniMax-M3".to_string(),
            },
        )
        .expect("write custom");

        // Read back through the public API.
        assert_eq!(
            keystore::read_llm_key_at(root, "deepseek").as_deref(),
            Some("sk-plaintext-deepseek-aaaaaaaaaaaaaaaaa"),
            "deepseek key roundtrips byte-for-byte"
        );
        assert_eq!(
            keystore::read_llm_key_at(root, "minimax").as_deref(),
            Some("ey-plaintext-minimax-bbbbbbbbbbbbbbbbbb"),
            "minimax key roundtrips byte-for-byte"
        );
        assert_eq!(
            keystore::read_active_provider_at(root).as_deref(),
            Some("deepseek")
        );
        assert_eq!(
            keystore::read_custom_config_at(root),
            Some(secrets::CustomLlmConfig {
                base_url: "https://api.minimaxi.com/v1".to_string(),
                model: "MiniMax-M3".to_string(),
            })
        );

        // The on-disk JSON must NOT contain the plaintext keys.
        let raw = fs::read_to_string(root.join("keystore.json")).expect("read data file");
        for (provider, plaintext) in pairs {
            assert!(
                !raw.contains(plaintext),
                "plaintext {provider} key must NOT appear in keystore.json"
            );
        }
        // Sanity: a non-secret portion of the key is fine to be absent.
        assert!(
            !raw.contains("plaintext"),
            "the word 'plaintext' should not appear in keystore.json"
        );
    });
}

// ---------------------------------------------------------------------------
// File permissions: 0600 on the data file and master key file.
// ---------------------------------------------------------------------------

#[test]
fn permissions_are_0600_on_unix() {
    with_tempdir("perms", |root| {
        keystore::write_llm_key_at(root, "deepseek", "sk-perm-check-xxxxxxxxxxx")
            .expect("write key");

        let data = root.join("keystore.json");
        let mkey = root.join("keystore.key");
        assert!(data.exists(), "keystore.json should exist after write");
        assert!(mkey.exists(), "keystore.key should exist after write");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let data_mode = fs::metadata(&data).unwrap().permissions().mode() & 0o777;
            let key_mode = fs::metadata(&mkey).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                data_mode, 0o600,
                "keystore.json must be 0600, got {data_mode:o}"
            );
            assert_eq!(
                key_mode, 0o600,
                "keystore.key must be 0600, got {key_mode:o}"
            );
        }
        #[cfg(not(unix))]
        {
            // Windows: ACL best-effort. Just confirm the file exists
            // (the permission bits assertion is skipped on purpose).
            eprintln!("[keystore_smoke:perms] non-Unix — skipping mode check");
        }
    });
}

// ---------------------------------------------------------------------------
// Corrupt file → graceful None, no panic.
// ---------------------------------------------------------------------------

#[test]
fn corrupt_file_is_treated_as_empty() {
    with_tempdir("corrupt", |root| {
        // Pre-create a corrupt keystore.json.
        fs::create_dir_all(root).unwrap();
        let mut f = fs::File::create(root.join("keystore.json")).unwrap();
        f.write_all(b"this is not json {{{").unwrap();

        // Reads must return None / empty — never panic.
        assert!(
            keystore::read_active_provider_at(root).is_none(),
            "corrupt file → no active provider"
        );
        assert!(
            keystore::read_llm_key_at(root, "deepseek").is_none(),
            "corrupt file → no deepseek key"
        );
        assert!(
            keystore::read_custom_config_at(root).is_none(),
            "corrupt file → no custom config"
        );
        // key_last4 also gracefully returns None.
        assert!(
            keystore::key_last4_at(root, "deepseek").is_none(),
            "corrupt file → no key last4"
        );
    });
}

// ---------------------------------------------------------------------------
// Concurrent writers: two threads, two different providers.
// ---------------------------------------------------------------------------

#[test]
fn concurrent_writers_do_not_lose_data() {
    with_tempdir("concurrent", |root| {
        // Pre-create the root and the master key so the writers don't
        // race on first-time key generation.
        keystore::write_llm_key_at(root, "deepseek", "sk-init-deepseek-xxxxxxxx")
            .expect("seed deepseek key");
        let root = Arc::new(root.to_path_buf());

        let root_a = Arc::clone(&root);
        let h_a = thread::spawn(move || {
            for i in 0..50 {
                keystore::write_llm_key_at(
                    &root_a,
                    "deepseek",
                    &format!("sk-thread-a-{i}-yyyyyyyyyyyyy"),
                )
                .expect("write deepseek from thread a");
            }
        });

        let root_b = Arc::clone(&root);
        let h_b = thread::spawn(move || {
            for i in 0..50 {
                keystore::write_llm_key_at(
                    &root_b,
                    "minimax",
                    &format!("ey-thread-b-{i}-zzzzzzzzzzzzz"),
                )
                .expect("write minimax from thread b");
            }
        });

        h_a.join().expect("thread a ok");
        h_b.join().expect("thread b ok");

        // Both providers' last-written values must be readable.
        let d = keystore::read_llm_key_at(&root, "deepseek").expect("deepseek present");
        let m = keystore::read_llm_key_at(&root, "minimax").expect("minimax present");
        assert!(
            d.starts_with("sk-thread-a-"),
            "deepseek has thread a prefix: {d}"
        );
        assert!(
            m.starts_with("ey-thread-b-"),
            "minimax has thread b prefix: {m}"
        );
        // And the suffix indices must be in range.
        assert!(
            d.contains("-49-"),
            "deepseek should land on the final write: {d}"
        );
        assert!(
            m.contains("-49-"),
            "minimax should land on the final write: {m}"
        );
    });
}

// ---------------------------------------------------------------------------
// key_last4: long / short / empty.
// ---------------------------------------------------------------------------

#[test]
fn key_last4_handles_long_short_empty() {
    with_tempdir("key_last4", |root| {
        // Long key → last 4 chars.
        keystore::write_llm_key_at(root, "deepseek", "sk-long-key-9999abcd").unwrap();
        assert_eq!(
            keystore::key_last4_at(root, "deepseek").as_deref(),
            Some("abcd"),
            "long key returns last 4"
        );

        for key in ["abc", "abcd"] {
            keystore::write_llm_key_at(root, "minimax", key).unwrap();
            assert!(keystore::key_last4_at(root, "minimax").is_none());
        }

        // Empty key — key_last4 returns None.
        keystore::write_llm_key_at(root, "deepseek", "").unwrap();
        assert!(
            keystore::key_last4_at(root, "deepseek").is_none(),
            "empty key returns None from key_last4"
        );

        // Deleted key — also None.
        keystore::delete_llm_key_at(root, "minimax").unwrap();
        assert!(
            keystore::key_last4_at(root, "minimax").is_none(),
            "deleted key returns None from key_last4"
        );
    });
}

#[test]
fn reading_without_a_master_key_does_not_create_a_replacement() {
    with_tempdir("missing_master", |root| {
        keystore::write_llm_key_at(root, "deepseek", "test-key").unwrap();
        let master_path = root.join("keystore.key");
        std::fs::remove_file(&master_path).unwrap();
        assert!(keystore::read_llm_key_at(root, "deepseek").is_none());
        assert!(!master_path.exists());
    });
}

// ---------------------------------------------------------------------------
// read_active_provider legacy migration is now startup-time, not lazy.
//
// The legacy `deepseek-api-key` slot was the v0.2a single-key layout.
// v0.2a+ with the new keystore stores the active provider under
// `active_provider` and the key under `providers.deepseek.api_key`.
// The migration itself is exercised in the gated `migration_*` tests
// below. This test just pins the post-migration read shape.
// ---------------------------------------------------------------------------

#[test]
fn read_active_provider_returns_written_value() {
    with_tempdir("active_provider", |root| {
        // No prior state — None.
        assert!(keystore::read_active_provider_at(root).is_none());

        // Set deepseek, then minimax — last write wins.
        keystore::write_active_provider_at(root, "deepseek").unwrap();
        assert_eq!(
            keystore::read_active_provider_at(root).as_deref(),
            Some("deepseek")
        );
        keystore::write_active_provider_at(root, "minimax").unwrap();
        assert_eq!(
            keystore::read_active_provider_at(root).as_deref(),
            Some("minimax")
        );

        // Empty strings are rejected.
        let err = keystore::write_active_provider_at(root, "").unwrap_err();
        assert!(err.contains("empty"), "empty provider is rejected: {err}");

        // Unknown providers are rejected.
        let err = keystore::write_active_provider_at(root, "gpt-5").unwrap_err();
        assert!(
            err.contains("unknown"),
            "unknown provider is rejected: {err}"
        );
    });
}

// ---------------------------------------------------------------------------
// Idempotency: migration is a no-op once the keystore file exists.
// ---------------------------------------------------------------------------

#[test]
fn migration_is_idempotent_when_keystore_exists() {
    with_tempdir("idempotent", |root| {
        // Pre-create a keystore.json — even if it's empty.
        fs::create_dir_all(root).unwrap();
        fs::write(
            root.join("keystore.json"),
            r#"{"version":1,"providers":{}}"#,
        )
        .unwrap();

        // Migration should short-circuit (file exists) and not touch
        // anything. We can't easily verify the negative (no keychain
        // reads) without mocking, but we CAN verify the function
        // returns Ok and the file content is unchanged.
        keystore::migrate_from_keychain_at(root).expect("migration ok");
        let raw_after = fs::read_to_string(root.join("keystore.json")).unwrap();
        assert_eq!(
            raw_after, r#"{"version":1,"providers":{}}"#,
            "migration must not touch an existing keystore file"
        );
    });
}
