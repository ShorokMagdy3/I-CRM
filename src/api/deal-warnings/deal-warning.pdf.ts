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

const TYPE_AR: Record<string, string> = {
  NOTE: "ملاحظة توجيهية",
  WARNING: "تحذير إداري",
  PENALTY: "إنذار رسمي",
};

const TYPE_COLOR: Record<string, string> = {
  NOTE: "#1d4ed8",     // Blue
  WARNING: "#b45309",  // Amber
  PENALTY: "#b91c1c",  // Red
};

const TYPE_BG: Record<string, string> = {
  NOTE: "#eff6ff",
  WARNING: "#fffbeb",
  PENALTY: "#fef2f2",
};

const TYPE_BORDER: Record<string, string> = {
  NOTE: "#93c5fd",
  WARNING: "#fcd34d",
  PENALTY: "#fca5a5",
};

export interface PdfWarningItem {
  id: string;
  type: "NOTE" | "WARNING" | "PENALTY";
  visibility: "PRIVATE" | "TEAM_PUBLIC";
  content: string;
  createdAt: Date;
  authorName: string;
  dealTitle: string;
  messages?: Array<{
    id: string;
    content: string | null;
    caption?: string | null;
    from: string;
    timestamp: Date;
  }>;
}

export interface PdfEmployeeProfile {
  employee: {
    id: string;
    name: string | null;
    email: string | null;
    jobTitle?: string | null;
    teamName?: string | null;
  };
  notesCount: number;
  warningsCount: number;
  penaltiesCount: number;
  totalWarnings: number;
  publicWarnings: number;
  privateWarnings: number;
  alertLevel: string;
  warnings: PdfWarningItem[];
}

const hasArabic = (s: string) => /[\u0600-\u06FF]/.test(s);
type Align = "left" | "right" | "center";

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
    if (!r.space) doc.font(r.font).text(r.text, cx, y, { lineBreak: false });
    cx += widths[i]!;
  }
}

/**
 * Draw multi-line paragraph with accurate font measurement
 */
function drawParagraph(
  doc: PDFKit.PDFDocument,
  text: string,
  x: number,
  y: number,
  width: number,
  lineHeight: number,
  opts: { align?: Align; bold?: boolean; size?: number; color?: string } = {},
): number {
  if (!text) return 0;
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let currentLine = "";

  const laFont = opts.bold ? "laB" : "la";
  const arFont = opts.bold ? "arB" : "ar";
  if (opts.size) doc.fontSize(opts.size);
  const spaceW = doc.font(laFont).widthOfString(" ");

  const measureWord = (word: string) => {
    let w = 0;
    for (const ch of word) {
      const font = /[\u0600-\u06FF]/.test(ch) ? arFont : laFont;
      w += doc.font(font).widthOfString(ch);
    }
    return w;
  };

  let currentLineWidth = 0;
  for (const word of words) {
    const wordW = measureWord(word);
    if (currentLine && currentLineWidth + spaceW + wordW > width) {
      lines.push(currentLine);
      currentLine = word;
      currentLineWidth = wordW;
    } else {
      currentLine = currentLine ? `${currentLine} ${word}` : word;
      currentLineWidth = currentLineWidth ? currentLineWidth + spaceW + wordW : wordW;
    }
  }
  if (currentLine) lines.push(currentLine);

  let curY = y;
  for (const line of lines) {
    cell(doc, line, x, curY, width, opts);
    curY += lineHeight;
  }
  return lines.length * lineHeight;
}

