import { createRequire } from "node:module";
import path from "node:path";
import PDFDocument from "pdfkit";
import type {
  EmployeeInfo,
  EmployeeMetrics,
  EmployeeStatsRow,
  EmployeeStatsTotals,
  UnifiedEmployeeRecord,
} from "./employee-stats.service.js";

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

const DEAL_STATUS_AR: Record<string, string> = {
  NEW: "جديدة",
  IN_PROGRESS: "قيد التفاوض",
  PENDING_APPROVAL: "انتظار موافقة",
  WON: "رابحة",
  PENDING_LOSS_APPROVAL: "انتظار خسارة",
  LOST: "خاسرة",
};

DEAL_STATUS_AR.PENDING_CONFIRMATION = "بانتظار التأكيد";
DEAL_STATUS_AR.CONFIRMED = "مؤكدة";

const DEAL_STATUS_COLOR: Record<string, string> = {
  NEW: "#1d4ed8",
  IN_PROGRESS: "#0369a1",
  PENDING_APPROVAL: "#b45309",
  WON: "#15803d",
  PENDING_LOSS_APPROVAL: "#c2410c",
  LOST: "#b91c1c",
};

DEAL_STATUS_COLOR.PENDING_CONFIRMATION = "#c2410c";
DEAL_STATUS_COLOR.CONFIRMED = "#0284c7";

const REQUEST_STATUS_AR: Record<string, string> = {
  NEW: "جديد",
  ASSIGNED: "نشط",
  CLOSED: "مغلق",
};

const CHANNEL_AR: Record<string, string> = {
  WHATSAPP: "واتساب",
  INSTAGRAM: "إنستجرام",
};

const hasArabic = (s: string) => /[\u0600-\u06FF]/.test(s);
type Align = "left" | "right" | "center";

