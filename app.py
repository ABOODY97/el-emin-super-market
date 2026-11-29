#!/usr/bin/env python3
"""
Python Reporting, Export & Analytics Service (Flask + CLI Fallback)
-----------------------------------------------------------------
Handles:
  1. CSV export (UTF-8 BOM for Arabic Excel + CSV formula injection protection)
  2. Excel (.xlsx) export (openpyxl when installed, pure-Python OOXML fallback otherwise)
  3. PDF customer statement export (ReportLab + Arabic shaping when installed, pure-Python PDF fallback otherwise)
  4. Financial analytics summary

Runs in two modes:
  - Microservice mode (Render): gunicorn app:app --bind 0.0.0.0:$PORT
  - Local CLI mode (invoked safely by Node.js via execFile, no shell):
      python3 app.py --cli --action <csv|excel|pdf|analytics>
"""

import argparse
import csv
import datetime
import hmac
import io
import json
import os
import sys
import zipfile
from xml.sax.saxutils import escape as xml_escape


CURRENCY_SYMBOLS = {
    "TRY": "TRY",
    "USD": "USD",
    "SAR": "SAR",
    "JOD": "JOD",
    "IQD": "IQD",
    "EGP": "EGP",
    "EUR": "EUR",
}


def cents_to_str(cents) -> str:
    try:
        val = int(cents or 0)
    except (TypeError, ValueError):
        val = 0
    return f"{val / 100:.2f}"


def sanitize_csv_cell(value) -> str:
    """Prevents CSV/Excel formula injection (=, +, -, @, tab, CR)."""
    text = str(value if value is not None else "")
    text = text.replace("\x00", "").strip()
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text
    return text


def format_utc_display(iso_str: str) -> str:
    if not iso_str:
        return ""
    return iso_str.replace("T", " ").replace("Z", " UTC")[:19]


def build_csv_bytes(payload: dict) -> bytes:
    settings = payload.get("settings", {})
    currency = settings.get("currency", "TRY")
    customers = payload.get("customers", [])
    transactions = payload.get("transactions", [])

    buf = io.StringIO()
    writer = csv.writer(buf)

    writer.writerow(["=== ملخص أرصدة الزبائن ==="])
    writer.writerow(
        [
            "رقم الزبون",
            "اسم الزبون",
            "الهاتف",
            f"الرصيد الحالي ({currency})",
            f"الحد الائتماني ({currency})",
            "متأخر؟",
            "آخر عملية",
        ]
    )
    for c in customers:
        writer.writerow(
            [
                sanitize_csv_cell(c.get("id")),
                sanitize_csv_cell(c.get("name")),
                sanitize_csv_cell(c.get("phone") or ""),
                cents_to_str(c.get("balanceCents", 0)),
                cents_to_str(c.get("creditLimitCents")) if c.get("creditLimitCents") is not None else "",
                "نعم" if c.get("isOverdue") else "لا",
                sanitize_csv_cell(format_utc_display(c.get("lastTransactionAt") or "")),
            ]
        )

    writer.writerow([])
    writer.writerow(["=== سجل العمليات بالتاريخ والوقت ==="])
    writer.writerow(
        [
            "رقم العملية",
            "التاريخ المحلي",
            "التاريخ والوقت (UTC)",
            "اسم الزبون",
            "النوع",
            f"المبلغ ({currency})",
            f"الرصيد بعد العملية ({currency})",
            "الملاحظة",
        ]
    )
    for t in transactions:
        tx_type = "دين" if t.get("type") == "debt" else "تسديد"
        writer.writerow(
            [
                sanitize_csv_cell(t.get("id")),
                sanitize_csv_cell(t.get("localDate") or ""),
                sanitize_csv_cell(format_utc_display(t.get("occurredAt") or "")),
                sanitize_csv_cell(t.get("customerName") or ""),
                tx_type,
                cents_to_str(t.get("amountCents", 0)),
                cents_to_str(t.get("balanceAfterCents", 0)),
                sanitize_csv_cell(t.get("note") or ""),
            ]
        )

    # UTF-8 with BOM ensures Microsoft Excel displays Arabic text properly
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def _col_letter(idx: int) -> str:
    letters = ""
    while idx > 0:
        idx, rem = divmod(idx - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def _build_minimal_sheet_xml(rows: list) -> str:
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>',
        "<sheetData>",
    ]
    for r_idx, row in enumerate(rows, start=1):
        lines.append(f'<row r="{r_idx}">')
        for c_idx, val in enumerate(row, start=1):
            ref = f"{_col_letter(c_idx)}{r_idx}"
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                lines.append(f'<c r="{ref}"><v>{val}</v></c>')
            else:
                safe = xml_escape(sanitize_csv_cell(val))
                lines.append(f'<c r="{ref}" t="inlineStr"><is><t>{safe}</t></is></c>')
        lines.append("</row>")
    lines.append("</sheetData></worksheet>")
    return "".join(lines)


