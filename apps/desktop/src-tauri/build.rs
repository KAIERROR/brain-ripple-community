const COMMANDS: &[&str] = &[
    "desktop_protocol",
    "server_connection",
    "set_server_url",
    "connect_retry",
    "desktop_login_start",
    "desktop_signed_out",
    "desktop_signed_in",
    "engine_status",
    "engine_login",
    "engine_models",
    "desktop_settings",
    "set_desktop_settings",
    "keep_awake_suggested",
    "quit_request",
    "bridge_status",
    "bridge_kept",
    "bridge_connect",
    "bridge_disconnect",
    "folders_list",
    "folder_pick",
    "folder_add",
    "folder_update",
    "folder_revoke",
    "folder_log",
    "extensions_list",
    "extension_set",
    "mcp_accept_tools",
    "notch_view",
    "notch_expand",
    "notch_collapse",
    "notch_resize",
    "notch_report",
    "notch_open_app",
    "confirm_human_click",
    "confirm_with_touch_id",
    "computer_use_get",
    "computer_use_set",
    "open_system_settings",
    "computer_use_active",
    "this_bridge",
    "desktop_key_new",
    "desktop_confirm",
    "agent_browser_state",
    "agent_browser_press",
    "vault_open",
    "work_limits_get",
    "work_limits_set",
];

fn check_server_addresses() {
    for name in ["BRAIN_RIPPLE_API", "BRAIN_RIPPLE_WEB"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    if std::env::var("PROFILE").as_deref() != Ok("release") {
        return;
    }
    for name in ["BRAIN_RIPPLE_API", "BRAIN_RIPPLE_WEB"] {
        let value = std::env::var(name).unwrap_or_default();
        let address = value
            .strip_prefix("https://")
            .or_else(|| value.strip_prefix("http://"))
            .unwrap_or_default();
        let host_ok = !address.is_empty()
            && address
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-._~:/[]%".contains(&byte));
        if !host_ok {
            panic!(
                "a release build needs {name} set to the server's http(s) address at build time \
                 (apps/desktop/scripts/build-internal.mjs); debug builds don't"
            );
        }
    }
}

fn pin_bundled_bridge() {
    use sha2::{Digest, Sha256};
    let script = std::path::Path::new("resources/bridge/bridge.mjs");
    let sha = std::fs::read(script)
        .map(|bytes| {
            Sha256::digest(&bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        })
        .unwrap_or_default();
    println!("cargo:rustc-env=BRAIN_RIPPLE_BRIDGE_SHA256={sha}");
    // Watch the file, or the nearest folder that exists so that its later creation reruns this (a path that does not
    // exist would rerun it on every build). With neither, a later bundle is missed and the pin stays empty: no Bridge.
    let watched = [
        "resources/bridge/bridge.mjs",
        "resources/bridge",
        "resources",
    ]
    .into_iter()
    .find(|path| std::path::Path::new(path).exists())
    .unwrap_or("build.rs");
    println!("cargo:rerun-if-changed={watched}");
}

fn main() {
    check_server_addresses();
    pin_bundled_bridge();
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
