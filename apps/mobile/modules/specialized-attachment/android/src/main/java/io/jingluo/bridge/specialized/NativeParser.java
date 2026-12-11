package io.jingluo.bridge.specialized;

/** JNI symbol owner. Keep this FQCN synchronized with the Rust bridge. */
public final class NativeParser {
    static { System.loadLibrary("jl_native"); }
    private NativeParser() {}

    public static native int abiVersion();
    public static native String formats();
    public static native String engineVersion(String format);
    public static native String parseLab(String format, byte[] bytes, int maxChars, String cacheDirectory);
}
