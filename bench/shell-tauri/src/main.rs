// Task 41's Tauri v2 candidate: one window that loads the agenv ui address given as the last
// argument and prints, once the page has loaded, how long that took from process start.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::time::Instant;
use tauri::{webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};

fn main() {
    let start = Instant::now();
    let url: tauri::Url = std::env::args().last().and_then(|a| a.parse().ok()).expect("pass the agenv ui address");
    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.clone()))
                .inner_size(1280.0, 800.0)
                .on_page_load(move |_, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        println!("{{\"shell\":\"tauri\",\"ready\":true,\"ms\":{},\"pid\":{}}}", start.elapsed().as_millis(), std::process::id());
                    }
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri failed to run");
}
