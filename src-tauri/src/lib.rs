mod secure_token;
#[cfg(windows)]
mod windows_study;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default()
        // 随包题库由 WebView 直接读取，文件权限仅用于缓存更新后的题库 JSON。
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            secure_token::secure_token_get,
            secure_token::secure_token_set,
            secure_token::secure_token_delete,
            #[cfg(windows)]
            windows_study::open_study_window,
        ]);

    #[cfg(windows)]
    let builder = windows_study::configure(builder);
    #[cfg(all(desktop, not(windows)))]
    let builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());

    // active 是应用自己的开关。默认不注册桌面更新与安装后重启插件，避免误用占位公钥。
    #[cfg(desktop)]
    let builder = if context
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("active"))
        .and_then(|active| active.as_bool())
        .unwrap_or(false)
    {
        builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
    } else {
        builder
    };

    builder.run(context).expect("ExamHub 启动失败");
}