function registerFonts(doc: PDFKit.PDFDocument) {
  doc.registerFont("ar", FONTS.ar);
  doc.registerFont("arB", FONTS.arB);
  doc.registerFont("la", FONTS.la);
  doc.registerFont("laB", FONTS.laB);
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function drawCell(
  doc: PDFKit.PDFDocument,
  rawText: string,
  x: number,
  y: number,
  width: number,
  opts: { align?: Align; bold?: boolean; size?: number; color?: string } = {},
) {
  const text = String(rawText ?? "-");
  const { align = "right", bold = false, size = 9, color = "#0f172a" } = opts;
  doc.fontSize(size).fillColor(color);

  const rtl = hasArabic(text);
  const arFont = bold ? "arB" : "ar";
  const laFont = bold ? "laB" : "la";

  const runs: { font: string; text: string; space?: boolean }[] = [];
  for (const ch of text) {
    if (ch === " ") {
      const last = runs[runs.length - 1];
      if (last?.space) last.text += ch;
      else runs.push({ font: laFont, text: ch, space: true });
      continue;
    }
    const font = /[\u0600-\u06FF]/.test(ch) ? arFont : laFont;
    const last = runs[runs.length - 1];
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

  const order = runs.map((_, i) => i);
  if (rtl) order.reverse();
  for (const i of order) {
    const r = runs[i]!;
    if (!r.space) {
      doc.font(r.font).text(r.text, cx, y, {
        lineBreak: false,
        features: r.font === arFont ? ["rtla"] : undefined,
      });
    }
    cx += widths[i]!;
  }
}

function fmtPeriod(period: { from: string | null; to: string | null }): string {
  const f = period.from ? period.from.slice(0, 10) : "البداية";
  const t = period.to ? period.to.slice(0, 10) : "الآن";
  return `الفترة: من ${f} إلى ${t}`;
}

function fmtShortDate(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(dt.getTime())) return "-";
  return dt.toISOString().slice(0, 16).replace("T", " ");
}

function drawKpiCards(
  doc: PDFKit.PDFDocument,
  cards: Array<{ label: string; value: string; color: string; bg: string }>,
  margin: number,
  y: number,
  contentW: number,
) {
  const gap = 8;
  const cardW = (contentW - gap * (cards.length - 1)) / cards.length;
  const cardH = 44;

  cards.forEach((card, idx) => {
    const cx = margin + contentW - (idx + 1) * cardW - idx * gap;
    doc.roundedRect(cx, y, cardW, cardH, 6).fillAndStroke(card.bg, "#cbd5e1");
    drawCell(doc, card.value, cx + 4, y + 6, cardW - 8, {
      align: "center",
      bold: true,
      size: 13,
      color: card.color,
    });
    drawCell(doc, card.label, cx + 4, y + 25, cardW - 8, {
      align: "center",
      size: 7.5,
      color: "#475569",
    });
  });

  return y + cardH + 14;
}

/**
 * PDF Report for ALL employees (Landscape A4)
 */
export function buildAllEmployeesStatsPdf(data: {
  period: { from: string | null; to: string | null };
  totals: EmployeeStatsTotals;
  employees: EmployeeStatsRow[];
}): PDFKit.PDFDocument {
  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 28,
    info: { Title: "تقرير إحصائيات أداء الموظفين" },
  });
  registerFonts(doc);

  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const margin = 28;
  const contentW = pageW - margin * 2;
  const dateNow = new Date().toISOString().slice(0, 10);

  // Header Banner
  doc.rect(0, 0, pageW, 64).fill("#0f172a");
  drawCell(doc, "تقرير إحصائيات أداء الموظفين", margin, 14, contentW, {
    align: "right",
    bold: true,
    size: 16,
    color: "#ffffff",
  });
  drawCell(doc, fmtPeriod(data.period), margin, 38, contentW / 2, {
    align: "left",
    size: 9,
    color: "#cbd5e1",
  });
  drawCell(doc, `تاريخ الطباعة: ${dateNow}`, margin + contentW / 2, 38, contentW / 2, {
    align: "right",
    size: 9,
    color: "#cbd5e1",
  });

  let y = 76;
  const { totals } = data;

  y = drawKpiCards(
    doc,
    [
      { label: "الموظفين", value: String(totals.employeesCount), color: "#0f172a", bg: "#f8fafc" },
      { label: "إجمالي الطلبات", value: String(totals.requests.total), color: "#1d4ed8", bg: "#eff6ff" },
      { label: "إجمالي الصفقات", value: String(totals.deals.total), color: "#0369a1", bg: "#f0f9ff" },
      { label: "الصفقات الرابحة", value: String(totals.deals.won), color: "#15803d", bg: "#f0fdf4" },
      { label: "نسبة الفوز", value: totals.deals.winRate, color: "#047857", bg: "#ecfdf5" },
      { label: "قيمة الرابحة", value: totals.deals.wonValue.toLocaleString("en-US"), color: "#6d28d9", bg: "#f5f3ff" },
      { label: "المهام (مكتمل/الكل)", value: `${totals.tasks.completed}/${totals.tasks.total}`, color: "#b45309", bg: "#fffbeb" },
      { label: "المحادثات", value: String(totals.chats.total), color: "#0f766e", bg: "#f0fdfa" },
      { label: "الإنذارات", value: String(totals.warnings.total), color: "#b91c1c", bg: "#fef2f2" },
    ],
    margin,
    y,
    contentW,
  );

  // Table columns (RTL: rightmost first)
  const columns = [
    { key: "name", label: "الموظف", width: 118 },
    { key: "team", label: "الفريق", width: 78 },
    { key: "customers", label: "العملاء", width: 44 },
    { key: "reqTotal", label: "الطلبات", width: 46 },
    { key: "reqAssigned", label: "نشط", width: 38 },
    { key: "dealsTotal", label: "الصفقات", width: 48 },
    { key: "dealsWon", label: "رابحة", width: 42 },
    { key: "dealsLost", label: "خاسرة", width: 42 },
    { key: "winRate", label: "نسبة الفوز", width: 54 },
    { key: "wonValue", label: "قيمة الرابحة", width: 72 },
    { key: "tasks", label: "المهام", width: 52 },
    { key: "chats", label: "المحادثات", width: 48 },
    { key: "warnings", label: "إنذارات", width: 44 },
    { key: "alert", label: "التقييم", width: 60 },
  ];

  // Normalize widths to fit contentW exactly
  const rawTotalW = columns.reduce((s, c) => s + c.width, 0);
  const scale = contentW / rawTotalW;
  const cols = columns.map((c) => ({ ...c, w: c.width * scale }));

  const drawTableHeader = (topY: number) => {
    doc.rect(margin, topY, contentW, 24).fill("#1e293b");
    let rx = margin + contentW;
    for (const c of cols) {
      rx -= c.w;
      drawCell(doc, c.label, rx + 2, topY + 6, c.w - 4, {
        align: "center",
        bold: true,
        size: 8,
        color: "#ffffff",
      });
    }
    return topY + 24;
  };

  y = drawTableHeader(y);

  const rowH = 22;
  data.employees.forEach((item, idx) => {
    if (y + rowH > pageH - 40) {
      doc.addPage();
      y = drawTableHeader(margin);
    }
    const bg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
    doc.rect(margin, y, contentW, rowH).fill(bg);
    doc
      .moveTo(margin, y + rowH)
      .lineTo(margin + contentW, y + rowH)
      .strokeColor("#e2e8f0")
      .lineWidth(0.5)
      .stroke();

    const { employee: e, stats: s } = item;
    const values: Record<string, string> = {
      name: truncateText(e.name || e.email, 22),
      team: truncateText(e.team?.name || e.department?.name || "-", 14),
      customers: String(s.customers.totalHandled),
      reqTotal: String(s.requests.total),
      reqAssigned: String(s.requests.assigned),
      dealsTotal: String(s.deals.total),
      dealsWon: String(s.deals.won),
      dealsLost: String(s.deals.lost),
      winRate: s.deals.winRate,
      wonValue: s.deals.wonValue.toLocaleString("en-US"),
      tasks: `${s.tasks.completed}/${s.tasks.total}`,
      chats: String(s.chats.total),
      warnings: String(s.warnings.total),
      alert: s.warnings.penalties >= 2 || s.warnings.total >= 5
        ? "حرج"
        : s.warnings.warnings >= 2 || s.warnings.total >= 3
          ? "متوسط"
          : "مقبول",
    };

    let rx = margin + contentW;
    for (const c of cols) {
      rx -= c.w;
      const color =
        c.key === "dealsWon"
          ? "#15803d"
          : c.key === "dealsLost" || c.key === "warnings"
            ? "#b91c1c"
            : "#0f172a";
      drawCell(doc, values[c.key] ?? "-", rx + 2, y + 6, c.w - 4, {
        align: c.key === "name" ? "right" : "center",
        size: 8,
        bold: c.key === "name",
        color,
      });
    }
    y += rowH;
  });

  // Totals footer row
  if (y + 26 > pageH - 30) {
    doc.addPage();
    y = drawTableHeader(margin);
  }
  doc.rect(margin, y, contentW, 24).fill("#e2e8f0");
  const totalValues: Record<string, string> = {
    name: `الإجمالي (${totals.employeesCount})`,
    team: "-",
    customers: String(totals.customers.totalHandled),
    reqTotal: String(totals.requests.total),
    reqAssigned: String(totals.requests.assigned),
    dealsTotal: String(totals.deals.total),
    dealsWon: String(totals.deals.won),
    dealsLost: String(totals.deals.lost),
    winRate: totals.deals.winRate,
    wonValue: totals.deals.wonValue.toLocaleString("en-US"),
    tasks: `${totals.tasks.completed}/${totals.tasks.total}`,
    chats: String(totals.chats.total),
    warnings: String(totals.warnings.total),
    alert: "-",
  };
  let rx = margin + contentW;
  for (const c of cols) {
    rx -= c.w;
    drawCell(doc, totalValues[c.key] ?? "-", rx + 2, y + 6, c.w - 4, {
      align: c.key === "name" ? "right" : "center",
      bold: true,
      size: 8.5,
      color: "#0f172a",
    });
  }

  return doc;
}

