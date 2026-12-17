/**
 * Python sidecar management.
 *
 * Lifecycle:
 *   - On Tauri startup, spawn the sidecar. In a packaged app this is the
 *     frozen, self-contained binary bundled beside the app (Tauri
 *     `externalBin`); in a dev tree it falls back to `uv run prism-sidecar`
 *     from python/.
 *   - Read the active LLM provider from the local keystore.
 *   - Inject the appropriate API key (and base URL for MiniMax) into
 *     the child process's environment.
 *   - Persist a small JSON marker (`~/.prism/active_provider.json`) so the
 *     sidecar can pick up the active provider on its own at startup.
 *   - Stream stdout/stderr to the Tauri log.
 *   - On `set_llm_config` (provider change), kill the child + respawn so the
 *     new env vars take effect (~2 s).
 *
 * Failure mode: if uv / python isn't installed, log a friendly message but
 * keep the Tauri app running. The user can start the sidecar manually.
 *
 * v0.2a+ (post provider pruning): env injection is provider-aware across
 * two providers — `DEEPSEEK_API_KEY` for deepseek, `MINIMAX_API_KEY` +
 * `MINIMAX_API_BASE` for MiniMax (the OpenAI-compatible endpoint at
 * api.minimaxi.com). The sidecar reads whichever env vars it needs to
 * know the active provider.
 */
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

use crate::keystore::{self, ActiveLlmSettings};
use crate::secrets;
use crate::secrets::{LlmConfigInput, LlmConfigResponse};

pub const SIDECAR_HOST: &str = "127.0.0.1";
#[cfg(not(all(debug_assertions, feature = "native-smoke")))]
pub const SIDECAR_PORT: u16 = 8765;
// Dedicated test builds must never talk to a user's running desktop profile.
#[cfg(all(debug_assertions, feature = "native-smoke"))]
pub const SIDECAR_PORT: u16 = 18765;

/// Env var carrying the loopback API token to the sidecar (see
/// `api_token`). The Python side's auth middleware reads it at request
/// time; without it (dev `uv run`, pytest) the check is off.
pub const ENV_PRISM_API_TOKEN: &str = "PRISM_API_TOKEN";

/// Per-app-run random token gating the sidecar's HTTP API.
///
/// CORS only protects against browsers — before this token, ANY local
/// process could hit 127.0.0.1:8765 and create/delete sources or
/// register a data-exfiltrating webhook. The token is generated once
/// per Tauri process, injected into every sidecar spawn's env, and
/// handed to the webview via `get_sidecar_url` so the frontend can
/// send it as the `X-Prism-Token` header (or `?token=` for SSE).
/// Restarting the sidecar reuses the same token, so the frontend never
/// needs to refresh it mid-session.
static API_TOKEN: OnceLock<String> = OnceLock::new();

pub fn api_token() -> &'static str {
    API_TOKEN.get_or_init(|| {
        use base64::Engine as _;
        use rand::RngCore;
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        // URL_SAFE_NO_PAD keeps it header- and query-string-safe.
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    })
}

/// File the Tauri shell writes next to the sidecar's data dir. The sidecar
/// reads this on startup to know which provider is active without having
/// to call back into Tauri. The file **never** contains API keys.
pub const ACTIVE_PROVIDER_FILENAME: &str = "active_provider.json";

/// Serializes lifecycle operations and prevents a queued restart after exit.
#[derive(Default)]
pub struct SidecarState(Mutex<SidecarLifecycle>);

#[derive(Default)]
struct SidecarLifecycle {
    child: Option<Child>,
    shutting_down: bool,
}

#[derive(Serialize)]
pub struct SidecarInfo {
    pub url: String,
    pub port: u16,
    pub host: String,
    /// Loopback API token — the frontend sends this on every sidecar
    /// request (`X-Prism-Token`). See `api_token` for the threat model.
    pub token: String,
    #[serde(rename = "mcpCommand", skip_serializing_if = "Option::is_none")]
    pub mcp_command: Option<PathBuf>,
    #[serde(rename = "mcpDataDir", skip_serializing_if = "Option::is_none")]
    pub mcp_data_dir: Option<PathBuf>,
}

