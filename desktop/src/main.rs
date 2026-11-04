// agenv's PC window. `agenv desktop` starts the engine's loopback UI and runs this program with the
// page address on stdin, never on the command line, since another process of the same user can
// read a command line and the address carries the per-launch secret in its fragment. The window
// shows that one page and may navigate only within its origin. When the window closes the program
// exits and agenv stops the server; when agenv goes away, stdin ends and the window closes too.
// There is no engine here and no API of its own: every request goes to the same server agenv ui
// runs, under the same per-launch authorization.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::io::{BufRead, Read, Write};
use std::time::Instant;
use tauri::{webview::PageLoadEvent, WebviewUrl, WebviewWindowBuilder};

fn refuse(message: &str) -> ! {
    let _ = writeln!(std::io::stderr(), "agenv-desktop: {message}");
    std::process::exit(2)
}

fn main() {
    let start = Instant::now();
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).unwrap_or(0) == 0 {
        refuse("start the window with agenv desktop");
    }
    let url: tauri::Url = line.trim().parse().unwrap_or_else(|_| refuse("stdin did not carry the page address"));
    let port = match (url.scheme(), url.host_str(), url.port()) {
        ("http", Some("127.0.0.1"), Some(port)) => port,
        _ => refuse("the page address must be http://127.0.0.1:<port>/"),
    };
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            // agenv holds stdin open while it serves; its end means the server is gone.
            std::thread::spawn(move || {
                let mut rest = Vec::new();
                let _ = std::io::stdin().read_to_end(&mut rest);
                handle.exit(0);
            });
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.clone()))
                .title("agenv")
                .inner_size(1200.0, 800.0)
                .on_navigation(move |to| to.scheme() == "http" && to.host_str() == Some("127.0.0.1") && to.port() == Some(port))
                .on_page_load(move |_, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        let _ = writeln!(std::io::stdout(), "{{\"ready\":true,\"ms\":{},\"pid\":{}}}", start.elapsed().as_millis(), std::process::id());
                        let _ = std::io::stdout().flush();
                    }
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| refuse(&format!("the window could not start: {e}")));
}
