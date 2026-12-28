// 发布版隐藏 Windows 控制台，开发时保留诊断输出。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    exam_hub_lib::run();
}
