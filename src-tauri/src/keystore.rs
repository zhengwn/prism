//! Local encrypted-file keystore for LLM API keys.
//!
//! # Why this exists
//!
//! v0.2a used `tauri-plugin-keyring` to back the LLM API key with the OS
//! keychain. On macOS this triggered an "Allow access to keychain" prompt
//! on every app launch — disruptive and unnecessary for a desktop app the
//! user has already trusted. We now store the key in a local file
//! encrypted with AES-256-GCM, using a randomly generated master key
//! kept next to the data file.
//!
//! # File layout
//!
//! | Path                  | Permission | Purpose                                       |
//! |-----------------------|------------|-----------------------------------------------|
//! | `~/.prism/keystore.json` | 0600 (Unix) | Encrypted provider keys + active provider + custom config |
//! | `~/.prism/keystore.key`  | 0600 (Unix) | 32-byte random master key (AES-256)        |
//!
//! Windows uses default ACLs (best-effort `0600` equivalent is not
//! expressible through the standard library; the directory is created
//! under `%USERPROFILE%` so it is still single-user).
//!
//! # On-disk JSON shape
//!
//! ```json
//! {
//!   "version": 1,
//!   "active_provider": "deepseek",
//!   "providers": {
//!     "deepseek": { "api_key": "<base64 of nonce || ciphertext>" },
//!     "minimax":  { "api_key": "<base64 of nonce || ciphertext>" }
//!   },
//!   "deepseek_model": "<optional model override>",
//!   "custom": { "base_url": "...", "model": "..." } | null
//! }
//! ```
//!
//! The `api_key` field carries AES-256-GCM ciphertext: 12 random nonce
//! bytes concatenated with the ciphertext (which itself includes the
//! 16-byte GCM auth tag at the end). The whole blob is base64-encoded
//! so it lives in a JSON string. Decryption fails closed: any tamper /
//! truncation / wrong-key returns `None`.
//!
//! # Migration from the legacy OS keychain
//!
//! v0.2a stored entries in the OS keychain under service
//! `com.prism.desktop` with usernames like `llm-key:deepseek`. The
//! function [`migrate_from_keychain_if_needed`] performs a one-shot
//! migration: if the keystore file is missing, import supported entries
//! and remove the imported entries only after the encrypted file is saved.
//!
//! # Concurrency
//!
//! All file IO is serialised through a process-wide [`Mutex`]. The
//! desktop app is single-process; a single mutex is enough to keep
//! read-modify-write cycles atomic without the complexity of `RwLock`.
//!
//! # Test surface
//!
//! The file-path-taking core functions (e.g. [`read_active_provider_at`],
//! [`write_llm_key_at`]) are independent of Tauri and can be unit-tested
//! against a `tempfile::TempDir`. The Tauri-handle wrappers
//! ([`read_active_provider`], …) resolve `~/.prism/` and call the core.
//!
//! # SECURITY — be honest about what this is
//!
//! - The master key is generated from `OsRng` once on first write —
//!   and stored **in the same directory, unencrypted, with the same
//!   0600 permission** as the ciphertext it protects. Anyone who can
//!   read `keystore.json` can read `keystore.key`, so against a local
//!   attacker (or malware running as the user) this scheme is
//!   **equivalent to plaintext storage plus obfuscation**. That is NOT
//!   what the macOS Keychain offers: Keychain items are gated per
//!   requesting app by ACL and the OS prompts on foreign access.
//! - What the encryption DOES buy: the key doesn't sit in cleartext
//!   inside a file whose format invites casual copying — grep, backup
//!   diffing, an unredacted support bundle, or a sync tool shipping
//!   `~/.prism` somewhere won't expose the secret unless
//!   `keystore.key` travels along with it.
//! - The trade-off was deliberate (unsigned dev builds re-prompt for
//!   Keychain access on every launch, which is what drove the move).
//!   NOTE for the packaged app: a properly signed build keeps its
//!   Keychain identity across launches and does NOT re-prompt — worth
//!   revisiting Keychain-backed storage once release builds are
//!   consistently signed.
//! - The 0600/0700 permissions restrict access to the file owner; the
//!   overall trust model remains "single-user desktop app".
//! - The API key value is **never** returned to the frontend on the
//!   routine read path — only `configured: bool` (+ last4/length)
//!   crosses the JS↔Rust bridge; `reveal_llm_key` is the sole opt-in
//!   exception (see `secrets.rs`).

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use aes_gcm::aead::{rand_core::RngCore, Aead, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::Runtime;

use crate::secrets::{self, CustomLlmConfig};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Filename of the encrypted data file (relative to the keystore root).
const DATA_FILENAME: &str = "keystore.json";
/// Filename of the master key (relative to the keystore root).
const KEY_FILENAME: &str = "keystore.key";
/// AES-256 master key length in bytes.
const MASTER_KEY_LEN: usize = 32;
/// AES-GCM nonce length in bytes.
const NONCE_LEN: usize = 12;
/// Schema version of the on-disk JSON.
const SCHEMA_VERSION: u32 = 1;

// ---------------------------------------------------------------------------
// Process-wide mutex serialising file IO.
// ---------------------------------------------------------------------------

/// Coarse-grained lock for keystore IO. Single-process desktop app, so a
/// plain `Mutex<()>` is enough — no need for `RwLock` or per-field locks.
static LOCK: Mutex<()> = Mutex::new(());

// ---------------------------------------------------------------------------
// On-disk JSON schema
// ---------------------------------------------------------------------------

/// Encrypted entry for a single provider. Only the API key lives here
/// today; structured custom config (base_url + model) is kept in the
/// top-level `custom` field because it isn't sensitive enough to warrant
/// per-field encryption.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProviderEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct KeystoreFile {
    /// Schema version. Currently always 1; bump if we ever change the
    /// layout so older builds refuse to read it.
    version: u32,
    /// Id of the active LLM provider (`"deepseek"` or `"minimax"`). None
    /// until the user has saved a key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_provider: Option<String>,
    /// Per-provider entries. Missing providers are simply absent.
    #[serde(default)]
    providers: std::collections::BTreeMap<String, ProviderEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deepseek_model: Option<String>,
    /// Custom MiniMax override blob (base_url + model). Not encrypted
    /// (no secret content).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custom: Option<CustomLlmConfig>,
}

