//! 引擎无关的附件解析原生桥。
//!
//! 对外只有两套 ABI，**都不带引擎名**，换后端（anydoc / 别家）时调用方不动：
//!
//! 1. Android（JNI）
//!    `io.jingluo.attachment.NativeParser.parse(name: String, bytes: ByteArray): String`
//!    → `Java_io_jingluo_attachment_NativeParser_parse`
//! 2. iOS / 任意宿主（纯 C ABI，XCFramework 里导出）
//!    `char *jl_attachment_parse(const char *name, const uint8_t *bytes, size_t len)`
//!    `void  jl_attachment_free(char *s)`
//!    `const char *jl_attachment_engine_version(void)`
//!
//! 返回约定：
//!   - 成功：UTF-8 正文（JNI 里是 String，C 里是 NUL 结尾堆串，由 `jl_attachment_free` 释放）
//!   - 失败：`ERR:<code>:<message>`，`code` 只取五档
//!     `encrypted` / `corrupt` / `unsupported` / `too-large` / `no-capability`
//!   - 正文为空一律 `ERR:no-capability:no-extractable-text`，**绝不允许空正文 + 成功**
//!
//! 为什么错误码要显式映射：anydoc 的 `ConvertError` 本身是结构化的（6 个变体），
//! 直接 `to_string()` 再字符串嗅探会把所有失败压成 `corrupt`，上层就无法区分
//! 「加密」「不支持这个格式」「超限」——这三种用户的处置完全不同。

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_uchar};
use std::panic::{catch_unwind, AssertUnwindSafe};

use jni::objects::{JByteArray, JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;

/// 空正文（扫描件、纯图片页）——如实报「没有可抽取文本的能力」，不允许假成功。
const ERR_NO_TEXT: &str = "ERR:no-capability:no-extractable-text";

/// 引擎标识：只经 `jl_attachment_engine_version()` 在运行时暴露，不进任何类型名/函数名。
/// 与 Cargo.toml 里 `anydoc = "0.1"` 的实际解析版本保持一致（当前锁到 0.1.9）。
static ENGINE_VERSION: &str = "anydoc-0.1.9\0";

fn encode(code: &str, msg: impl AsRef<str>) -> String {
    format!("ERR:{code}:{}", msg.as_ref())
}

/// `anydoc::ConvertError` → 五档。变体到档位是一一对应的，不需要字符串嗅探；
/// 原始诊断信息（part / limit / detail）完整保留在 `ERR:<code>:` 之后。
fn classify(err: &anydoc::ConvertError) -> (&'static str, String) {
    use anydoc::ConvertError as E;
    match err {
        E::Encrypted => ("encrypted", "document is encrypted".to_string()),
        E::Unsupported(what) => ("unsupported", what.clone()),
        E::ResourceLimit { limit, detail } => ("too-large", format!("{limit}: {detail}")),
        E::Malformed { part, detail } => (
            "corrupt",
            match part {
                Some(p) => format!("{p}: {detail}"),
                None => detail.clone(),
            },
        ),
        // 结构里缺必需部件 = 文件本身坏了/被截断，不是「不支持」。
        E::MissingPart { part } => ("corrupt", format!("missing required part: {part}")),
        E::Io(e) => ("corrupt", format!("io: {e}")),
        // ConvertError 是 #[non_exhaustive]：新增变体时宁可退到 corrupt 并保留原文，
        // 也不允许编译期静默改变已上线的档位语义。
        other => ("corrupt", other.to_string()),
    }
}

/// 核心逻辑，两个 ABI 共用。
///
/// `name` 目前不参与解析：anydoc 按内容嗅探格式（`resolve_format`），
/// 只留作调用方契约的一部分，将来接需要文件名提示的引擎时直接用。
fn parse_bytes(name: &str, data: &[u8]) -> String {
    let _ = name;
    if data.is_empty() {
        return encode("corrupt", "empty-input");
    }
    match anydoc::to_markdown_bytes(data, None) {
        Ok(text) => {
            if text.trim().is_empty() {
                ERR_NO_TEXT.to_string()
            } else {
                text
            }
        }
        Err(e) => {
            let (code, msg) = classify(&e);
            encode(code, msg)
        }
    }
}

/// 跨 FFI 边界不能 unwind：任何 panic 都折成错误串返回。
fn parse_guarded(name: &str, data: &[u8]) -> String {
    match catch_unwind(AssertUnwindSafe(|| parse_bytes(name, data))) {
        Ok(s) => s,
        Err(_) => encode("corrupt", "panic inside parser"),
    }
}

fn to_jstring(env: &mut JNIEnv, value: String) -> jstring {
    match env.new_string(value) {
        Ok(s) => s.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Kotlin：`object NativeParser { init { System.loadLibrary("attachment_native") }
///                    external fun parse(name: String, bytes: ByteArray): String }`
#[no_mangle]
pub extern "system" fn Java_io_jingluo_attachment_NativeParser_parse(
    mut env: JNIEnv,
    _class: JClass,
    name: JString,
    bytes: JByteArray,
) -> jstring {
    let file_name: String = match env.get_string(&name) {
        Ok(s) => s.into(),
        Err(e) => return to_jstring(&mut env, encode("corrupt", format!("jni-arg:bad-name:{e}"))),
    };

    let data: Vec<u8> = match env.convert_byte_array(&bytes) {
        Ok(v) => v,
        Err(e) => {
            return to_jstring(&mut env, encode("corrupt", format!("jni-arg:bad-bytes:{e}")))
        }
    };

    to_jstring(&mut env, parse_guarded(&file_name, &data))
}

/// C ABI：解析。返回的串归调用方所有，必须用 `jl_attachment_free` 释放。
///
/// # Safety
/// `bytes` 必须指向至少 `len` 字节的可读内存；`name` 必须是 NUL 结尾串或空指针。
#[no_mangle]
pub unsafe extern "C" fn jl_attachment_parse(
    name: *const c_char,
    bytes: *const c_uchar,
    len: usize,
) -> *mut c_char {
    let file_name = if name.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(name) }
            .to_string_lossy()
            .into_owned()
    };
    let data: &[u8] = if bytes.is_null() || len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(bytes, len) }
    };

    let out = parse_guarded(&file_name, data);
    match CString::new(out) {
        Ok(c) => c.into_raw(),
        // 正文里含 NUL 无法表达成 C 字符串：如实降级为 no-capability，不截断冒充成功。
        Err(_) => CString::new(ERR_NO_TEXT)
            .expect("static str has no NUL")
            .into_raw(),
    }
}

/// C ABI：释放 `jl_attachment_parse` 返回的串。空指针安全。
///
/// # Safety
/// `s` 必须来自 `jl_attachment_parse`，且只能释放一次。
#[no_mangle]
pub unsafe extern "C" fn jl_attachment_free(s: *mut c_char) {
    if !s.is_null() {
        unsafe { drop(CString::from_raw(s)) };
    }
}

/// C ABI：当前后端标识，形如 `"anydoc-0.1.9"`。返回静态内存，调用方不得释放。
#[no_mangle]
pub extern "C" fn jl_attachment_engine_version() -> *const c_char {
    ENGINE_VERSION.as_ptr() as *const c_char
}
