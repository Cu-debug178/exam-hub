use std::sync::Mutex;
use tauri::{
    webview::NewWindowResponse, Builder, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent, Wry,
};
use tauri_plugin_window_state::{StateFlags, WindowExt};

const REVIEW: &str = "study-review";
const PAGE: &str = "windows-review.html";

pub fn configure(builder: Builder<Wry>) -> Builder<Wry> {
    let bounds = StateFlags::SIZE | StateFlags::POSITION;
    builder
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(|label| label == "main")
                .with_state_flags(bounds | StateFlags::MAXIMIZED)
                .skip_initial_state("main")
                .build(),
        )
        .setup(move |app| {
            if let Some(main) = app.get_webview_window("main") {
                // 先校正普通窗口，再最大化，避免点“还原”时退回已拔掉的屏幕。
                let _ = main.restore_state(bounds);
                let _ = fit_window(&main.as_ref().window());
                let _ = main.restore_state(StateFlags::MAXIMIZED);
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(true) | WindowEvent::ScaleFactorChanged { .. } => {
                let _ = fit_window(window);
            }
            WindowEvent::Destroyed if window.label() == "main" => {
                if let Some(review) = window.get_webview_window(REVIEW) {
                    let _ = review.destroy();
                }
            }
            _ => {}
        })
}

// 同一进程只有一个固定标签。串行创建，避免两次 IPC 在窗口注册完成前同时通过检查。
static OPENING: Mutex<()> = Mutex::new(());

#[tauri::command]
pub async fn open_study_window(window: WebviewWindow) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("仅主窗口可打开复习窗口");
    }
    let _guard = OPENING.lock().map_err(|_| "复习窗口暂不可用")?;
    show_review(&window).map_err(|_| "复习窗口打开失败")
}

fn show_review(main: &WebviewWindow) -> tauri::Result<()> {
    if let Some(review) = main.get_webview_window(REVIEW) {
        if review.is_minimized()? {
            review.unminimize()?;
        }
        fit_window(&review.as_ref().window())?;
        review.show()?;
        return review.set_focus();
    }

    // 不接收前端 URL、题库或凭据。独立 WebView2 用户目录隔离同源存储及站点数据。
    let mut page = main.url()?;
    page.set_path(PAGE);
    page.set_query(None);
    page.set_fragment(None);
    let review = WebviewWindowBuilder::new(main.app_handle(), REVIEW, WebviewUrl::App(PAGE.into()))
        .title("ExamHub · 只读复习")
        .data_directory(main.path().app_local_data_dir()?.join(REVIEW))
        .on_navigation(move |url| url == &page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .inner_size(740., 800.)
        .min_inner_size(360., 560.)
        .visible(false)
        .build()?;
    if main.get_webview_window("main").is_none() {
        return review.destroy();
    }
    let _ = fit_window(&review.as_ref().window());
    review.show()?;
    review.set_focus()
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

impl Rect {
    fn overlap(self, other: Self) -> u64 {
        fn length(a: i32, w: u32, b: i32, v: u32) -> u64 {
            let end = (a as i64 + w as i64).min(b as i64 + v as i64);
            (end - a.max(b) as i64).max(0) as u64
        }
        length(self.pos.x, self.size.width, other.pos.x, other.size.width)
            * length(self.pos.y, self.size.height, other.pos.y, other.size.height)
    }

    fn fit(self, areas: &[Self]) -> Option<Self> {
        let areas = areas
            .iter()
            .filter(|a| a.size.width > 0 && a.size.height > 0);
        let primary = areas.clone().next()?;
        let best = areas.max_by_key(|a| self.overlap(**a))?;
        let area = if self.overlap(*best) == 0 {
            primary
        } else {
            best
        };
        let width = self.size.width.min(area.size.width);
        let height = self.size.height.min(area.size.height);
        let x = self.pos.x.clamp(
            area.pos.x,
            area.pos.x.saturating_add_unsigned(area.size.width - width),
        );
        let y = self.pos.y.clamp(
            area.pos.y,
            area.pos
                .y
                .saturating_add_unsigned(area.size.height - height),
        );
        Some(Self {
            pos: (x, y).into(),
            size: (width, height).into(),
        })
    }
}

fn fit_window(window: &Window) -> tauri::Result<()> {
    if window.is_minimized()? || window.is_maximized()? || window.is_fullscreen()? {
        return Ok(());
    }
    let current = Rect {
        pos: window.outer_position()?,
        size: window.outer_size()?,
    };
    // 使用物理坐标和工作区（扣除任务栏），负坐标的左侧/上方显示器同样有效。
    let areas: Vec<_> = window
        .primary_monitor()?
        .into_iter()
        .chain(window.available_monitors()?)
        .map(|m| Rect {
            pos: m.work_area().position,
            size: m.work_area().size,
        })
        .collect();
    // 插件保存物理像素，换到高 DPI 屏时旧尺寸可能比最小逻辑尺寸更小。
    let inner = window.inner_size()?;
    let frame_w = current.size.width.saturating_sub(inner.width);
    let frame_h = current.size.height.saturating_sub(inner.height);
    let minimum: PhysicalSize<u32> =
        LogicalSize::new(360., 560.).to_physical(window.scale_factor()?);
    let desired = Rect {
        pos: current.pos,
        size: PhysicalSize::new(
            inner.width.max(minimum.width) + frame_w,
            inner.height.max(minimum.height) + frame_h,
        ),
    };
    let Some(target) = desired.fit(&areas) else {
        return Ok(());
    };
    if current.size != target.size {
        window.set_size(PhysicalSize::new(
            target.size.width.saturating_sub(frame_w).max(1),
            target.size.height.saturating_sub(frame_h).max(1),
        ))?;
    }
    if current.pos != target.pos {
        window.set_position(target.pos)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, w: u32, h: u32) -> Rect {
        Rect {
            pos: (x, y).into(),
            size: (w, h).into(),
        }
    }

    #[test]
    fn restore_to_largest_overlap_or_primary_work_area() {
        let main = rect(0, 40, 1920, 1040);
        let left = rect(-1440, -180, 1440, 900);
        let normal = rect(-1400, -100, 800, 750);
        assert_eq!(normal.fit(&[main, left]), Some(normal));
        assert_eq!(normal.fit(&[main]), Some(rect(0, 40, 800, 750)));
        assert_eq!(
            rect(-800, -240, 900, 700).fit(&[main, left]),
            Some(rect(-900, -180, 900, 700))
        );
        assert_eq!(
            rect(1918, 1079, 800, 700).fit(&[main]),
            Some(rect(1120, 380, 800, 700))
        );
        assert_eq!(rect(0, -200, 3840, 2160).fit(&[main]), Some(main));
        assert_eq!(normal.fit(&[]), None);
    }
}