#[tauri::command]
pub fn get_sidecar_url() -> SidecarInfo {
    SidecarInfo {
        url: format!("http://{SIDECAR_HOST}:{SIDECAR_PORT}"),
        port: SIDECAR_PORT,
        host: SIDECAR_HOST.to_string(),
        token: api_token().to_string(),
        mcp_command: if cfg!(feature = "bundled-sidecar") {
            bundled_binary().ok().filter(|p| p.is_file())
        } else {
            None
        },
        mcp_data_dir: std::env::var_os("PRISM_DATA_DIR")
            .and_then(|path| std::path::absolute(path).ok()),
    }
}

/// Stage the non-secret marker before stopping the running sidecar. Commit
/// after shutdown so the old process can finish with its original settings.
fn stage_active_provider_marker(dir: &Path, config: &ActiveLlmSettings) -> io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let tmp_path = dir.join(format!("{ACTIVE_PROVIDER_FILENAME}.tauri.tmp"));
    let mut payload = serde_json::json!({ "provider": config.provider });
    if let Some(model) = &config.model {
        payload["model"] = serde_json::Value::String(model.clone());
    }
    std::fs::write(&tmp_path, serde_json::to_vec_pretty(&payload)?)?;
    Ok(tmp_path)
}

fn bundled_binary() -> io::Result<PathBuf> {
    let name = if cfg!(windows) {
        "prism-sidecar.exe"
    } else {
        "prism-sidecar"
    };
    Ok(std::env::current_exe()?.with_file_name(name))
}

fn build_command(config: &ActiveLlmSettings) -> io::Result<Command> {
    let mut cmd = if let Some(bin) = std::env::var_os("PRISM_SIDECAR_BIN") {
        Command::new(bin)
    } else if cfg!(feature = "bundled-sidecar") {
        // Tauri's externalBin places the sidecar beside the main executable
        // with the target triple stripped from its filename.
        Command::new(bundled_binary()?)
    } else {
        let python_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../python");
        let mut cmd = Command::new("uv");
        cmd.args(["run", "prism-sidecar"]).current_dir(python_dir);
        cmd
    };

    #[cfg(all(debug_assertions, feature = "native-smoke"))]
    cmd.arg("--port").arg(SIDECAR_PORT.to_string());

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .env(secrets::ENV_PRISM_ACTIVE_PROVIDER, &config.provider)
        .env(ENV_PRISM_API_TOKEN, api_token());

    // The desktop keystore is the source of credentials. Inherited keys
    // would make clearing an API key in Settings leave the provider active.
    cmd.env_remove(secrets::ENV_DEEPSEEK_API_KEY)
        .env_remove(secrets::ENV_MINIMAX_API_KEY)
        .env_remove(secrets::ENV_MINIMAX_API_BASE);

    if config.provider == "minimax" {
        cmd.env(
            secrets::ENV_MINIMAX_API_BASE,
            config
                .base_url
                .as_deref()
                .unwrap_or(secrets::DEFAULT_MINIMAX_API_BASE),
        );
    }
    if let Some(key) = &config.api_key {
        let variable = if config.provider == "minimax" {
            secrets::ENV_MINIMAX_API_KEY
        } else {
            secrets::ENV_DEEPSEEK_API_KEY
        };
        cmd.env(variable, key);
    }

    configure_process(&mut cmd);
    Ok(cmd)
}

fn configure_process(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
}

