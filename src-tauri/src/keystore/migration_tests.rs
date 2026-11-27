use std::cell::RefCell;
use std::collections::BTreeMap;

use super::*;
use crate::secrets::{
    USERNAME_DEEPSEEK_LEGACY, USERNAME_LLM_CONFIG_CUSTOM, USERNAME_LLM_PROVIDER_ACTIVE,
};

#[derive(Debug)]
struct LegacyKeychain<'a> {
    slots: RefCell<BTreeMap<&'a str, &'a str>>,
}

impl<'a> LegacyKeychain<'a> {
    fn new(slots: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        Self {
            slots: RefCell::new(slots.into_iter().collect()),
        }
    }

    fn read(&self, username: &str) -> Result<Option<String>, String> {
        Ok(self
            .slots
            .borrow()
            .get(username)
            .map(|value| value.to_string()))
    }

    fn delete(&self, username: &str) -> Result<(), String> {
        self.slots.borrow_mut().remove(username);
        Ok(())
    }

    fn migrate(&self, root: &Path) -> Result<(), String> {
        migrate_legacy_entries(
            root,
            |username| self.read(username),
            |username| self.delete(username),
        )
    }
}

#[test]
fn migrates_supported_keys_and_settings_before_deleting_old_slots() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let deepseek_key = "test-fixture-deepseek-legacy-key";
    let minimax_key = "test-fixture-minimax-legacy-key";
    let minimax_config = r#"{"base_url":"https://api.minimaxi.com/v1","model":"MiniMax-M3"}"#;
    let legacy = LegacyKeychain::new([
        (USERNAME_LLM_PROVIDER_ACTIVE, "minimax"),
        (USERNAME_LLM_CONFIG_CUSTOM, minimax_config),
        ("llm-key:deepseek", deepseek_key),
        ("llm-key:minimax", minimax_key),
        ("llm-key:openai", "unused-legacy-provider-key"),
        (USERNAME_DEEPSEEK_LEGACY, "superseded-deepseek-key"),
    ]);

    migrate_legacy_entries(
        root,
        |username| legacy.read(username),
        |username| {
            let raw = fs::read_to_string(root.join(DATA_FILENAME)).expect("saved before cleanup");
            assert!(!raw.contains(deepseek_key));
            assert!(!raw.contains(minimax_key));
            assert!(root.join(KEY_FILENAME).is_file());
            legacy.delete(username)
        },
    )
    .unwrap();

    assert_eq!(
        read_llm_key_at(root, "deepseek").as_deref(),
        Some(deepseek_key)
    );
    assert_eq!(
        read_llm_key_at(root, "minimax").as_deref(),
        Some(minimax_key)
    );
    assert_eq!(read_active_provider_at(root).as_deref(), Some("minimax"));
    assert_eq!(read_custom_config_at(root).unwrap().model, "MiniMax-M3");
    assert_eq!(
        legacy.slots.into_inner(),
        BTreeMap::from([
            ("llm-key:openai", "unused-legacy-provider-key"),
            (USERNAME_DEEPSEEK_LEGACY, "superseded-deepseek-key"),
        ]),
    );
}

#[test]
fn migrates_single_key_layout_and_leaves_unsupported_provider_untouched() {
    let root = tempfile::tempdir().unwrap();
    let key = "sk-single-slot-fake-secret";
    let custom = r#"{"base_url":"https://custom.example/v1","model":"old-custom"}"#;
    let legacy = LegacyKeychain::new([
        (USERNAME_DEEPSEEK_LEGACY, key),
        (USERNAME_LLM_PROVIDER_ACTIVE, "custom"),
        (USERNAME_LLM_CONFIG_CUSTOM, custom),
        ("llm-key:custom", "unused-custom-fake-secret"),
    ]);

    legacy.migrate(root.path()).unwrap();

    assert_eq!(
        read_llm_key_at(root.path(), "deepseek").as_deref(),
        Some(key)
    );
    assert_eq!(
        read_active_provider_at(root.path()).as_deref(),
        Some("deepseek")
    );
    assert_eq!(read_custom_config_at(root.path()), None);
    assert_eq!(
        legacy.slots.into_inner(),
        BTreeMap::from([
            (USERNAME_LLM_PROVIDER_ACTIVE, "custom"),
            (USERNAME_LLM_CONFIG_CUSTOM, custom),
            ("llm-key:custom", "unused-custom-fake-secret"),
        ]),
    );
}

#[test]
fn existing_encrypted_keystore_short_circuits_legacy_reads_and_deletes() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    write_llm_key_at(root, "deepseek", "new-fake-secret").unwrap();
    let before = fs::read(root.join(DATA_FILENAME)).unwrap();

    migrate_legacy_entries(
        root,
        |_| panic!("existing keystore must skip legacy reads"),
        |_| panic!("existing keystore must skip legacy deletion"),
    )
    .unwrap();

    assert_eq!(fs::read(root.join(DATA_FILENAME)).unwrap(), before);
    assert_eq!(
        read_llm_key_at(root, "deepseek").as_deref(),
        Some("new-fake-secret")
    );
}

#[test]
fn keychain_read_failure_preserves_legacy_slots_and_allows_retry() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let key = "sk-retry-read-fake-secret";
    let legacy = LegacyKeychain::new([("llm-key:deepseek", key)]);

    let error = migrate_legacy_entries(
        root,
        |username| match username {
            "llm-key:minimax" => Err("keychain locked".to_owned()),
            _ => legacy.read(username),
        },
        |_| panic!("partial keychain read must skip legacy deletion"),
    )
    .unwrap_err();

    assert_eq!(error, "keychain locked");
    assert!(!root.join(DATA_FILENAME).exists());
    assert!(!root.join(KEY_FILENAME).exists());
    assert_eq!(legacy.slots.borrow().get("llm-key:deepseek"), Some(&key));
    legacy.migrate(root).unwrap();
    assert_eq!(read_llm_key_at(root, "deepseek").as_deref(), Some(key));
    assert!(legacy.slots.borrow().is_empty());
}

#[test]
fn failed_file_write_keeps_legacy_key_until_retry_commits() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let blocked_path = root.join("keystore.json.tmp");
    fs::create_dir(&blocked_path).unwrap();
    let key = "sk-retry-write-fake-secret";
    let legacy = LegacyKeychain::new([(USERNAME_DEEPSEEK_LEGACY, key)]);

    assert!(legacy.migrate(root).is_err());
    assert_eq!(
        legacy.slots.borrow().get(USERNAME_DEEPSEEK_LEGACY),
        Some(&key)
    );
    assert!(!root.join(DATA_FILENAME).exists());

    fs::remove_dir(&blocked_path).unwrap();
    legacy.migrate(root).unwrap();
    assert_eq!(read_llm_key_at(root, "deepseek").as_deref(), Some(key));
    assert!(legacy.slots.borrow().is_empty());
}
