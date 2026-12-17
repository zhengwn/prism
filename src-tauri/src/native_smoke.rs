//! Debug-only native WebView probe. No test IPC commands in either binary.
use std::path::PathBuf;
use tauri::{webview::PageLoadEvent, Listener, Wry};

pub fn root() -> PathBuf {
    let dir = PathBuf::from(
        std::env::var_os("PRISM_DATA_DIR").expect("native smoke needs an isolated profile"),
    );
    assert!(dir.is_absolute() && dir.join(".native-smoke").is_file());
    dir
}

pub fn attach(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let dir = root();
    let port = std::env::var("PRISM_FIXTURE_PORT")
        .expect("local fixture port missing")
        .parse::<u16>()
        .expect("invalid port");
    let script =
        include_str!("../tests/native/probe.js").replace("__FIXTURE_PORT__", &port.to_string());
    builder.on_page_load(move |view, payload| {
        if view.label() != "main" || !matches!(payload.event(), PageLoadEvent::Finished) {
            return;
        }
        use tauri::Manager;
        let app = view.app_handle().clone();
        let path = dir.join("native-result.json");
        view.once("prism-native-result", move |event| {
            std::fs::write(path, event.payload()).expect("cannot record test result");
            app.exit(0);
        });
        view.eval(&script).expect("cannot run native smoke probe");
    })
}