/// Start a new child with a consistent snapshot of the saved settings.
pub fn spawn<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let state = app.state::<SidecarState>();
    let mut lifecycle = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if lifecycle.shutting_down {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "app is shutting down").into());
    }

    let keystore_root = keystore::keystore_root();
    let config = keystore::read_active_settings_at(&keystore_root);
    let mut cmd = build_command(&config)?;
    // Relative data directories resolve from the Python child's current dir.
    let data_dir = std::env::var_os("PRISM_DATA_DIR")
        .map(|dir| cmd.get_current_dir().unwrap_or(Path::new("")).join(dir))
        .unwrap_or(keystore_root);
    // Check before publishing a marker when a separate application or a
    // manually launched sidecar already owns the endpoint.
    if lifecycle.child.is_none() {
        check_sidecar_port()?;
    }
    let marker = stage_active_provider_marker(&data_dir, &config)?;
    if let Some(child) = lifecycle.child.take() {
        stop_child(child, "restart");
        if let Err(error) = check_sidecar_port() {
            let _ = std::fs::remove_file(marker);
            return Err(error.into());
        }
    }
    std::fs::rename(marker, data_dir.join(ACTIVE_PROVIDER_FILENAME))?;

    let mut child = cmd.spawn().map_err(|e| {
        io::Error::new(
            e.kind(),
            format!(
                "could not start {}: {e}",
                cmd.get_program().to_string_lossy()
            ),
        )
    })?;
    eprintln!("[prism] sidecar spawned (provider={})", config.provider);

    // Stream stdout to the Tauri log.
    if let Some(stdout) = child.stdout.take() {
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                println!("[sidecar] {line}");
            }
        });
    }

    // Stream stderr to the Tauri log.
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[sidecar] {line}");
            }
        });
    }

    lifecycle.child = Some(child);
    Ok(())
}

