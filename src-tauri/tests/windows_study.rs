//! 由 scripts/test-windows-native.mjs 在独立进程、独立 WebView2 目录中运行。
#![cfg(windows)]

#[path = "../src/windows_study.rs"]
mod windows_study;

use std::{env, path::PathBuf, thread, time::Duration};
use tauri::{
    utils::config::AppDirectoriesOverride, Manager, PhysicalPosition, PhysicalSize, RunEvent,
};

fn until(note: &str, ready: impl Fn() -> bool) {
    for _ in 0..150 {
        if ready() {
            return;
        }
        thread::sleep(Duration::from_millis(80));
    }
    panic!("{note}");
}

fn exercise(handle: &tauri::AppHandle, phase: &str) {
    let main = handle.get_webview_window("main").unwrap();
    until("本地测试主页未加载", || {
        main.url().unwrap().fragment() == Some("fixture-ready")
    });
    let dpi = main.scale_factor().unwrap();
    let normal: PhysicalSize<u32> = tauri::LogicalSize::new(640., 600.).to_physical(dpi);
    let work = *main.primary_monitor().unwrap().unwrap().work_area();
    let position = PhysicalPosition::new(work.position.x + 25, work.position.y + 35);
    println!(
        "{phase} {:?} {:?} work={:?} maximized={:?}",
        main.outer_position(),
        main.inner_size(),
        work,
        main.is_maximized()
    );
    match phase {
        "resize" | "embedded" => {
            main.set_size(normal).unwrap();
            main.set_position(position).unwrap();
            until("设置大小和位置", || {
                main.inner_size().unwrap() == normal && main.outer_position().unwrap() == position
            });
            main.eval(r#"Promise.all(Array.from({length: 5}, () => window.__TAURI_INTERNALS__.invoke('open_study_window')))
              .then(() => location.hash = 'opened', () => location.hash = 'failed')"#).unwrap();
            until("主窗口并发调用没有全部成功", || {
                main.url().unwrap().fragment() == Some("opened")
            });
            let review = handle.get_webview_window("study-review").unwrap();
            assert_eq!(handle.webview_windows().len(), 2);
            until(
                "复习页未就绪或读取到了主窗口的存储",
                || review.url().unwrap().fragment() == Some("review-ready"),
            );
            review.minimize().unwrap();
            until("最小化复习窗口", || review.is_minimized().unwrap());
            main.eval("window.__TAURI_INTERNALS__.invoke('open_study_window')")
                .unwrap();
            until("唤回复习窗口", || !review.is_minimized().unwrap());
            review.close().unwrap();
            until("关闭复习窗口", || {
                handle.get_webview_window("study-review").is_none()
            });
            main.eval("window.__TAURI_INTERNALS__.invoke('open_study_window')")
                .unwrap();
            until("重新打开复习窗口", || {
                handle
                    .get_webview_window("study-review")
                    .is_some_and(|r| r.url().unwrap().fragment() == Some("review-ready"))
            });
        }
        "maximize" => {
            assert_eq!(main.inner_size().unwrap(), normal);
            assert_eq!(main.outer_position().unwrap(), position);
            assert_eq!(handle.webview_windows().len(), 1);
            main.maximize().unwrap();
            until("最大化", || main.is_maximized().unwrap());
        }
        "restore" => {
            assert!(main.is_maximized().unwrap());
            main.unmaximize().unwrap();
            until("还原普通窗口", || {
                !main.is_maximized().unwrap() && main.inner_size().unwrap() == normal
            });
            assert_eq!(main.outer_position().unwrap(), position);
        }
        "small" => {
            let size = main.inner_size().unwrap().to_logical::<u32>(dpi);
            assert!(size.width >= 360 && size.height >= 560);
        }
        "detached" => {
            let p = main.outer_position().unwrap();
            let s = main.outer_size().unwrap();
            assert!(main.is_visible().unwrap() && !main.is_maximized().unwrap());
            assert!(p.x >= work.position.x && p.y >= work.position.y);
            assert!((p.x - work.position.x) as u32 + s.width <= work.size.width);
            assert!((p.y - work.position.y) as u32 + s.height <= work.size.height);
        }
        _ => panic!("unexpected phase"),
    }
    main.close().unwrap();
}

#[test]
#[ignore = "需 WebView2 与本机隔离测试页，使用 node scripts/test-windows-native.mjs"]
fn webview2() {
    let port = env::var("STUDY_TEST_PORT").unwrap().parse::<u16>().unwrap();
    let phase = env::var("STUDY_TEST_PHASE").unwrap();
    assert_eq!(tauri::is_dev(), phase != "embedded");
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
    let dir = PathBuf::from(env::var_os("STUDY_TEST_DIR").unwrap())
        .canonicalize()
        .unwrap();
    assert_eq!(dir.parent().unwrap(), root.canonicalize().unwrap());
    assert!(dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("study-qa-"));
    let mut context = tauri::generate_context!();
    context.config_mut().app.app_directories_override = Some(AppDirectoriesOverride::Root(dir));
    context.config_mut().build.dev_url = Some(format!("http://127.0.0.1:{port}").parse().unwrap());
    if phase == "embedded" {
        // 内嵌资源测试的主视图也加载只读页，绕开正式入口的联网和令牌恢复。
        context.config_mut().app.windows[0].url =
            tauri::WebviewUrl::App("windows-review.html".into());
    }
    // 只注册被测命令，不加载密钥库、文件系统或更新服务。
    let app = windows_study::configure(tauri::Builder::default().any_thread())
        .on_page_load(|page, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            if page.label() == "main" {
                page.eval(
                    "localStorage.setItem('main-only','fixture'); location.hash = 'fixture-ready'",
                )
                .unwrap();
            } else {
                page.eval(
                    r#"const timer = setInterval(() => {
                    if (!localStorage.getItem('main-only') && document.querySelector('.meta b')) {
                        clearInterval(timer); history.replaceState(null, '', '#review-ready');
                    }
                }, 50);"#,
                )
                .unwrap();
            }
        })
        .invoke_handler(tauri::generate_handler![windows_study::open_study_window])
        .build(context)
        .unwrap();
    let status = app.run_return(move |handle, event| {
        if let RunEvent::Ready = event {
            let handle = handle.clone();
            let phase = phase.clone();
            thread::spawn(move || {
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    exercise(&handle, &phase)
                }))
                .is_err()
                {
                    handle.exit(1);
                }
            });
        }
    });
    assert_eq!(status, 0);
}