// ---------------------------------------------------------------------------
// Tauri AppHandle wrapper helpers
// ---------------------------------------------------------------------------

/// Resolve the keystore root directory (`~/.prism/`). Falls back to a
/// relative `.prism/` if the home directory is unavailable.
pub(crate) fn keystore_root() -> PathBuf {
    #[cfg(all(debug_assertions, feature = "native-smoke"))]
    return crate::native_smoke::root();

    #[cfg(not(all(debug_assertions, feature = "native-smoke")))]
    dirs::home_dir()
        .map(|h| h.join(".prism"))
        .unwrap_or_else(|| PathBuf::from(".prism"))
}

// ---------------------------------------------------------------------------
// Public Tauri-handle wrappers. These exist so that `secrets.rs` can
// keep its existing `pub fn …(app: &tauri::AppHandle<R>, …)` signatures
// unchanged (and so the rest of the codebase doesn't need to learn a
// new path argument).
// ---------------------------------------------------------------------------

/// Read the active provider id, with the v0.2a → v0.2a-providers lazy
/// migration applied. See [`read_active_provider_at`] for the path
/// argument's behaviour.
pub fn read_active_provider<R: Runtime>(_app: &tauri::AppHandle<R>) -> Option<String> {
    read_active_provider_at(&keystore_root())
}

/// Write the active provider id.
pub fn write_active_provider<R: Runtime>(
    _app: &tauri::AppHandle<R>,
    provider: &str,
) -> Result<(), String> {
    write_active_provider_at(&keystore_root(), provider)
}

/// Read the API key for a given provider.
pub fn read_llm_key<R: Runtime>(_app: &tauri::AppHandle<R>, provider: &str) -> Option<String> {
    read_llm_key_at(&keystore_root(), provider)
}

/// Write the API key for a given provider.
pub fn write_llm_key<R: Runtime>(
    _app: &tauri::AppHandle<R>,
    provider: &str,
    key: &str,
) -> Result<(), String> {
    write_llm_key_at(&keystore_root(), provider, key)
}

/// Delete the API key for a given provider. Idempotent.
pub fn delete_llm_key<R: Runtime>(
    _app: &tauri::AppHandle<R>,
    provider: &str,
) -> Result<(), String> {
    delete_llm_key_at(&keystore_root(), provider)
}

/// Last 4 characters of the API key for a given provider, for the
/// Settings UI "••••abcd" rendering. Returns None for short / empty keys.
pub fn key_last4<R: Runtime>(_app: &tauri::AppHandle<R>, provider: &str) -> Option<String> {
    key_last4_at(&keystore_root(), provider)
}

