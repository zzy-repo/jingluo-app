# Keep Expo module entry point and Rust JNI symbol owner in Release R8 builds.
-keep class expo.modules.specializedattachment.** { *; }
-keepnames class expo.modules.specializedattachment.** { *; }
-keep class io.jingluo.bridge.specialized.** { *; }

# Keep PdfBox-Android classes and encryption handlers used via reflection.
-keep class com.tom_roush.pdfbox.** { *; }
-keep class org.apache.pdfbox.** { *; }
-keep class com.tom_roush.pdfbox.pdmodel.encryption.** { *; }
-keep public class com.tom_roush.pdfbox.pdmodel.encryption.InvalidPasswordException { *; }
-dontwarn com.tom_roush.pdfbox.rendering.**
-dontwarn com.gemalto.jp2.JP2Decoder
-dontwarn com.gemalto.jp2.JP2Encoder
