/*
 * attachment-native 的 C ABI（iOS / macOS / 任意宿主用）。
 *
 * Android 走 JNI，不包含本头文件的任何内容：
 *   package io.jingluo.attachment
 *   object NativeParser { external fun parse(name: String, bytes: ByteArray): String }
 *   System.loadLibrary("attachment_native")
 *
 * 链接：libattachment_native.a（XCFramework: libattachment_native.xcframework）
 *
 * 返回约定（三处一致：JNI / C ABI / 上层 Kotlin-Swift）：
 *   成功  -> 正文（UTF-8；C 侧为 NUL 结尾堆串）
 *   失败  -> "ERR:<code>:<message>"，code 只取五档
 *            encrypted | corrupt | unsupported | too-large | no-capability
 *   空正文 -> "ERR:no-capability:no-extractable-text"（绝不空正文 + 成功）
 */
#ifndef JL_ATTACHMENT_H
#define JL_ATTACHMENT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * 解析内存字节。
 *
 * name  : 文件名（可含扩展名），可为 NULL；当前后端按内容嗅探格式，name 仅作契约保留。
 * bytes : 输入字节；len 为 0 或 bytes 为 NULL 时按空输入处理（返回 ERR:corrupt:empty-input）。
 * 返回  : NUL 结尾 UTF-8 串，可能以 "ERR:" 开头。**必须**用 jl_attachment_free 释放。
 *         返回 NULL 仅在内存分配真的失败时出现。
 */
char *jl_attachment_parse(const char *name, const uint8_t *bytes, size_t len);

/* 释放 jl_attachment_parse 返回的串。NULL 安全，同一指针只能释放一次。 */
void jl_attachment_free(char *s);

/*
 * 当前解析后端标识，例如 "anydoc-0.1.9"。
 * 返回静态内存，调用方不得释放、不得修改；引擎名只在运行时经此函数暴露。
 */
const char *jl_attachment_engine_version(void);

#ifdef __cplusplus
}
#endif

#endif /* JL_ATTACHMENT_H */
