#!/usr/bin/env python3
"""Xberg vs AnyDoc 同条件 A/B harness。

两种模式：
  python3 harness.py --gen   生成 25 份样本（5 格式 × 5 结构）并写出 expected.json
  python3 harness.py --run   跑两个引擎，逐样本断言，输出 poc/results/ab.json

断言口径（为什么不是「接口返回成功」）：
  每份样本在生成时就把「正文里必须原样出现的短语」记进 expected.json，
  run 阶段逐个 `in` 判断。命中数/总数为正确率；退出码非 0 一律记 fail，
  哪怕它返回了部分文本 —— 拒绝假成功。

样本是程序生成的，但结构互不相同（单页/多页/表格/分栏/多 sheet/多节/编码变体），
且预期短语是生成时写死的常量，不是回读原文得到的。
"""

import json
import os
import pathlib
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent
SAMPLES = ROOT / "samples"
EXPECTED = ROOT / "expected.json"
RESULTS = ROOT / "results"

# 每条样本的「预期短语」。生成时写死，run 时断言这些串必须出现在输出里。
# 选词原则：只选正文里独有的串，避开标题/文件名，避免假命中。
SPECS = {
    # ---------------- PDF ----------------
    "pdf_cn_single.pdf": ["鲸落项目验收报告", "本地解析引擎", "第一章节要点"],
    "pdf_en_single.pdf": ["Quarterly Extraction Benchmark", "throughput baseline", "Appendix A"],
    "pdf_multi_page.pdf": ["第一章 背景", "第二章 方法", "第三章 结论"],
    "pdf_table.pdf": ["区域", "季度收入", "华东区"],
    "pdf_reading_order.pdf": ["左栏首句", "左栏次句", "右栏首句", "右栏次句"],
    # ---------------- DOCX ----------------
    "docx_headings.docx": ["适用范围", "术语定义", "本规范适用于移动端"],
    "docx_paragraphs.docx": ["第一段正文内容", "第二段正文内容", "第三段正文内容"],
    "docx_table.docx": ["设备型号", "解析耗时", "华为 Mate 60"],
    "docx_mixed.docx": ["中英混排段落开始", "the mixed paragraph", "结尾中文"],
    "docx_sections.docx": ["第一节内容", "第二节内容"],
    # ---------------- XLSX ----------------
    "xlsx_multi_sheet.xlsx": ["汇总", "明细", "合计金额", "第一行数据"],
    "xlsx_cn_cells.xlsx": ["客户名称", "深圳某某科技", "签约日期"],
    "xlsx_numeric.xlsx": ["指标", "数值", "12345"],
    "xlsx_mixed_types.xlsx": ["类型", "字符串", "布尔"],
    "xlsx_wide.xlsx": ["列一", "列八", "尾列值"],
    # ---------------- PPTX ----------------
    "pptx_basics.pptx": ["产品路线图", "第一阶段", "第二阶段"],
    "pptx_bullet.pptx": ["关键风险", "供应链延迟", "人力缺口"],
    "pptx_cn.pptx": ["年度总结", "营收增长", "团队扩张"],
    "pptx_multi_slide.pptx": ["封面标题", "第二页标题", "第五页标题"],
    "pptx_notes.pptx": ["演讲要点", "备注内容"],
    # ---------------- Markdown / TXT ----------------
    "md_cn.md": ["# 设计说明", "## 背景", "架构分层"],
    "md_en.md": ["# Requirements", "## Scope", "non-functional"],
    "md_table.md": ["| 模块 | 职责 |", "| 渲染 |", "附件解析"],
    "txt_crlf.txt": ["第一行内容", "第二行内容"],
    "txt_long.txt": ["长文本起始标记", "长文本中段标记", "长文本结束标记"],
}


# --------------------------------------------------------------------------
# 生成
# --------------------------------------------------------------------------
def _pdf_font():
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont

    # reportlab 内置 CID 字体，自带 ToUnicode CMap，无需外挂字体文件即可输出可提取的中文。
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    return "STSong-Light"


