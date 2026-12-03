#!/usr/bin/env python3
"""生成一份最小的合成中文 DOCX（OOXML = 一个 zip，只用标准库）。

用途：真机 smoke 的正例 fixture。刻意不用 python-docx，避免额外依赖；
内容全是我们自己写的假数据，不含任何真实文档。
"""
import sys
import zipfile

PARAGRAPHS = [
    "附件解析 smoke 中文正例",
    "第一段：验证真机上 JNI 调用能拿到中文 Markdown，而不是空正文或乱码。",
    "第二段：验证分档错误码不会把正常文档误判成 corrupt。",
    "第三段：标点、全角字符、换行都要完整保留。",
]

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""

RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""


def document_xml(paragraphs):
    body = "".join(
        '<w:p><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>' % p for p in paragraphs
    )
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/'
        'wordprocessingml/2006/main"><w:body>%s</w:body></w:document>' % body
    )


def main(out_path):
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        z.writestr("word/document.xml", document_xml(PARAGRAPHS))
    print("wrote %s (%d bytes)" % (out_path, len(open(out_path, "rb").read())))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "fixture_zh.docx")
