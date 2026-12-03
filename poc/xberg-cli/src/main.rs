//! PoC 统一入口：`xberg-cli <file>` -> stdout 输出 Markdown 正文。
//!
//! 退出码是 A/B harness 判定的一部分，必须区分：
//!   0 成功（stdout 为正文）
//!   2 引擎拒答（无法提取 / 扫描件无文本层）—— 禁止返回空正文冒充成功
//!   3 读文件失败
//!   4 加密
//!   64 用法错误
//!
//! 之所以把错误也做成非零退出码而不是空输出：扫描版 PDF 必须「明确提示无法提取」，
//! 空 stdout + exit 0 会让上游误判成「解析成功但内容为空」。

use std::env;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: xberg-cli <file>");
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

    // 移动端必须限制线程数：默认 worker 数 = CPU 核数，在手机上会和 UI 线程抢核。
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("RUNTIME_ERROR: {e}");
            return ExitCode::from(2);
        }
    };

    let config = xberg::ExtractionConfig::default();

    // xberg 1.5.5 的公开入口是 extract(ExtractInput, &config)，没有 extract_bytes。
    // ExtractInput 直接构造而不是用 from_bytes()：后者强制要求 MIME，
    // 而我们只有文件名；filename 字段本身参与 MIME 检测（types.rs:220 注释）。
    let file_name = path.rsplit('/').next().unwrap_or(path.as_str()).to_string();
    let input = xberg::ExtractInput {
        kind: xberg::ExtractInputKind::Bytes,
        bytes: Some(bytes),
        uri: None,
        mime_type: None,
        filename: Some(file_name),
        config: None,
    };

    match rt.block_on(xberg::extract(input, &config)) {
        Ok(result) => {
            // extract() 返回的是批量容器：ExtractionResult { results: Vec<ExtractedDocument>, .. }
            // 单文件场景取第一条；正文在 ExtractedDocument.content。
            let text = result
                .results
                .first()
                .map(|doc| doc.content.clone())
                .unwrap_or_default();
            if text.trim().is_empty() {
                // 空正文一律当拒答处理，绝不让它变成「成功」。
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