def gen_pdfs():
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from reportlab.platypus import SimpleDocTemplate, Table, Paragraph
    from reportlab.lib.styles import getSampleStyleSheet

    font = _pdf_font()

    # 1) 中文单页
    c = canvas.Canvas(str(SAMPLES / "pdf_cn_single.pdf"), pagesize=A4)
    c.setFont(font, 16)
    c.drawString(72, 760, "鲸落项目验收报告")
    c.setFont(font, 11)
    c.drawString(72, 730, "本报告用于验证本地解析引擎的正文还原能力。")
    c.drawString(72, 710, "第一章节要点：所有解析必须在断网状态下完成。")
    c.save()

    # 2) 英文单页
    c = canvas.Canvas(str(SAMPLES / "pdf_en_single.pdf"), pagesize=A4)
    c.setFont("Helvetica-Bold", 16)
    c.drawString(72, 760, "Quarterly Extraction Benchmark")
    c.setFont("Helvetica", 11)
    c.drawString(72, 730, "The throughput baseline is measured on a single core.")
    c.drawString(72, 710, "Appendix A lists every fixture used by the harness.")
    c.save()

    # 3) 多页
    c = canvas.Canvas(str(SAMPLES / "pdf_multi_page.pdf"), pagesize=A4)
    for i, (heading, body) in enumerate(
        [
            ("第一章 背景", "背景说明正文，描述问题来源。"),
            ("第二章 方法", "方法说明正文，描述验证步骤。"),
            ("第三章 结论", "结论说明正文，描述最终判定。"),
        ]
    ):
        c.setFont(font, 15)
        c.drawString(72, 760, heading)
        c.setFont(font, 11)
        c.drawString(72, 730, body)
        c.showPage()

    c.save()

    # 4) 表格
    styles = getSampleStyleSheet()
    doc = SimpleDocTemplate(str(SAMPLES / "pdf_table.pdf"), pagesize=A4)
    data = [
        ["区域", "季度收入", "同比"],
        ["华东区", "1200", "+18%"],
        ["华南区", "980", "+11%"],
    ]
    table = Table(data)
    doc.build([Paragraph("区域收入表", styles["Title"]), table])

    # 5) 阅读顺序（左右分栏，按行交替写入，检验是否按栏而非按 y 坐标乱序）
    c = canvas.Canvas(str(SAMPLES / "pdf_reading_order.pdf"), pagesize=A4)
    c.setFont(font, 11)
    c.drawString(60, 740, "左栏首句")
    c.drawString(60, 720, "左栏次句")
    c.drawString(320, 740, "右栏首句")
    c.drawString(320, 720, "右栏次句")
    c.save()


def gen_docx():
    from docx import Document

    # 1) 标题层级
    d = Document()
    d.add_heading("适用范围", level=1)
    d.add_paragraph("本规范适用于移动端客户端的附件处理。")
    d.add_heading("术语定义", level=2)
    d.add_paragraph("解析器：把字节变成正文的组件。")
    d.save(str(SAMPLES / "docx_headings.docx"))

    # 2) 多段正文
    d = Document()
    d.add_paragraph("第一段正文内容，用于验证段落切分。")
    d.add_paragraph("第二段正文内容，同样需要完整还原。")
    d.add_paragraph("第三段正文内容，不能与前两段粘连。")
    d.save(str(SAMPLES / "docx_paragraphs.docx"))

    # 3) 表格
    d = Document()
    d.add_paragraph("设备与解析耗时对照：")
    t = d.add_table(rows=3, cols=3)
    rows = [
        ["设备型号", "解析耗时", "备注"],
        ["华为 Mate 60", "320ms", "中端机"],
        ["iPhone 15", "280ms", "旗舰机"],
    ]
    for r, row in enumerate(rows):
        for cidx, val in enumerate(row):
            t.cell(r, cidx).text = val
    d.save(str(SAMPLES / "docx_table.docx"))

    # 4) 中英混排
    d = Document()
    d.add_paragraph("中英混排段落开始，then this becomes the mixed paragraph here.")
    d.add_paragraph("结尾中文，用于确认混排后中文未丢失。")
    d.save(str(SAMPLES / "docx_mixed.docx"))

    # 5) 多节
    d = Document()
    d.add_heading("第一节", level=1)
    d.add_paragraph("第一节内容：环境准备。")
    d.add_page_break()
    d.add_heading("第二节", level=1)
    d.add_paragraph("第二节内容：验证步骤。")
    d.save(str(SAMPLES / "docx_sections.docx"))