fn check_sidecar_port() -> io::Result<()> {
    std::net::TcpListener::bind((SIDECAR_HOST, SIDECAR_PORT))
        .map(drop)
        .map_err(|e| {
            io::Error::new(
                e.kind(),
                format!("cannot listen on {SIDECAR_HOST}:{SIDECAR_PORT}: {e}"),
            )
        })
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: &str) -> bool {
    Command::new("kill")
        .args([signal, "--", &format!("-{pid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn stop_child(mut child: Child, context: &str) {
    let pid = child.id();

    #[cfg(unix)]
    {
        // uv and the one-file bootloader can spawn the actual Python process.
        // Keep signalling and observing the whole process group even if the
        // wrapper exits before the process that owns the listening socket.
        signal_process_group(pid, "-TERM");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let wrapper_is_done = matches!(child.try_wait(), Ok(Some(_)));
            if wrapper_is_done && !signal_process_group(pid, "-0") {
                return;
            }
            if std::time::Instant::now() >= deadline {
                signal_process_group(pid, "-KILL");
                break;
            }
            thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    #[cfg(windows)]
    {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        let mut taskkill = Command::new("taskkill");
        configure_process(&mut taskkill);
        if let Err(e) = taskkill
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .status()
        {
            eprintln!("[prism] stopping sidecar tree failed ({context}): {e}");
        }
    }

    match child.try_wait() {
        Ok(Some(_)) => {}
        _ => {
            if let Err(e) = child.kill() {
                eprintln!("[prism] sidecar kill failed ({context}): {e}");
                return;
            }
            let _ = child.wait();
        }
    }
}

/// Restart on the blocking pool and report lifecycle errors back to Settings.
#[tauri::command]
pub async fn restart_sidecar(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || spawn(&app).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Prevent further spawns before stopping the owned child.
pub fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<SidecarState>();
    let mut lifecycle = state.0.lock().unwrap_or_else(|e| e.into_inner());
    lifecycle.shutting_down = true;
    if let Some(child) = lifecycle.child.take() {
        stop_child(child, "shutdown");
    }
}

// ---------------------------------------------------------------------------
// Tauri command: set_llm_config
//
// Writes the local keystore configuration for the chosen provider, then kicks
// off a background restart so the sidecar picks up the new env vars. The
// restart is async-fire-and-forget to keep the Tauri UI thread responsive;
// the user sees a "restarting…" toast on the frontend while the respawn
// happens.
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn set_llm_config(
    app: tauri::AppHandle,
    config: LlmConfigInput,
) -> Result<LlmConfigResponse, String> {
    keystore::apply_llm_config_at(&keystore::keystore_root(), &config)?;

    // Kick off a background restart so we don't block the UI thread for
    // ~2 s waiting for the sidecar to die and respawn. The frontend polls
    // health() and will see the new provider come online.
    let app_for_restart = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = spawn(&app_for_restart) {
            eprintln!("[prism] background sidecar restart failed: {e}");
        }
    });

    // Return the post-write state immediately. The actual sidecar
    // restart is in flight; health() will report the new provider once
    // it comes back up.
    Ok(secrets::build_llm_config_response(&app))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn settings(provider: &str, model: Option<&str>) -> LlmConfigInput {
        LlmConfigInput {
            provider: provider.to_owned(),
            api_key: None,
            model: model.map(str::to_owned),
            base_url: None,
        }
    }

    fn publish_marker(root: &Path, data_dir: &Path) -> Value {
        let config = keystore::read_active_settings_at(root);
        let marker = stage_active_provider_marker(data_dir, &config).unwrap();
        let bytes = std::fs::read(marker).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn saved_deepseek_model_is_published_on_restart_and_can_be_reset() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("keystore");
        let data_dir = temp.path().join("sidecar-data");
        let mut config = settings("deepseek", Some("  deepseek-custom  "));
        config.api_key = Some("test-key".to_owned());
        keystore::apply_llm_config_at(&root, &config).unwrap();

        let marker = json!({ "provider": "deepseek", "model": "deepseek-custom" });
        assert_eq!(publish_marker(&root, &data_dir), marker);

        let mut key_only = settings("deepseek", None);
        key_only.api_key = Some("updated-test-key".to_owned());
        keystore::apply_llm_config_at(&root, &key_only).unwrap();
        assert_eq!(publish_marker(&root, &data_dir), marker);

        keystore::apply_llm_config_at(&root, &settings("deepseek", Some("  "))).unwrap();
        assert_eq!(
            publish_marker(&root, &data_dir),
            json!({ "provider": "deepseek" })
        );
        assert_eq!(
            keystore::read_llm_key_at(&root, "deepseek").as_deref(),
            Some("updated-test-key")
        );
    }

    #[test]
    fn switching_providers_preserves_each_model_in_an_existing_keystore() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let data_dir = root.join("sidecar-data");
        let minimax_url = "https://api.minimaxi.com/v1";
        std::fs::write(
            root.join("keystore.json"),
            json!({
                "version": 1, "active_provider": "minimax",
                "custom": { "base_url": minimax_url, "model": "minimax-custom" }
            })
            .to_string(),
        )
        .unwrap();

        keystore::apply_llm_config_at(root, &settings("deepseek", Some("deepseek-custom")))
            .unwrap();
        keystore::apply_llm_config_at(root, &settings("minimax", None)).unwrap();
        assert_eq!(
            publish_marker(root, &data_dir),
            json!({ "provider": "minimax", "model": "minimax-custom" })
        );
        assert_eq!(
            keystore::read_custom_config_at(root).unwrap().base_url,
            minimax_url
        );

        keystore::apply_llm_config_at(root, &settings("deepseek", None)).unwrap();
        assert_eq!(
            publish_marker(root, &data_dir),
            json!({ "provider": "deepseek", "model": "deepseek-custom" })
        );
    }

    #[test]
    fn minimax_updates_and_resets_model_and_base_url_independently() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut config = settings("minimax", Some("custom-model"));
        config.base_url = Some("https://example.com/v1".to_owned());
        keystore::apply_llm_config_at(root, &config).unwrap();

        keystore::apply_llm_config_at(root, &settings("minimax", Some(" "))).unwrap();
        let active = keystore::read_active_settings_at(root);
        assert_eq!(active.model.as_deref(), Some("MiniMax-M3"));
        assert_eq!(active.base_url.as_deref(), Some("https://example.com/v1"));

        let mut config = settings("minimax", Some("custom-model"));
        keystore::apply_llm_config_at(root, &config).unwrap();
        config.model = None;
        config.base_url = Some(" ".to_owned());
        keystore::apply_llm_config_at(root, &config).unwrap();
        let active = keystore::read_active_settings_at(root);
        assert_eq!(active.model.as_deref(), Some("custom-model"));
        assert_eq!(
            active.base_url.as_deref(),
            Some(secrets::DEFAULT_MINIMAX_API_BASE)
        );
    }

    #[cfg(unix)]
    #[test]
    fn stops_the_sidecar_group_after_the_launcher_exits() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 30 &"]).stdout(Stdio::null());
        configure_process(&mut command);
        let mut child = command.spawn().unwrap();
        let pid = child.id();
        let wrapper_status = child.wait().unwrap();
        let worker_remained = signal_process_group(pid, "-0");
        stop_child(child, "test");

        assert!(wrapper_status.success());
        assert!(worker_remained);
        assert!(!signal_process_group(pid, "-0"));
    }
}
