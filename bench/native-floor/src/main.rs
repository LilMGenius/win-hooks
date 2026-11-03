// The work every native agenv launch does before the CLI runs (packaging/native-main.mjs): read
// the payload list and check each extracted file's sha256. Built as a plain Rust binary it shows
// the startup, size and memory floor a Rust port of the engine could reach, which task 41 compares
// with the Node single-executable binary doing the same check.
//   agenv-floor --payload <payload.json> --dir <extracted payload> [--hold]
use sha2::{Digest, Sha256};
use std::{env, fs, path::Path, process, thread, time::{Duration, Instant}};

fn main() {
    let start = Instant::now();
    let args: Vec<String> = env::args().collect();
    let arg = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let (payload, dir) = match (arg("--payload"), arg("--dir")) {
        (Some(p), Some(d)) => (p, d),
        _ => { eprintln!("usage: agenv-floor --payload <payload.json> --dir <extracted payload> [--hold]"); process::exit(2) }
    };
    let text = fs::read_to_string(&payload).unwrap_or_else(|e| { eprintln!("cannot read {payload}: {e}"); process::exit(5) });
    let list: serde_json::Value = serde_json::from_str(&text).unwrap_or_else(|e| { eprintln!("{payload} is not JSON: {e}"); process::exit(5) });
    let files = list["files"].as_object().unwrap_or_else(|| { eprintln!("{payload} has no files"); process::exit(5) });
    let mut bad = 0usize;
    for (rel, entry) in files {
        let expected = entry["sha256"].as_str().unwrap_or("");
        let actual = fs::read(Path::new(&dir).join(rel)).map(|b| format!("{:x}", Sha256::digest(&b))).unwrap_or_default();
        if actual != expected { bad += 1 }
    }
    println!("{{\"verified\":{},\"files\":{},\"mismatches\":{},\"ms\":{:.1}}}", bad == 0, files.len(), bad, start.elapsed().as_secs_f64() * 1000.0);
    if bad > 0 { process::exit(5) }
    if args.iter().any(|a| a == "--hold") { loop { thread::sleep(Duration::from_secs(3600)) } }
}
