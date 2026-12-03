//! A/B 对照组入口，接口与退出码语义与 xberg-cli 完全一致。

use std::env;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: anydoc-cli <file>");
        return ExitCode::from(64);
    }
    let path = &args[1];

    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("READ_ERROR: {e}");
            return ExitCode::from(3);
        }
    };

    match anydoc::to_markdown_bytes(&bytes, None) {
        Ok(text) => {
            if text.trim().is_empty() {
                eprintln!("EXTRACT_ERROR: empty-content");
                return ExitCode::from(2);
            }
            println!("{text}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            let msg = e.to_string();
            let lower = msg.to_lowercase();
            if lower.contains("encrypt") || lower.contains("password") {
                eprintln!("ENCRYPTED: {msg}");
                return ExitCode::from(4);
            }
            eprintln!("EXTRACT_ERROR: {msg}");
            ExitCode::from(2)
        }
    }
}