/// Length of the stored API key in characters, for the Settings UI
/// length-matched password mask. Returns `None` for empty / unset keys.
pub fn key_length<R: Runtime>(_app: &tauri::AppHandle<R>, provider: &str) -> Option<usize> {
    key_length_at(&keystore_root(), provider)
}

/// Read the MiniMax custom config (base_url + model).
pub fn read_custom_config<R: Runtime>(_app: &tauri::AppHandle<R>) -> Option<CustomLlmConfig> {
    read_custom_config_at(&keystore_root())
}

/// Write the MiniMax custom config (base_url + model).
pub fn write_custom_config<R: Runtime>(
    _app: &tauri::AppHandle<R>,
    cfg: &CustomLlmConfig,
) -> Result<(), String> {
    write_custom_config_at(&keystore_root(), cfg)
}

// ---------------------------------------------------------------------------
// Core: path-taking variants. Used by the Tauri wrappers above and by
// the tests in `tests/keystore_smoke.rs`.
// ---------------------------------------------------------------------------

/// Ensure the keystore root directory exists, with a best-effort 0700
/// permission on Unix. Returns the canonical root path.
fn ensure_root(root: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(root).map_err(|e| format!("create {}: {e}", root.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::metadata(root)
            .map_err(|e| format!("stat {}: {e}", root.display()))?
            .permissions();
        if perms.mode() & 0o777 != 0o700 {
            fs::set_permissions(root, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("chmod 0700 {}: {e}", root.display()))?;
        }
    }
    Ok(root.to_path_buf())
}

/// Read & decrypt the keystore file. Returns an empty `KeystoreFile` if
/// the file does not exist yet (first-run case).
fn read_file(root: &Path) -> Result<KeystoreFile, String> {
    let path = root.join(DATA_FILENAME);
    let mut input = match File::open(&path) {
        Ok(input) => input,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(KeystoreFile {
                version: SCHEMA_VERSION,
                ..Default::default()
            });
        }
        Err(e) => return Err(format!("open {}: {e}", path.display())),
    };
    let mut s = String::new();
    input
        .read_to_string(&mut s)
        .map_err(|e| format!("read {}: {e}", path.display()))?;
    let parsed: KeystoreFile =
        serde_json::from_str(&s).map_err(|e| format!("parse {}: {e}", path.display()))?;
    if parsed.version != SCHEMA_VERSION {
        return Err(format!("unsupported keystore version: {}", parsed.version));
    }
    Ok(parsed)
}

/// Write the keystore file atomically (write to `.tmp`,
/// fsync, rename). On Unix the tmp file is *created* with 0600 (not
/// chmod'd after the fact) so there's no window where it briefly
/// exists under the process's default umask-derived permissions —
/// same pattern as `load_or_create_master_key` below, which this used
/// to be inconsistent with (open-then-chmod here vs. open-with-mode
/// there).
fn write_file(root: &Path, file: &KeystoreFile) -> Result<(), String> {
    let final_path = root.join(DATA_FILENAME);
    let tmp_path = root.join(format!("{DATA_FILENAME}.tmp"));
    let json =
        serde_json::to_string_pretty(file).map_err(|e| format!("serialize keystore: {e}"))?;
    {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&tmp_path)
            .map_err(|e| format!("open {}: {e}", tmp_path.display()))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("write {}: {e}", tmp_path.display()))?;
        f.flush()
            .map_err(|e| format!("flush {}: {e}", tmp_path.display()))?;
        f.sync_all()
            .map_err(|e| format!("sync {}: {e}", tmp_path.display()))?;
    }
    // Belt-and-suspenders: `.mode(0o600)` at open time is subject to
    // the process umask on some platforms, so re-assert the exact bits
    // here too (cheap, and matches the original behaviour on Unix).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod 0600 {}: {e}", tmp_path.display()))?;
    }
    fs::rename(&tmp_path, &final_path).map_err(|e| {
        format!(
            "rename {} -> {}: {e}",
            tmp_path.display(),
            final_path.display()
        )
    })?;
    Ok(())
}

fn read_master_key(root: &Path) -> std::io::Result<[u8; MASTER_KEY_LEN]> {
    let path = root.join(KEY_FILENAME);
    let mut file = File::open(&path)?;
    let mut key = [0u8; MASTER_KEY_LEN];
    file.read_exact(&mut key)?;
    if file.read(&mut [0u8; 1])? != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "master key is longer than expected",
        ));
    }
    Ok(key)
}

