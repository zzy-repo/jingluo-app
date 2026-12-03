//! 宿主 ABI 最小运行验收：不跑 Android/iOS，只证明 C ABI 在本机能被真实调用。
//! 编译：gcc -I ../include host_abi_smoke.c ../../../target/fast/libattachment_native.a -o /tmp/abi -lpthread -ldl -lm
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "attachment.h"

static unsigned char *slurp(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char *buf = (unsigned char *)malloc((size_t)n);
    if (!buf) { fclose(f); return NULL; }
    *len = fread(buf, 1, (size_t)n, f);
    fclose(f);
    return buf;
}

int main(int argc, char **argv) {
    printf("engine_version=%s\n", jl_attachment_engine_version());

    char *empty = jl_attachment_parse(NULL, (const uint8_t *)"", 0);
    printf("empty_input=%s\n", empty ? empty : "(null)");
    jl_attachment_free(empty);

    char *nullp = jl_attachment_parse(NULL, NULL, 0);
    printf("null_ptr=%s\n", nullp ? nullp : "(null)");
    jl_attachment_free(nullp);
    jl_attachment_free(NULL); // 空指针释放必须安全

    int rc = 0;
    for (int i = 1; i < argc; i++) {
        size_t len = 0;
        unsigned char *buf = slurp(argv[i], &len);
        if (!buf) { printf("READ_FAIL %s\n", argv[i]); rc = 1; continue; }
        char *out = jl_attachment_parse(argv[i], buf, len);
        size_t out_len = out ? strlen(out) : 0;
        printf("--- %s (%zu B in) -> %zu B out ---\n", argv[i], len, out_len);
        if (out) {
            printf("%.240s%s\n", out, out_len > 240 ? " ...(truncated)" : "");
        }
        jl_attachment_free(out);
        free(buf);
    }
    return rc;
}
