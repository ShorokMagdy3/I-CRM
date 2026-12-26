import { createRequire } from "node:module";
import path from "node:path";
import PDFDocument from "pdfkit";

const require = createRequire(import.meta.url);

const fontsDir = path.join(
  path.dirname(require.resolve("@fontsource/cairo/package.json")),
  "files",
);
const FONTS = {
  ar: path.join(fontsDir, "cairo-arabic-400-normal.woff"),
  arB: path.join(fontsDir, "cairo-arabic-700-normal.woff"),
  la: path.join(fontsDir, "cairo-latin-400-normal.woff"),
  laB: path.join(fontsDir, "cairo-latin-700-normal.woff"),
};

const STATUS_AR: Record<string, string> = {
  NEW: "جديد",
  INTERESTED: "مهتم",
  CONFIRMED: "مؤكد",
  COLD: "بارد",
  NOT_INTERESTED: "غير مهتم",
};
const STATUS_COLOR: Record<string, string> = {
  NEW: "#64748b",
  INTERESTED: "#2563eb",
  CONFIRMED: "#16a34a",
  COLD: "#dc2626",
  NOT_INTERESTED: "#b45309",
};
const STATUS_BG: Record<string, string> = {
  NEW: "#f1f5f9",
  INTERESTED: "#dbeafe",
  CONFIRMED: "#dcfce7",
  COLD: "#fee2e2",
  NOT_INTERESTED: "#fef3c7",
};

export interface PdfCustomer {
  name: string | null;
  phone: string | null;
  status: string;
  channel: string | null;
  confirmedCount: number;
  confirmedTotal: number;
  createdAt: Date;
}

const hasArabic = (s: string) => /[\u0600-\u06FF]/.test(s);

type Align = "left" | "right" | "center";

// بيرسم نص (عربي/لاتيني/خليط) في خلية بعرض معين
function cell(
  doc: PDFKit.PDFDocument,
  text: string,
  x: number,
  y: number,
  width: number,
  opts: { align?: Align; bold?: boolean; size?: number; color?: string } = {},
) {
  const { align = "right", bold = false, size = 10, color = "#0f172a" } = opts;
  doc.fontSize(size).fillColor(color);

  const rtl = hasArabic(text);
  const arFont = bold ? "arB" : "ar";
  const laFont = bold ? "laB" : "la";

  // fontkit بيعمل تشكيل الحروف واتجاه الكتابة لكل run، فبنقسم النص (بترتيبه المنطقي)
  // لـ runs: عربي بخط Cairo العربي، وغيره (أرقام/لاتيني) بخط Cairo اللاتيني
  // المسافة في خط Cairo العربي عرضها صفر، فبنعاملها كـ run لوحده بعرض مسافة الخط اللاتيني
  const runs: { font: string; text: string; space?: boolean }[] = [];
  for (const ch of text) {
    const last = runs[runs.length - 1];
    if (ch === " ") {
      if (last?.space) last.text += ch;
      else runs.push({ font: laFont, text: ch, space: true });
      continue;
    }
    const font = /[\u0600-\u06FF]/.test(ch) ? arFont : laFont;
    if (last && !last.space && last.font === font) last.text += ch;
    else runs.push({ font, text: ch });
  }

  const spaceW = doc.font(laFont).widthOfString(" ");
  const widths = runs.map((r) =>
    r.space ? spaceW * r.text.length : doc.font(r.font).widthOfString(r.text),
  );
  const total = widths.reduce((a, b) => a + b, 0);
  let cx =
    align === "right" ? x + width - total : align === "center" ? x + (width - total) / 2 : x;

  // في النص العربي أول run (منطقياً) يطلع عند اليمين
  const order = runs.map((_, i) => i);
  if (rtl) order.reverse();
  for (const i of order) {
    const r = runs[i]!;
    if (!r.space) doc.font(r.font).text(r.text, cx, y, { lineBreak: false });
    cx += widths[i]!;
  }
}

