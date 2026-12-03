package io.jingluo.attachment.smoke;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

import io.jingluo.attachment.NativeParser;

/**
 * 真机 smoke：只做四件事，全部走 AAR 里那份 classes.jar + libattachment_native.so。
 *
 * <pre>
 * ZH_DOCX   中文 DOCX 正例（期望 OK + 中文 Markdown）
 * EMPTY     空字节（期望 ERR:corrupt:empty-input）
 * TRUNCATED 截断的 DOCX（期望 ERR:corrupt:... 或 ERR:unsupported:...）
 * GARBAGE   非文档字节（期望 ERR:unsupported:...）
 * </pre>
 *
 * 结果一行一条打到 logcat（tag=ATTACH_SMOKE），宿主用 adb logcat 取。
 * 不写文件、不申请权限、不发网络请求。
 */
public class MainActivity extends Activity {

    private static final String TAG = "ATTACH_SMOKE";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TextView tv = new TextView(this);
        tv.setTextSize(11f);
        setContentView(tv);

        StringBuilder sb = new StringBuilder();

        // L1：类加载 + loadLibrary（静态块）
        try {
            Class.forName("io.jingluo.attachment.NativeParser");
            sb.append("LOAD_LIB=OK\n");
        } catch (Throwable t) {
            sb.append("LOAD_LIB=FAIL ").append(t).append('\n');
        }

        byte[] docx = readAsset("fixture_zh.docx");
        sb.append("FIXTURE_BYTES=").append(docx == null ? -1 : docx.length).append('\n');

        sb.append(check("ZH_DOCX", "fixture_zh.docx", docx, false));
        sb.append(check("EMPTY", "empty.docx", new byte[0], true));

        int cut = docx == null ? 0 : Math.min(200, docx.length);
        byte[] truncated = new byte[cut];
        if (docx != null && cut > 0) {
            System.arraycopy(docx, 0, truncated, 0, cut);
        }
        sb.append(check("TRUNCATED", "truncated.docx", truncated, true));
        sb.append(check("GARBAGE", "not-a-document.bin",
                "this is definitely not a document".getBytes(), true));

        String report = sb.toString();
        tv.setText(report);
        for (String line : report.split("\n")) {
            Log.i(TAG, line);
        }
        Log.i(TAG, "DONE");
    }

    private String check(String label, String name, byte[] bytes, boolean expectErr) {
        try {
            String r = NativeParser.parse(name, bytes);
            if (r == null) {
                return label + "=NULL\n";
            }
            if (r.startsWith("ERR:")) {
                return label + "=" + (expectErr ? "EXPECTED_ERR " : "UNEXPECTED_ERR ") + r + "\n";
            }
            String head = r.substring(0, Math.min(60, r.length())).replace('\n', ' ');
            return label + "=OK len=" + r.length() + " head=" + head + "\n";
        } catch (Throwable t) {
            return label + "=THROW " + t + "\n";
        }
    }

    private byte[] readAsset(String name) {
        try (InputStream in = getAssets().open(name);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } catch (Throwable t) {
            Log.e(TAG, "asset missing: " + name + " " + t);
            return null;
        }
    }
}