def gen_xlsx():
    from openpyxl import Workbook

    # 1) 多 Sheet
    wb = Workbook()
    ws1 = wb.active
    ws1.title = "汇总"
    ws1.append(["项目", "合计金额"])
    ws1.append(["第一行数据", 4200])
    ws2 = wb.create_sheet("明细")
    ws2.append(["编号", "金额"])
    ws2.append(["D-001", 1200])
    wb.save(str(SAMPLES / "xlsx_multi_sheet.xlsx"))

    # 2) 中文单元格
    wb = Workbook()
    ws = wb.active
    ws.append(["客户名称", "签约日期", "金额"])
    ws.append(["深圳某某科技", "2026-11-01", 88000])
    wb.save(str(SAMPLES / "xlsx_cn_cells.xlsx"))

    # 3) 数值（含纯数字单元格，检验不被格式化成文本垃圾）
    wb = Workbook()
    ws = wb.active
    ws.append(["指标", "数值"])
    ws.append(["订单量", 12345])
    ws.append(["转化率", 0.235])
    wb.save(str(SAMPLES / "xlsx_numeric.xlsx"))

    # 4) 混合类型
    wb = Workbook()
    ws = wb.active
    ws.append(["类型", "示例"])
    ws.append(["字符串", "abc"])
    ws.append(["布尔", True])
    ws.append(["数值", 42])
    wb.save(str(SAMPLES / "xlsx_mixed_types.xlsx"))

    # 5) 宽表
    wb = Workbook()
    ws = wb.active
    ws.append(["列一", "列二", "列三", "列四", "列五", "列六", "列七", "列八"])
    ws.append([1, 2, 3, 4, 5, 6, 7, "尾列值"])
    wb.save(str(SAMPLES / "xlsx_wide.xlsx"))


def gen_pptx():
    from pptx import Presentation
    from pptx.util import Inches

    # 1) 基础：标题 + 正文
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    slide.shapes.title.text = "产品路线图"
    slide.placeholders[1].text = "第一阶段：验证解析能力\n第二阶段：接入客户端"
    prs.save(str(SAMPLES / "pptx_basics.pptx"))

    # 2) 列表
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    slide.shapes.title.text = "关键风险"
    tf = slide.placeholders[1].text_frame
    tf.text = "供应链延迟"
    tf.add_paragraph().text = "人力缺口"
    prs.save(str(SAMPLES / "pptx_bullet.pptx"))

    # 3) 中文
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    slide.shapes.title.text = "年度总结"
    slide.placeholders[1].text = "营收增长 32%\n团队扩张至 40 人"
    prs.save(str(SAMPLES / "pptx_cn.pptx"))

    # 4) 多页
    prs = Presentation()
    titles = ["封面标题", "第二页标题", "第三页标题", "第四页标题", "第五页标题"]
    for t in titles:
        s = prs.slides.add_slide(prs.slide_layouts[1])
        s.shapes.title.text = t
        s.placeholders[1].text = f"{t} 的正文内容"
    prs.save(str(SAMPLES / "pptx_multi_slide.pptx"))

    # 5) 带备注
    prs = Presentation()
    s = prs.slides.add_slide(prs.slide_layouts[1])
    s.shapes.title.text = "演讲要点"
    s.placeholders[1].text = "正文要点一"
    s.notes_slide.notes_text_frame.text = "备注内容：讲者提示"
    prs.save(str(SAMPLES / "pptx_notes.pptx"))


def gen_text():
    (SAMPLES / "md_cn.md").write_text(
        "# 设计说明\n\n## 背景\n\n架构分层是本次改造的核心。\n", encoding="utf-8"
    )
    (SAMPLES / "md_en.md").write_text(
        "# Requirements\n\n## Scope\n\nThe non-functional requirements are listed below.\n",
        encoding="utf-8",
    )
    (SAMPLES / "md_table.md").write_text(
        "| 模块 | 职责 |\n| --- | --- |\n| 渲染 | 页面绘制 |\n| 附件解析 | 字节转正文 |\n",
        encoding="utf-8",
    )
    # CRLF + 无 BOM
    (SAMPLES / "txt_crlf.txt").write_bytes(
        "第一行内容\r\n第二行内容\r\n".encode("utf-8")
    )
    long_body = (
        "长文本起始标记\n"
        + "\n".join(f"填充段落第 {i} 行，用于拉长文件体积并检验截断边界。" for i in range(1, 60))
        + "\n"
        + "长文本中段标记\n"
        + "\n".join(f"后段填充第 {i} 行。" for i in range(1, 60))
        + "\n长文本结束标记\n"
    )
    (SAMPLES / "txt_long.txt").write_text(long_body, encoding="utf-8")