export function buildCustomersPdf(
  customers: PdfCustomer[],
  meta: { title?: string; filterLabel: string; total: number; confirmedTotal: number },
): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 32, bufferPages: true });
  for (const [k, p] of Object.entries(FONTS)) doc.registerFont(k, p);

  const W = doc.page.width;
  const M = 32;
  const contentW = W - M * 2;
  const brand = "#0f766e";
  const ink = "#0f172a";
  const muted = "#64748b";
  const pageBottom = doc.page.height - 44;
  const date = new Date().toISOString().slice(0, 10);

  const cols = [
    { key: "name", label: "الاسم", w: 180, align: "right" as Align },
    { key: "phone", label: "الهاتف", w: 120, align: "center" as Align },
    { key: "status", label: "الحالة", w: 86, align: "center" as Align },
    { key: "channel", label: "المصدر", w: 92, align: "center" as Align },
    { key: "count", label: "صفقات مؤكدة", w: 100, align: "center" as Align },
    { key: "total", label: "إجمالي المؤكد", w: 120, align: "center" as Align },
    { key: "date", label: "تاريخ الإضافة", w: contentW - 698, align: "center" as Align },
  ];
  const xs: number[] = [];
  {
    let cursor = W - M;
    for (const c of cols) {
      cursor -= c.w;
      xs.push(cursor);
    }
  }

  const pageHeader = () => {
    doc.rect(0, 0, W, doc.page.height).fill("#ffffff");
    doc.rect(0, 0, W, 88).fill(brand);
    doc.rect(0, 0, 7, 88).fill("#5eead4");
    cell(doc, meta.title ?? "تقرير العملاء", M, 18, contentW, {
      align: "right", bold: true, size: 22, color: "#ffffff",
    });
    cell(doc, `${meta.filterLabel}  |  تاريخ التقرير: ${date}`, M, 53, contentW, {
      align: "right", size: 10, color: "#ccfbf1",
    });
  };

  const tableHead = (y: number) => {
    doc.roundedRect(M, y, contentW, 30, 5).fill("#e8f1f0");
    cols.forEach((c, i) =>
      cell(doc, c.label, xs[i]! + 6, y + 9, c.w - 12, {
        align: c.align, bold: true, size: 9, color: "#334155",
      }),
    );
    return y + 30;
  };

  const tiles: [string, string][] = [
    ["عدد العملاء", meta.total.toLocaleString("en-US")],
    [
      "عملاء بحالة مؤكدة",
      customers.filter((customer) => customer.status === "CONFIRMED").length.toLocaleString("en-US"),
    ],
    ["إجمالي الصفقات المؤكدة", meta.confirmedTotal.toLocaleString("en-US")],
  ];
  const tileGap = 12;
  const tileW = (contentW - tileGap * (tiles.length - 1)) / tiles.length;
  const drawSummary = () => {
    let right = W - M;
    for (const [label, value] of tiles) {
      const x = right - tileW;
      doc.roundedRect(x, 106, tileW, 66, 8).fill("#f1f5f9");
      doc.rect(x + tileW - 4, 116, 4, 46).fill(brand);
      cell(doc, label, x + 12, 115, tileW - 30, { align: "right", size: 9, color: muted });
      cell(doc, value, x + 12, 135, tileW - 30, { align: "right", bold: true, size: 19, color: ink });
      right = x - tileGap;
    }
  };

  pageHeader();
  drawSummary();

  let y = tableHead(190);
  const rowH = 31;

  customers.forEach((c, idx) => {
    if (y + rowH > pageBottom) {
      doc.addPage();
      pageHeader();
      y = tableHead(106);
    }
    if (idx % 2 === 1) doc.rect(M, y, contentW, rowH).fill("#f8fafc");
    const values: Record<string, string> = {
      name: c.name || "غير معروف",
      phone: c.phone || "-",
      status: STATUS_AR[c.status] ?? c.status,
      channel: c.channel ?? "-",
      count: String(c.confirmedCount),
      total: c.confirmedTotal.toLocaleString("en-US"),
      date: c.createdAt.toISOString().slice(0, 10),
    };
    cols.forEach((col, i) => {
      if (col.key === "status") {
        const statusColor = STATUS_COLOR[c.status] ?? ink;
        const pillW = Math.min(col.w - 16, 68);
        const pillX = xs[i]! + (col.w - pillW) / 2;
        doc.roundedRect(pillX, y + 6, pillW, 19, 7).fill(STATUS_BG[c.status] ?? "#f1f5f9");
        cell(doc, values[col.key]!, pillX + 3, y + 10, pillW - 6, {
          align: "center", bold: true, size: 8, color: statusColor,
        });
      } else {
        cell(doc, values[col.key]!, xs[i]! + 6, y + 10, col.w - 12, {
          align: col.align,
          bold: col.key === "name",
          size: 9,
          color: col.key === "name" ? ink : muted,
        });
      }
    });
    doc.moveTo(M, y + rowH).lineTo(W - M, y + rowH).lineWidth(0.5).strokeColor("#e2e8f0").stroke();
    y += rowH;
  });

  if (customers.length === 0) {
    cell(doc, "لا توجد بيانات مطابقة للفلاتر المحددة", M, y + 24, contentW, {
      align: "center", size: 12, color: muted,
    });
  }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const footerY = doc.page.height - 29;
    const footerHalfW = contentW / 2;
    doc.moveTo(M, doc.page.height - 38).lineTo(W - M, doc.page.height - 38)
      .lineWidth(0.5).strokeColor("#e2e8f0").stroke();
    cell(doc, "تقرير العملاء", W - M - footerHalfW, footerY, footerHalfW, {
      align: "right", size: 8, color: muted,
    });
    cell(doc, `${i + 1} / ${range.count}`, M, footerY, footerHalfW, {
      align: "left", size: 8, color: muted,
    });
  }
  return doc;
}