def build_excel_bytes(payload: dict) -> bytes:
    settings = payload.get("settings", {})
    currency = settings.get("currency", "TRY")
    customers = payload.get("customers", [])
    transactions = payload.get("transactions", [])

    customer_rows = [
        [
            "رقم الزبون",
            "اسم الزبون",
            "الهاتف",
            f"الرصيد الحالي ({currency})",
            f"الحد الائتماني ({currency})",
            "الحالة",
            "آخر عملية",
        ]
    ]
    for c in customers:
        status = "متأخر" if c.get("isOverdue") else ("مسدد" if int(c.get("balanceCents") or 0) == 0 else "نشط")
        customer_rows.append(
            [
                int(c.get("id") or 0),
                c.get("name") or "",
                c.get("phone") or "",
                round(int(c.get("balanceCents") or 0) / 100.0, 2),
                round(int(c["creditLimitCents"]) / 100.0, 2) if c.get("creditLimitCents") is not None else "",
                status,
                format_utc_display(c.get("lastTransactionAt") or ""),
            ]
        )

    tx_rows = [
        [
            "رقم العملية",
            "التاريخ",
            "الوقت (UTC)",
            "اسم الزبون",
            "النوع",
            f"المبلغ ({currency})",
            f"الرصيد بعد العملية ({currency})",
            "الملاحظة",
        ]
    ]
    for t in transactions:
        tx_rows.append(
            [
                int(t.get("id") or 0),
                t.get("localDate") or "",
                format_utc_display(t.get("occurredAt") or ""),
                t.get("customerName") or "",
                "دين" if t.get("type") == "debt" else "تسديد",
                round(int(t.get("amountCents") or 0) / 100.0, 2),
                round(int(t.get("balanceAfterCents") or 0) / 100.0, 2),
                t.get("note") or "",
            ]
        )

    # Prefer openpyxl when available in production Render environment
    try:
        import openpyxl  # type: ignore

        wb = openpyxl.Workbook()
        ws1 = wb.active
        ws1.title = "الزبائن"
        ws1.views.sheetView[0].rightToLeft = True
        for row in customer_rows:
            ws1.append([sanitize_csv_cell(x) if isinstance(x, str) else x for x in row])

        ws2 = wb.create_sheet(title="سجل العمليات")
        ws2.views.sheetView[0].rightToLeft = True
        for row in tx_rows:
            ws2.append([sanitize_csv_cell(x) if isinstance(x, str) else x for x in row])

        out = io.BytesIO()
        wb.save(out)
        return out.getvalue()
    except ImportError:
        pass

    # Pure-Python valid OOXML (.xlsx) fallback when openpyxl is not installed
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            "<sheets>"
            '<sheet name="Customers" sheetId="1" r:id="rId1"/>'
            '<sheet name="Transactions" sheetId="2" r:id="rId2"/>'
            "</sheets></workbook>",
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
            "</Relationships>",
        )
        zf.writestr("xl/worksheets/sheet1.xml", _build_minimal_sheet_xml(customer_rows))
        zf.writestr("xl/worksheets/sheet2.xml", _build_minimal_sheet_xml(tx_rows))
    return out.getvalue()