export function buildDealWarningsPdf(
  profiles: PdfEmployeeProfile[],
  meta: {
    title?: string;
    filterLabel?: string;
    dateStr?: string;
  } = {},
): PDFKit.PDFDocument {
  // A4 Portrait
  const doc = new PDFDocument({ size: "A4", layout: "portrait", margin: 36, bufferPages: true });
  for (const [k, p] of Object.entries(FONTS)) doc.registerFont(k, p);

  const W = doc.page.width;
  const M = 36;
  const contentW = W - M * 2;
  const pageBottom = doc.page.height - 50;
  const today = meta.dateStr || new Date().toISOString().slice(0, 10);

  if (profiles.length === 0) {
    cell(doc, meta.title || "تقرير تقييم الموظفين والملاحظات الإدارية", M, 40, contentW, {
      align: "center", bold: true, size: 18, color: "#1e293b",
    });
    cell(doc, "لا توجد بيانات مطابقة للفلاتر المحددة", M, 120, contentW, {
      align: "center", size: 12, color: "#64748b",
    });
    return doc;
  }

  profiles.forEach((profile, pIdx) => {
    if (pIdx > 0) doc.addPage();

    let curY = 32;

    // --- 1. Top Header Banner ---
    cell(doc, meta.title || "بطاقة تقييم أداء الموظف والملاحظات الإدارية", M, curY, contentW, {
      align: "right", bold: true, size: 15, color: "#0f172a",
    });
    cell(doc, `تاريخ التقرير: ${today}`, M, curY + 2, contentW, {
      align: "left", size: 9, color: "#64748b",
    });
    curY += 26;

    // --- 2. Employee Profile Card (Top Card) ---
    const empCardH = 88;
    doc.roundedRect(M, curY, contentW, empCardH, 8).fill("#f8fafc");
    doc.roundedRect(M, curY, contentW, empCardH, 8).lineWidth(1).strokeColor("#e2e8f0").stroke();

    // Employee identity
    const empName = profile.employee.name || "موظف بدون اسم";
    const empTeam = profile.employee.teamName ? `الفريق: ${profile.employee.teamName}` : "الفريق: عام";
    const empEmail = profile.employee.email ? `البريد: ${profile.employee.email}` : "";
    const empRole = profile.employee.jobTitle ? `الوظيفة: ${profile.employee.jobTitle}` : "";

    cell(doc, empName, M + 16, curY + 12, contentW - 32, {
      align: "right", bold: true, size: 14, color: "#0f172a",
    });
    cell(doc, `${empTeam}  |  ${empRole}  |  ${empEmail}`, M + 16, curY + 32, contentW - 32, {
      align: "right", size: 9, color: "#475569",
    });

    // 4 Stats KPI Pills
    const pillW = (contentW - 32 - 18) / 4;
    const pillH = 26;
    const pillY = curY + 50;

    const stats = [
      { label: `ملاحظات: ${profile.notesCount}`, bg: "#eff6ff", text: "#1d4ed8" },
      { label: `تحذيرات: ${profile.warningsCount}`, bg: "#fffbeb", text: "#b45309" },
      { label: `إنذارات: ${profile.penaltiesCount}`, bg: "#fef2f2", text: "#b91c1c" },
      { label: `الإجمالي: ${profile.totalWarnings}`, bg: "#f1f5f9", text: "#334155" },
    ];

    stats.forEach((st, sIdx) => {
      const px = M + 16 + sIdx * (pillW + 6);
      doc.roundedRect(px, pillY, pillW, pillH, 5).fill(st.bg);
      cell(doc, st.label, px + 2, pillY + 6, pillW - 4, {
        align: "center", bold: true, size: 8.5, color: st.text,
      });
    });

    curY += empCardH + 18;

    // --- 3. Section Title ---
    cell(doc, `سجل الملاحظات والإجراءات الإدارية (${profile.warnings.length})`, M, curY, contentW, {
      align: "right", bold: true, size: 11, color: "#1e293b",
    });
    doc.moveTo(M, curY + 16).lineTo(W - M, curY + 16).lineWidth(0.5).strokeColor("#cbd5e1").stroke();
    curY += 24;

    // Empty state
    if (profile.warnings.length === 0) {
      doc.roundedRect(M, curY, contentW, 50, 6).fill("#f0fdf4");
      doc.roundedRect(M, curY, contentW, 50, 6).lineWidth(0.5).strokeColor("#bbf7d0").stroke();
      cell(doc, "✨ سجل الموظف نظيف بالكامل — لا توجد أي ملاحظات أو إنذارات مسجلة لهذا الموظف.", M, curY + 18, contentW, {
        align: "center", bold: true, size: 10, color: "#15803d",
      });
      curY += 60;
    }

    // --- 4. Render Warnings as Individual Cards ---
    for (const w of profile.warnings) {
      // Estimate card height:
      // Header: 24, Deal info: 18, Content: ~30-50, Messages: ~35 per message, Padding: 20
      const msgsCount = w.messages ? w.messages.length : 0;
      const estimatedH = 80 + (w.content.length > 80 ? 30 : 15) + (msgsCount > 0 ? 25 + msgsCount * 26 : 0);

      if (curY + estimatedH > pageBottom) {
        doc.addPage();
        curY = 36;
        // Mini sub-header on continuation page
        cell(doc, `تابع سجل الملاحظات للموظف: ${empName}`, M, curY, contentW, {
          align: "right", bold: true, size: 10, color: "#64748b",
        });
        doc.moveTo(M, curY + 14).lineTo(W - M, curY + 14).lineWidth(0.5).strokeColor("#e2e8f0").stroke();
        curY += 22;
      }

      const cardStartY = curY;
      const cardBg = TYPE_BG[w.type] || "#ffffff";
      const cardBorder = TYPE_BORDER[w.type] || "#e2e8f0";
      const typeTitle = TYPE_AR[w.type] || w.type;
      const typeColor = TYPE_COLOR[w.type] || "#0f172a";
      const visibilityLabel = w.visibility === "TEAM_PUBLIC" ? "📢 علني بشات الفريق" : "🔒 خاص للموظف";
      const dateStr = new Date(w.createdAt).toISOString().slice(0, 10);

      // We'll calculate actual height dynamically
      let innerY = cardStartY + 10;

      // Inside Card Header Row (Badge + Date + Author + Visibility)
      const badgeW = 85;
      const badgeH = 18;
      const badgeX = W - M - 12 - badgeW;
      doc.roundedRect(badgeX, innerY, badgeW, badgeH, 4).fill(typeColor);
      cell(doc, typeTitle, badgeX + 2, innerY + 3, badgeW - 4, {
        align: "center", bold: true, size: 8, color: "#ffffff",
      });

      const headerMeta = `التاريخ: ${dateStr}   |   المشرف: ${w.authorName || "-"}   |   النشر: ${visibilityLabel}`;
      cell(doc, headerMeta, M + 12, innerY + 4, contentW - 24 - badgeW - 10, {
        align: "right", size: 8.5, color: "#475569",
      });

      innerY += 24;

      // Deal Reference Row
      cell(doc, `📌 الصفقة المرتبطة: ${w.dealTitle}`, M + 12, innerY, contentW - 24, {
        align: "right", bold: true, size: 9, color: "#1e293b",
      });
      innerY += 16;

      // Note content body
      const contentH = drawParagraph(
        doc,
        `نص الملاحظة: "${w.content}"`,
        M + 12,
        innerY,
        contentW - 24,
        14,
        { align: "right", size: 9, color: "#0f172a" },
      );
      innerY += Math.max(contentH, 14) + 8;

      // Quoted Messages Box (if any)
      if (w.messages && w.messages.length > 0) {
        const msgBoxStartY = innerY;
        let msgInnerY = msgBoxStartY + 6;

        cell(doc, `💬 الرسائل المقتبسة من المحادثة (${w.messages.length}):`, M + 22, msgInnerY, contentW - 44, {
          align: "right", bold: true, size: 8, color: "#334155",
        });
        msgInnerY += 14;

        for (const msg of w.messages) {
          const senderLabel = msg.from === "customer" ? "العميل" : "الموظف";
          const time = new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const textSnippet = msg.content || msg.caption || "-";

          const msgLineH = drawParagraph(
            doc,
            `[${time} - ${senderLabel}]: "${textSnippet}"`,
            M + 26,
            msgInnerY,
            contentW - 52,
            12,
            { align: "right", size: 8, color: "#1e293b" },
          );
          msgInnerY += Math.max(msgLineH, 12) + 4;
        }

        const msgBoxH = msgInnerY - msgBoxStartY + 4;
        doc.roundedRect(M + 16, msgBoxStartY, contentW - 32, msgBoxH, 4).fill("#f1f5f9");
        doc.roundedRect(M + 16, msgBoxStartY, contentW - 32, msgBoxH, 4).lineWidth(0.5).strokeColor("#cbd5e1").stroke();

        // Re-draw text on top of background
        let redrawY = msgBoxStartY + 6;
        cell(doc, `💬 الرسائل المقتبسة من المحادثة (${w.messages.length}):`, M + 22, redrawY, contentW - 44, {
          align: "right", bold: true, size: 8, color: "#334155",
        });
        redrawY += 14;
        for (const msg of w.messages) {
          const senderLabel = msg.from === "customer" ? "العميل" : "الموظف";
          const time = new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const textSnippet = msg.content || msg.caption || "-";
          const msgLineH = drawParagraph(
            doc,
            `[${time} - ${senderLabel}]: "${textSnippet}"`,
            M + 26,
            redrawY,
            contentW - 52,
            12,
            { align: "right", size: 8, color: "#1e293b" },
          );
          redrawY += Math.max(msgLineH, 12) + 4;
        }

        innerY = msgBoxStartY + msgBoxH + 8;
      }

      // Draw Main Card Outline & Background behind content
      const cardTotalH = innerY - cardStartY + 4;
      doc.save();
      // Draw background border
      doc.roundedRect(M, cardStartY, contentW, cardTotalH, 6).lineWidth(1).strokeColor(cardBorder).stroke();
      doc.restore();

      curY = cardStartY + cardTotalH + 12;
    }
  });

  // Footer on all pages
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.moveTo(M, doc.page.height - 34).lineTo(W - M, doc.page.height - 34)
      .lineWidth(0.5).strokeColor("#e2e8f0").stroke();
    cell(doc, "نظام إدارة الملاحظات والإنذارات — بطاقة الموظف", M, doc.page.height - 26, contentW / 2, {
      align: "right", size: 8, color: "#94a3b8",
    });
    cell(doc, `صفحة ${i + 1} من ${range.count}`, M, doc.page.height - 26, contentW, {
      align: "center", size: 8, color: "#94a3b8",
    });
  }

  return doc;
}