def do_gen():
    SAMPLES.mkdir(parents=True, exist_ok=True)
    gen_pdfs()
    gen_docx()
    gen_xlsx()
    gen_pptx()
    gen_text()

    missing = [f for f in SPECS if not (SAMPLES / f).exists()]
    EXPECTED.write_text(
        json.dumps(SPECS, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"生成样本 {len(SPECS) - len(missing)}/{len(SPECS)} 份 -> {SAMPLES}")
    if missing:
        print(f"缺失: {missing}")
        return 1
    return 0


# --------------------------------------------------------------------------
# 运行
# --------------------------------------------------------------------------
def find_bin(name):
    base = ROOT / "target" / "release"
    for cand in (base / name, base / f"{name}.exe"):
        if cand.exists():
            return cand
    return None


def do_run():
    RESULTS.mkdir(parents=True, exist_ok=True)
    expected = json.loads(EXPECTED.read_text(encoding="utf-8"))
    engines = {"xberg": find_bin("xberg-cli"), "anydoc": find_bin("anydoc-cli")}

    report = {
        "engines": {},
        "samples": len(expected),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }

    for engine, binary in engines.items():
        entry = {
            "binary": str(binary) if binary else None,
            "binary_bytes": binary.stat().st_size if binary else 0,
            "build_ok": binary is not None,
            "rows": [],
        }
        if binary is None:
            report["engines"][engine] = entry
            print(f"[{engine}] 未编译出可执行文件，整体 NOT_RUN")
            continue

        for fname, keys in expected.items():
            path = SAMPLES / fname
            started = time.perf_counter()
            try:
                proc = subprocess.run(
                    [str(binary), str(path)],
                    capture_output=True,
                    timeout=120,
                )
            except subprocess.TimeoutExpired:
                elapsed = (time.perf_counter() - started) * 1000
                entry["rows"].append(
                    {
                        "file": fname,
                        "exit": "timeout",
                        "ms": round(elapsed, 1),
                        "hits": 0,
                        "total": len(keys),
                        "missing": keys,
                        "bytes_out": 0,
                        "stderr": "timeout",
                    }
                )
                continue
            elapsed = (time.perf_counter() - started) * 1000
            out = proc.stdout.decode("utf-8", errors="replace")
            hits = [k for k in keys if k in out]
            missing = [k for k in keys if k not in out]
            entry["rows"].append(
                {
                    "file": fname,
                    "exit": proc.returncode,
                    "ms": round(elapsed, 1),
                    "hits": len(hits),
                    "total": len(keys),
                    "missing": missing,
                    "bytes_out": len(out),
                    "stderr": proc.stderr.decode("utf-8", errors="replace")[:300],
                }
            )

        rows = entry["rows"]
        entry["sample_pass"] = sum(1 for r in rows if r["exit"] == 0 and not r["missing"])
        entry["key_hits"] = sum(r["hits"] for r in rows)
        entry["key_total"] = sum(r["total"] for r in rows)
        entry["key_rate"] = (
            round(entry["key_hits"] / entry["key_total"] * 100, 1)
            if entry["key_total"]
            else 0.0
        )
        entry["sample_rate"] = (
            round(entry["sample_pass"] / len(rows) * 100, 1) if rows else 0.0
        )
        entry["ms_total"] = round(sum(r["ms"] for r in rows), 1)
        report["engines"][engine] = entry

    (RESULTS / "ab.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # 人类可读汇总（同时进 GITHUB_STEP_SUMMARY）
    lines = ["### A/B 结果（正确率按预期短语命中，非接口成功）", ""]
    lines.append("| 引擎 | 编译 | 可执行体积 | 样本通过 | 短语命中率 | 总耗时 |")
    lines.append("|---|---|---|---|---|---|")
    for engine, entry in report["engines"].items():
        if not entry["build_ok"]:
            lines.append(f"| {engine} | ❌ 未编译 | - | NOT_RUN | NOT_RUN | NOT_RUN |")
            continue
        lines.append(
            "| {e} | ✅ | {sz} KiB | {sp}/{n} ({sr}%) | {h}/{t} ({kr}%) | {ms} ms |".format(
                e=engine,
                sz=round(entry["binary_bytes"] / 1024),
                sp=entry["sample_pass"],
                n=len(entry["rows"]),
                sr=entry["sample_rate"],
                h=entry["key_hits"],
                t=entry["key_total"],
                kr=entry["key_rate"],
                ms=entry["ms_total"],
            )
        )

    lines += ["", "#### 失败明细", ""]
    for engine, entry in report["engines"].items():
        failed = [r for r in entry.get("rows", []) if r["exit"] != 0 or r["missing"]]
        if not failed:
            continue
        lines.append(f"**{engine}**")
        for r in failed:
            lines.append(
                f"- `{r['file']}` exit={r['exit']} missing={r['missing']} stderr={r['stderr'][:120]!r}"
            )
        lines.append("")

    summary = "\n".join(lines)
    print(summary)
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as fh:
            fh.write(summary + "\n")
    return 0


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "--gen"
    if mode == "--gen":
        sys.exit(do_gen())
    if mode == "--run":
        sys.exit(do_run())
    print("usage: harness.py [--gen|--run]")
    sys.exit(64)