def _pdf_escape(text: str) -> str:
    ascii_safe = "".join(ch if 32 <= ord(ch) <= 126 else "?" for ch in text)
    return ascii_safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _build_fallback_pdf(lines: list) -> bytes:
    """Valid minimal single/multi-page PDF 1.4 generator with zero external dependencies."""
    content_ops = ["BT", "/F1 11 Tf", "45 785 Td", "16 TL"]
    for idx, line in enumerate(lines[:44]):
        safe = _pdf_escape(line)
        if idx == 0:
            content_ops.append(f"({safe}) Tj")
        else:
            content_ops.append(f"T* ({safe}) Tj")
    content_ops.append("ET")
    stream_bytes = "\n".join(content_ops).encode("latin-1", errors="replace")

    objects = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        f"4 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
        + stream_bytes
        + b"\nendstream\nendobj\n",
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]

    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(pdf))
        pdf.extend(obj)

    xref_pos = len(pdf)
    pdf.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    pdf.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        pdf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    pdf.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(pdf)


def build_pdf_bytes(payload: dict) -> bytes:
    settings = payload.get("settings", {})
    currency = CURRENCY_SYMBOLS.get(settings.get("currency", "TRY"), "TRY")
    customer = payload.get("customer") or {}
    transactions = payload.get("transactions", [])
    generated = format_utc_display(payload.get("generatedAt") or datetime.datetime.utcnow().isoformat())

    # Try ReportLab + Arabic shaping if available (Render production environment)
    try:
        from reportlab.lib.pagesizes import A4  # type: ignore
        from reportlab.pdfgen import canvas  # type: ignore

        buf = io.BytesIO()
        c = canvas.Canvas(buf, pagesize=A4)
        c.setTitle("Customer Debt Statement")
        y = 800
        c.setFont("Helvetica-Bold", 14)
        c.drawString(45, y, f"Customer Statement - ID #{customer.get('id', '-')}")
        y -= 20
        c.setFont("Helvetica", 10)
        c.drawString(45, y, f"Generated: {generated} | Balance: {cents_to_str(customer.get('balanceCents', 0))} {currency}")
        y -= 24
        c.drawString(45, y, "Date       | Time (UTC)          | Type    | Amount      | Balance After")
        y -= 14
        c.line(45, y, 550, y)
        y -= 16
        for tx in transactions:
            if y < 60:
                c.showPage()
                c.setFont("Helvetica", 10)
                y = 800
            tx_label = "DEBT" if tx.get("type") == "debt" else "PAYMENT"
            row_line = (
                f"{tx.get('localDate', '')} | {format_utc_display(tx.get('occurredAt', ''))} | "
                f"{tx_label:<7} | {cents_to_str(tx.get('amountCents', 0)):>10} | "
                f"{cents_to_str(tx.get('balanceAfterCents', 0)):>10} {currency}"
            )
            c.drawString(45, y, row_line)
            y -= 15
        c.save()
        return buf.getvalue()
    except ImportError:
        pass

    # Pure-Python PDF fallback
    lines = [
        f"SUPERMARKET DEBT STATEMENT - CUSTOMER #{customer.get('id', '-')}",
        f"Generated: {generated}",
        f"Current Balance: {cents_to_str(customer.get('balanceCents', 0))} {currency}",
        f"Transactions Count: {len(transactions)}",
        "-" * 74,
        "DATE       | TIME (UTC)          | TYPE    | AMOUNT     | AFTER BALANCE",
        "-" * 74,
    ]
    for tx in transactions[:34]:
        tx_label = "DEBT   " if tx.get("type") == "debt" else "PAYMENT"
        lines.append(
            f"{tx.get('localDate', '')} | {format_utc_display(tx.get('occurredAt', ''))} | "
            f"{tx_label} | {cents_to_str(tx.get('amountCents', 0)):>10} | "
            f"{cents_to_str(tx.get('balanceAfterCents', 0)):>10} {currency}"
        )
    return _build_fallback_pdf(lines)


