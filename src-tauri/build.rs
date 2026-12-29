fn main() {
    // 本地自定义命令默认不受窗口权限限制。设备令牌只授权给主窗口。
    let manifest = tauri_build::AppManifest::new().commands(&[
        "secure_token_get",
        "secure_token_set",
        "secure_token_delete",
        "open_study_window",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("生成 Tauri 权限清单失败");
}
