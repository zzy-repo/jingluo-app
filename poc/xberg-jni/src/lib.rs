//! 最薄 JNI 面：一个函数，字符串进字符串出。
//!
//! 设计约束（来自 Attachment SDK 的 ParserPort）：
//!   - 只暴露「字节 + 文件名 -> Markdown 或错误码」这一件事，不暴露 xberg 的类型。
//!   - 不 panic 跨 FFI：任何错误都编码成 `ERR:<code>:<message>` 返回给 Kotlin/Swift，
//!     由上层翻译成 ParserErrorCode 的既有五档（encrypted/corrupt/unsupported/too-large/no-capability）。
//!   - 二进制数据走 byte[] 而不是文件路径：移动端原件在应用沙盒里，JS 侧可能只有内存字节，
//!     少一次落盘就少一次「系统清缓存导致原件丢失」的风险。
//!
//! 对应 Kotlin 侧：
//!   object Xberg { init { System.loadLibrary("xberg_jni") }
//!                  external fun nativeExtract(name: String, bytes: ByteArray): String }

use jni::objects::{JByteArray, JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;

/// 把 Rust 侧的字符串安全地转成 Java String；失败时返回空指针（Java 侧会收到 null）。
fn to_jstring(env: &mut JNIEnv, value: String) -> jstring {
    match env.new_string(value) {
        Ok(s) => s.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Kotlin: `io.jingluo.xbergpoc.Xberg.nativeExtract(name: String, bytes: ByteArray): String`
#[no_mangle]
pub extern "system" fn Java_io_jingluo_xbergpoc_Xberg_nativeExtract(
    mut env: JNIEnv,
    _class: JClass,
    name: JString,
    bytes: JByteArray,
) -> jstring {
    let file_name: String = match env.get_string(&name) {
        Ok(s) => s.into(),
        Err(e) => return to_jstring(&mut env, format!("ERR:usage:bad-name:{e}")),
    };

    let data: Vec<u8> = match env.convert_byte_array(&bytes) {
        Ok(v) => v,
        Err(e) => return to_jstring(&mut env, format!("ERR:usage:bad-bytes:{e}")),
    };

    if data.is_empty() {
        return to_jstring(&mut env, "ERR:corrupt:empty-input".to_string());
    }

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return to_jstring(&mut env, format!("ERR:no-capability:runtime:{e}")),
    };

    let config = xberg::ExtractionConfig::default();

    // 同 xberg-cli：1.5.5 的入口是 extract(ExtractInput, &config)。
    // 直接构造结构体，让 filename 承担 MIME 检测（from_bytes() 强制要 MIME，我们只有名字）。
    let input = xberg::ExtractInput {
        kind: xberg::ExtractInputKind::Bytes,
        bytes: Some(data),
        uri: None,
        mime_type: None,
        filename: Some(file_name),
        config: None,
    };

    match rt.block_on(xberg::extract(input, &config)) {
        Ok(result) => {
            // 批量容器取第一条（单文件场景）。
            let text = result
                .results
                .first()
                .map(|doc| doc.content.clone())
                .unwrap_or_default();
            if text.trim().is_empty() {
                // 扫描件无文本层必须如实报 no-capability，禁止假成功。
                to_jstring(
                    &mut env,
                    "ERR:no-capability:no-extractable-text".to_string(),
                )
            } else {
                to_jstring(&mut env, text)
            }
        }
        Err(e) => {
            let msg = e.to_string();
            let lower = msg.to_lowercase();
            let code = if lower.contains("encrypt") || lower.contains("password") {
                "encrypted"
            } else if lower.contains("unsupported") || lower.contains("unknown format") {
                "unsupported"
            } else if lower.contains("too large") || lower.contains("size limit") {
                "too-large"
            } else {
                "corrupt"
            };
            to_jstring(&mut env, format!("ERR:{code}:{msg}"))
        }
    }
}