/**
 * PDF Report for a SINGLE employee with unified Requests + Deals table (Landscape A4)
 */
export function buildSingleEmployeeStatsPdf(data: {
  period: { from: string | null; to: string | null };
  employee: EmployeeInfo;
  stats: EmployeeMetrics;
  records: UnifiedEmployeeRecord[];
}): PDFKit.PDFDocument {
  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 28,
    info: { Title: `تقرير أداء الموظف - ${data.employee.name || data.employee.email}` },
  });
  registerFonts(doc);

  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const margin = 28;
  const contentW = pageW - margin * 2;
  const dateNow = new Date().toISOString().slice(0, 10);
  const { employee: e, stats: s } = data;

  // Header Banner
  doc.rect(0, 0, pageW, 74).fill("#0f172a");
  drawCell(doc, `تقرير أداء الموظف: ${e.name || e.email}`, margin, 12, contentW, {
    align: "right",
    bold: true,
    size: 15,
    color: "#ffffff",
  });
  const subInfo = [
    e.department?.name ? `القسم: ${e.department.name}` : null,
    e.team?.name ? `الفريق: ${e.team.name}` : null,
    e.jobTitle ? `الوظيفة: ${e.jobTitle}` : null,
  ]
    .filter(Boolean)
    .join("  |  ");
  drawCell(doc, subInfo || e.email, margin, 35, contentW, {
    align: "right",
    size: 9,
    color: "#94a3b8",
  });
  drawCell(doc, fmtPeriod(data.period), margin, 52, contentW / 2, {
    align: "left",
    size: 8.5,
    color: "#cbd5e1",
  });
  drawCell(doc, `تاريخ الطباعة: ${dateNow}`, margin + contentW / 2, 52, contentW / 2, {
    align: "right",
    size: 8.5,
    color: "#cbd5e1",
  });

  let y = 86;
  y = drawKpiCards(
    doc,
    [
      { label: "العملاء", value: String(s.customers.totalHandled), color: "#0f172a", bg: "#f8fafc" },
      { label: "الطلبات (نشط/الكل)", value: `${s.requests.assigned}/${s.requests.total}`, color: "#1d4ed8", bg: "#eff6ff" },
      { label: "الصفقات", value: String(s.deals.total), color: "#0369a1", bg: "#f0f9ff" },
      { label: "رابحة / خاسرة", value: `${s.deals.won} / ${s.deals.lost}`, color: "#15803d", bg: "#f0fdf4" },
      { label: "نسبة الفوز", value: s.deals.winRate, color: "#047857", bg: "#ecfdf5" },
      { label: "قيمة الرابحة", value: s.deals.wonValue.toLocaleString("en-US"), color: "#6d28d9", bg: "#f5f3ff" },
      { label: "المهام (مكتمل/الكل)", value: `${s.tasks.completed}/${s.tasks.total}`, color: "#b45309", bg: "#fffbeb" },
      { label: "المحادثات", value: String(s.chats.total), color: "#0f766e", bg: "#f0fdfa" },
      { label: "الإنذارات", value: String(s.warnings.total), color: "#b91c1c", bg: "#fef2f2" },
    ],
    margin,
    y,
    contentW,
  );

  // Section title
  drawCell(doc, `سجل الطلبات والصفقات (${data.records.length})`, margin, y, contentW, {
    align: "right",
    bold: true,
    size: 11,
    color: "#0f172a",
  });
  y += 20;

  const columns = [
    { key: "date", label: "تاريخ التعيين", width: 88 },
    { key: "customer", label: "العميل", width: 100 },
    { key: "phone", label: "الهاتف", width: 80 },
    { key: "channel", label: "القناة", width: 48 },
    { key: "reqStatus", label: "حالة الطلب", width: 58 },
    { key: "dealTitle", label: "الصفقة", width: 112 },
    { key: "stage", label: "المرحلة", width: 78 },
    { key: "dealStatus", label: "حالة الصفقة", width: 74 },
    { key: "value", label: "القيمة", width: 64 },
    { key: "notes", label: "ملاحظات / سبب الخسارة", width: 84 },
  ];

  const rawTotalW = columns.reduce((acc, c) => acc + c.width, 0);
  const scale = contentW / rawTotalW;
  const cols = columns.map((c) => ({ ...c, w: c.width * scale }));

  const drawTableHeader = (topY: number) => {
    doc.rect(margin, topY, contentW, 24).fill("#1e293b");
    let rx = margin + contentW;
    for (const c of cols) {
      rx -= c.w;
      drawCell(doc, c.label, rx + 2, topY + 6, c.w - 4, {
        align: "center",
        bold: true,
        size: 8,
        color: "#ffffff",
      });
    }
    return topY + 24;
  };

  y = drawTableHeader(y);

  if (data.records.length === 0) {
    drawCell(doc, "لا توجد طلبات أو صفقات مسجلة في هذه الفترة.", margin, y + 14, contentW, {
      align: "center",
      size: 10,
      color: "#64748b",
    });
    return doc;
  }

  const rowH = 22;
  data.records.forEach((rec, idx) => {
    if (y + rowH > pageH - 36) {
      doc.addPage();
      y = drawTableHeader(margin);
    }

    const bg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
    doc.rect(margin, y, contentW, rowH).fill(bg);
    doc
      .moveTo(margin, y + rowH)
      .lineTo(margin + contentW, y + rowH)
      .strokeColor("#e2e8f0")
      .lineWidth(0.5)
      .stroke();

    const dealStatusKey = rec.deal?.status ?? "";
    const values: Record<string, string> = {
      date: fmtShortDate(rec.effectiveDate),
      customer: truncateText(rec.customer?.name || "-", 18),
      phone: rec.customer?.phone || "-",
      channel: rec.channel ? CHANNEL_AR[rec.channel] || rec.channel : "-",
      reqStatus: rec.request
        ? REQUEST_STATUS_AR[rec.request.status] || rec.request.status
        : "صفقة مباشرة",
      dealTitle: truncateText(rec.deal?.title || "-", 20),
      stage: truncateText(rec.deal?.stage?.name || "-", 14),
      dealStatus: rec.deal
        ? DEAL_STATUS_AR[rec.deal.status] || rec.deal.status
        : "بدون صفقة",
      value:
        rec.deal?.value != null
          ? `${rec.deal.value.toLocaleString("en-US")} ${rec.deal.currency}`
          : "-",
      notes: truncateText(rec.deal?.lossReason || rec.deal?.notes || "-", 16),
    };

    let rx = margin + contentW;
    for (const c of cols) {
      rx -= c.w;
      const color =
        c.key === "dealStatus" && dealStatusKey
          ? DEAL_STATUS_COLOR[dealStatusKey] || "#0f172a"
          : "#0f172a";
      drawCell(doc, values[c.key] ?? "-", rx + 2, y + 6, c.w - 4, {
        align: c.key === "customer" || c.key === "dealTitle" ? "right" : "center",
        size: 7.8,
        bold: c.key === "dealStatus",
        color,
      });
    }
    y += rowH;
  });

  return doc;
}