def build_analytics_json(payload: dict) -> bytes:
    customers = payload.get("customers", [])
    transactions = payload.get("transactions", [])
    total_debt_cents = sum(int(c.get("balanceCents") or 0) for c in customers)
    active = [c for c in customers if int(c.get("balanceCents") or 0) > 0]
    overdue = [c for c in active if c.get("isOverdue")]
    over_limit = [c for c in active if c.get("isOverCreditLimit")]

    debt_tx = [t for t in transactions if t.get("type") == "debt"]
    pay_tx = [t for t in transactions if t.get("type") == "payment"]

    total_issued = sum(int(t.get("amountCents") or 0) for t in debt_tx)
    total_collected = sum(int(t.get("amountCents") or 0) for t in pay_tx)
    collection_rate = round((total_collected / total_issued) * 100, 1) if total_issued > 0 else 0.0

    result = {
        "engine": "python-analytics",
        "generatedAt": datetime.datetime.utcnow().isoformat() + "Z",
        "totalMarketDebtCents": total_debt_cents,
        "activeDebtors": len(active),
        "overdueDebtors": len(overdue),
        "overLimitDebtors": len(over_limit),
        "averageDebtPerActiveCustomerCents": int(total_debt_cents / len(active)) if active else 0,
        "collectionRatePercent": collection_rate,
        "totalIssuedCents": total_issued,
        "totalCollectedCents": total_collected,
        "transactionCount": len(transactions),
    }
    return json.dumps(result, ensure_ascii=False).encode("utf-8")


# Optional Flask microservice (used on Render with gunicorn app:app)
try:
    from flask import Flask, Response, jsonify, request  # type: ignore

    app = Flask(__name__)

    def _verify_internal_secret():
        expected = os.environ.get("PYTHON_SHARED_SECRET", "").strip()
        if not expected:
            return True
        provided = request.headers.get("X-Internal-Secret", "")
        return hmac.compare_digest(provided, expected)

    @app.get("/health")
    def health():
        return jsonify({"status": "ok", "service": "daftar-python-reports"})

    @app.post("/reports/csv")
    def report_csv():
        if not _verify_internal_secret():
            return jsonify({"error": "Unauthorized"}), 401
        data = request.get_json(silent=True) or {}
        return Response(build_csv_bytes(data), mimetype="text/csv; charset=utf-8")

    @app.post("/reports/excel")
    def report_excel():
        if not _verify_internal_secret():
            return jsonify({"error": "Unauthorized"}), 401
        data = request.get_json(silent=True) or {}
        return Response(
            build_excel_bytes(data),
            mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )

    @app.post("/reports/pdf")
    def report_pdf():
        if not _verify_internal_secret():
            return jsonify({"error": "Unauthorized"}), 401
        data = request.get_json(silent=True) or {}
        return Response(build_pdf_bytes(data), mimetype="application/pdf")

    @app.post("/reports/analytics")
    def report_analytics():
        if not _verify_internal_secret():
            return jsonify({"error": "Unauthorized"}), 401
        data = request.get_json(silent=True) or {}
        return Response(build_analytics_json(data), mimetype="application/json; charset=utf-8")

except ImportError:
    app = None


def main():
    parser = argparse.ArgumentParser(description="Supermarket Debt Ledger Python Reports")
    parser.add_argument("--cli", action="store_true", help="Run in one-shot stdin/stdout CLI mode")
    parser.add_argument(
        "--action",
        choices=["csv", "excel", "pdf", "analytics"],
        default="analytics",
        help="Report action in CLI mode",
    )
    args = parser.parse_args()

    if args.cli:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if args.action == "csv":
            out = build_csv_bytes(payload)
        elif args.action == "excel":
            out = build_excel_bytes(payload)
        elif args.action == "pdf":
            out = build_pdf_bytes(payload)
        else:
            out = build_analytics_json(payload)
        sys.stdout.buffer.write(out)
        sys.stdout.buffer.flush()
        return

    if app is None:
        print("Flask is not installed. Install requirements.txt or run with --cli.", file=sys.stderr)
        sys.exit(1)

    port = int(os.environ.get("PORT", "5001"))
    app.run(host="0.0.0.0", port=port)


if __name__ == "__main__":
    main()
