package io.jingluo.attachment;

/**
 * 引擎无关的附件解析入口（原生侧实现见 poc/attachment-native/src/lib.rs）。
 *
 * <p>JNI 符号固定为 {@code Java_io_jingluo_attachment_NativeParser_parse}，
 * 只要包名/类名/方法名/参数类型不变，换解析引擎不需要改客户端一行代码。
 *
 * <p>返回约定：
 * <ul>
 *   <li>成功：Markdown 正文</li>
 *   <li>失败：{@code ERR:<code>:<message>}，code 取 encrypted / corrupt / unsupported /
 *       too-large / no-capability 五档</li>
 *   <li>空正文：{@code ERR:no-capability:no-extractable-text}（不会返回空串冒充成功）</li>
 * </ul>
 */
public final class NativeParser {

    static {
        System.loadLibrary("attachment_native");
    }

    private NativeParser() {}

    /**
     * @param name  文件名（含扩展名，可空串）；当前后端按内容嗅探格式
     * @param bytes 原始字节，非 null
     * @return Markdown 正文或 {@code ERR:<code>:<message>}
     */
    public static native String parse(String name, byte[] bytes);
}