/// Load (or generate) the 32-byte master key on writes only.
fn load_or_create_master_key(root: &Path) -> Result<[u8; MASTER_KEY_LEN], String> {
    let path = root.join(KEY_FILENAME);
    match read_master_key(root) {
        Ok(key) => return Ok(key),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    }
    let mut key = [0u8; MASTER_KEY_LEN];
    OsRng.fill_bytes(&mut key);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&path)
        .map_err(|e| format!("create {}: {e}", path.display()))?;
    if let Err(e) = file.write_all(&key).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(format!("save {}: {e}", path.display()));
    }
    Ok(key)
}

/// Encrypt a plaintext string under the master key. Output is
/// `nonce || ciphertext` (the ciphertext already includes the GCM tag),
/// base64-encoded so it lives in a JSON string.
fn encrypt(master: &[u8; MASTER_KEY_LEN], plaintext: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(master));
    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext.as_bytes(),
                aad: b"prism-keystore-v1",
            },
        )
        .map_err(|e| format!("encrypt: {e}"))?;
    // Concatenate nonce + ciphertext, then base64.
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(B64.encode(&out))
}

/// Decrypt a base64 string produced by [`encrypt`]. Returns `None` on
/// any error (malformed b64, wrong length, AEAD auth failure).
fn decrypt(master: &[u8; MASTER_KEY_LEN], blob: &str) -> Option<String> {
    let raw = B64.decode(blob).ok()?;
    if raw.len() < NONCE_LEN + 16 {
        // tag is 16 bytes; need at least nonce + tag
        return None;
    }
    let (nonce_bytes, ct) = raw.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(master));
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ct,
                aad: b"prism-keystore-v1",
            },
        )
        .ok()
        .and_then(|pt| String::from_utf8(pt).ok())
}

// ---------------------------------------------------------------------------
// Core read / write helpers (path-taking). Every public API goes through
// these. They take the process-wide lock to serialise file IO.
// ---------------------------------------------------------------------------

fn lock() -> std::sync::MutexGuard<'static, ()> {
    // Poisoning is OK — we treat the data as corrupt and the next
    // operation will rebuild it.
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn read_active_provider_at(root: &Path) -> Option<String> {
    let root = ensure_root(root).ok()?;
    let _g = lock();
    let file = read_file(&root).ok()?;
    if let Some(active) = file.active_provider {
        if !active.is_empty() {
            return Some(active);
        }
    }
    None
}

pub fn write_active_provider_at(root: &Path, provider: &str) -> Result<(), String> {
    if provider.is_empty() {
        return Err("provider cannot be empty".to_string());
    }
    if !secrets::is_known_provider(provider) {
        return Err(format!("unknown provider: {provider}"));
    }
    let root = ensure_root(root)?;
    let _g = lock();
    let mut file = read_file(&root)?;
    file.active_provider = Some(provider.to_string());
    write_file(&root, &file)
}

pub fn read_llm_key_at(root: &Path, provider: &str) -> Option<String> {
    let root = ensure_root(root).ok()?;
    let _g = lock();
    let file = read_file(&root).ok()?;
    read_stored_key(&root, &file, provider)
}

fn read_stored_key(root: &Path, file: &KeystoreFile, provider: &str) -> Option<String> {
    let entry = file.providers.get(provider)?;
    let blob = entry.api_key.as_deref()?;
    let master = read_master_key(root).ok()?;
    decrypt(&master, blob)
}

pub fn write_llm_key_at(root: &Path, provider: &str, key: &str) -> Result<(), String> {
    if !secrets::is_known_provider(provider) {
        return Err(format!("unknown provider: {provider}"));
    }
    let root = ensure_root(root)?;
    let _g = lock();
    let mut file = read_file(&root)?;
    set_key(&root, &mut file, provider, key)?;
    write_file(&root, &file)
}

fn set_key(root: &Path, file: &mut KeystoreFile, provider: &str, key: &str) -> Result<(), String> {
    let master = load_or_create_master_key(root)?;
    let blob = encrypt(&master, key)?;
    file.providers
        .entry(provider.to_string())
        .or_default()
        .api_key = Some(blob);
    Ok(())
}

pub fn delete_llm_key_at(root: &Path, provider: &str) -> Result<(), String> {
    let root = ensure_root(root)?;
    let _g = lock();
    let mut file = read_file(&root)?;
    if file.providers.remove(provider).is_none() {
        return Ok(()); // idempotent
    }
    write_file(&root, &file)
}

pub fn key_last4_at(root: &Path, provider: &str) -> Option<String> {
    let key = read_llm_key_at(root, provider)?;
    key_suffix(&key)
}

pub(crate) fn key_suffix(key: &str) -> Option<String> {
    let length = key.chars().count();
    (length > 4).then(|| key.chars().skip(length - 4).collect())
}

/// Length of the stored API key in characters (not bytes). Returns
/// `None` if no key is set or decryption failed. Used by the Settings
/// UI to render a length-matched mask (`•` × `keyLength` + last4)
/// instead of a fixed 8-dot placeholder, so the input width matches
/// the actual secret and the field doesn't visually "shrink" when the
/// key is hidden.
pub fn key_length_at(root: &Path, provider: &str) -> Option<usize> {
    let key = read_llm_key_at(root, provider)?;
    if key.is_empty() {
        return None;
    }
    Some(key.chars().count())
}

pub fn read_custom_config_at(root: &Path) -> Option<CustomLlmConfig> {
    let root = ensure_root(root).ok()?;
    let _g = lock();
    let file = read_file(&root).ok()?;
    file.custom
}

pub fn write_custom_config_at(root: &Path, cfg: &CustomLlmConfig) -> Result<(), String> {
    let root = ensure_root(root)?;
    let _g = lock();
    let mut file = read_file(&root)?;
    file.custom = Some(cfg.clone());
    write_file(&root, &file)
}

pub(crate) struct ActiveLlmSettings {
    pub provider: String,
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
}

/// Read one consistent snapshot for both the shell and the Settings response.
pub(crate) fn read_active_settings_at(root: &Path) -> ActiveLlmSettings {
    let _guard = lock();
    let file = read_file(root).unwrap_or_default();
    let provider = file
        .active_provider
        .as_deref()
        .filter(|provider| secrets::is_known_provider(provider))
        .unwrap_or("deepseek");
    let api_key = read_stored_key(root, &file, provider).filter(|key| !key.is_empty());
    let custom = file.custom.as_ref().filter(|_| provider == "minimax");
    let model = if provider == "deepseek" {
        file.deepseek_model
    } else {
        custom.map(|config| config.model.clone())
    };
    ActiveLlmSettings {
        provider: provider.to_owned(),
        api_key,
        model: model.filter(|model| !model.is_empty()),
        base_url: custom
            .map(|config| config.base_url.clone())
            .filter(|url| !url.is_empty()),
    }
}

/// Save the active provider, its optional key, and model settings together.
pub(crate) fn apply_llm_config_at(
    root: &Path,
    config: &secrets::LlmConfigInput,
) -> Result<(), String> {
    let provider = &config.provider;
    if !secrets::is_known_provider(provider) {
        return Err(format!("unknown provider: {provider}"));
    }
    let root = ensure_root(root)?;
    let _guard = lock();
    let mut file = read_file(&root)?;

    if let Some(key) = config.api_key.as_deref().map(str::trim) {
        if key.is_empty() {
            file.providers.remove(provider);
        } else {
            set_key(&root, &mut file, provider, key)?;
        }
    }

    let model = config.model.as_deref().map(str::trim);
    let model_override = model.filter(|model| !model.is_empty()).map(str::to_owned);
    if provider == "deepseek" {
        // Omitted model fields come from key-only edits or provider switches.
        if model.is_some() {
            file.deepseek_model = model_override;
        }
    } else if model.is_some() || config.base_url.is_some() {
        let default_model = secrets::default_model_for(provider).expect("known provider");
        let custom = file.custom.get_or_insert_with(|| CustomLlmConfig {
            base_url: secrets::DEFAULT_MINIMAX_API_BASE.to_owned(),
            model: default_model.to_owned(),
        });
        if model.is_some() {
            custom.model = model_override.unwrap_or_else(|| default_model.to_owned());
        }
        if let Some(base_url) = config.base_url.as_deref().map(str::trim) {
            custom.base_url = if base_url.is_empty() {
                secrets::DEFAULT_MINIMAX_API_BASE.to_owned()
            } else {
                base_url.to_owned()
            };
        }
    }
    file.active_provider = Some(provider.clone());
    write_file(&root, &file)
}

/// Import the legacy OS credentials before the sidecar reads the local keystore.
pub fn migrate_from_keychain_if_needed<R: Runtime>(_app: &tauri::AppHandle<R>) {
    if let Err(e) = migrate_from_keychain_at(&keystore_root()) {
        eprintln!("[prism] keystore migration error: {e}");
    }
}

/// An existing local keystore takes precedence over the old system keychain.
pub fn migrate_from_keychain_at(root: &Path) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        migrate_legacy_entries(root, keychain_get, keychain_delete)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = root;
        Ok(())
    }
}

#[cfg(any(test, target_os = "macos", target_os = "windows"))]
fn migrate_legacy_entries(
    root: &Path,
    read: impl Fn(&str) -> Result<Option<String>, String>,
    delete: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    use crate::secrets::{
        USERNAME_DEEPSEEK_LEGACY, USERNAME_LLM_CONFIG_CUSTOM, USERNAME_LLM_PROVIDER_ACTIVE,
    };

    let root = ensure_root(root)?;
    let _guard = lock();
    let data_path = root.join(DATA_FILENAME);
    if data_path
        .try_exists()
        .map_err(|e| format!("check {}: {e}", data_path.display()))?
    {
        return Ok(());
    }

    let active = read(USERNAME_LLM_PROVIDER_ACTIVE)?;
    let mut migrated = KeystoreFile {
        version: SCHEMA_VERSION,
        active_provider: active
            .as_deref()
            .filter(|provider| secrets::is_known_provider(provider))
            .map(str::to_owned),
        ..Default::default()
    };
    let mut imported = Vec::new();
    if migrated.active_provider.is_some() {
        imported.push(USERNAME_LLM_PROVIDER_ACTIVE.to_owned());
    }

    let mut keys = Vec::new();
    for &provider in secrets::KNOWN_PROVIDERS {
        let username = secrets::llm_key_username(provider);
        if let Some(key) = read(&username)?.filter(|key| !key.is_empty()) {
            keys.push((provider, key));
            imported.push(username);
        } else if provider == "deepseek" {
            if let Some(key) = read(USERNAME_DEEPSEEK_LEGACY)?.filter(|key| !key.is_empty()) {
                keys.push((provider, key));
                imported.push(USERNAME_DEEPSEEK_LEGACY.to_owned());
            }
        }
    }

    // Older builds also used this slot for an arbitrary custom provider. Only
    // carry over its settings when the old keychain identifies a MiniMax setup.
    let has_minimax_key = keys.iter().any(|(provider, _)| *provider == "minimax");
    if active.as_deref() == Some("minimax")
        || (active.as_deref() != Some("custom") && has_minimax_key)
    {
        migrated.custom = read(USERNAME_LLM_CONFIG_CUSTOM)?
            .and_then(|blob| serde_json::from_str::<CustomLlmConfig>(&blob).ok());
        if migrated.custom.is_some() {
            imported.push(USERNAME_LLM_CONFIG_CUSTOM.to_owned());
        }
    }

    if imported.is_empty() {
        return Ok(());
    }
    if migrated.active_provider.is_none() {
        migrated.active_provider = keys.first().map(|(provider, _)| (*provider).to_owned());
    }
    if !keys.is_empty() {
        let master = load_or_create_master_key(&root)?;
        for (provider, key) in keys {
            migrated.providers.insert(
                provider.to_owned(),
                ProviderEntry {
                    api_key: Some(encrypt(&master, &key)?),
                },
            );
        }
    }
    write_file(&root, &migrated)?;
    #[cfg(unix)]
    File::open(&root)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| format!("sync {}: {e}", root.display()))?;

    // If cleanup fails the saved keystore remains usable, and the undeleted
    // credential remains available in the system keychain.
    let mut cleanup_result = Ok(());
    for username in imported {
        let result = delete(&username);
        cleanup_result = cleanup_result.and(result);
    }
    cleanup_result
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn keychain_get(username: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(secrets::SERVICE, username)
        .map_err(|e| format!("open legacy keychain slot {username}: {e}"))?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("read legacy keychain slot {username}: {e}")),
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn keychain_delete(username: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(secrets::SERVICE, username)
        .map_err(|e| format!("open legacy keychain slot {username}: {e}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("delete migrated keychain slot {username}: {e}")),
    }
}

#[cfg(test)]
mod migration_tests;
