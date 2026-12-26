import ExcelJS from "exceljs";
import type {
  EmployeeInfo,
  EmployeeMetrics,
  EmployeeStatsRow,
  EmployeeStatsTotals,
  UnifiedEmployeeRecord,
} from "./employee-stats.service.js";

const DEAL_STATUS_AR: Record<string, string> = {
  NEW: "جديدة",
  IN_PROGRESS: "قيد التفاوض",
  PENDING_APPROVAL: "بانتظار موافقة الإغلاق",
  WON: "رابحة",
  PENDING_LOSS_APPROVAL: "بانتظار موافقة الخسارة",
  LOST: "خاسرة",
};

DEAL_STATUS_AR.PENDING_CONFIRMATION = "بانتظار التأكيد";
DEAL_STATUS_AR.CONFIRMED = "مؤكدة";

const REQUEST_STATUS_AR: Record<string, string> = {
  NEW: "جديد",
  ASSIGNED: "نشط (معيّن)",
  CLOSED: "مغلق",
};

const CHANNEL_AR: Record<string, string> = {
  WHATSAPP: "واتساب",
  INSTAGRAM: "إنستجرام",
};

const AVAILABILITY_AR: Record<string, string> = {
  ONLINE: "متصل",
  BUSY: "مشغول",
  OFFLINE: "غير متصل",
};

function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return "-";
  const dt = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(dt.getTime())) return "-";
  return dt.toISOString().slice(0, 16).replace("T", " ");
}

function fmtPeriod(period: { from: string | null; to: string | null }): string {
  const f = period.from ? period.from.slice(0, 10) : "البداية";
  const t = period.to ? period.to.slice(0, 10) : "الآن";
  return `من ${f} إلى ${t}`;
}

function styleHeaderRow(row: ExcelJS.Row) {
  row.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  row.height = 28;
  row.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  row.eachCell((cell) => {
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1E293B" },
    };
    cell.border = {
      top: { style: "thin", color: { argb: "FFCBD5E1" } },
      bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
      left: { style: "thin", color: { argb: "FFCBD5E1" } },
      right: { style: "thin", color: { argb: "FFCBD5E1" } },
    };
  });
}

function styleTotalsRow(row: ExcelJS.Row) {
  row.font = { bold: true, size: 11, color: { argb: "FF0F172A" } };
  row.height = 26;
  row.alignment = { vertical: "middle", horizontal: "center" };
  row.eachCell((cell) => {
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE2E8F0" },
    };
    cell.border = {
      top: { style: "medium", color: { argb: "FF64748B" } },
      bottom: { style: "medium", color: { argb: "FF64748B" } },
      left: { style: "thin", color: { argb: "FFCBD5E1" } },
      right: { style: "thin", color: { argb: "FFCBD5E1" } },
    };
  });
}

export function buildAllEmployeesStatsExcel(data: {
  period: { from: string | null; to: string | null };
  totals: EmployeeStatsTotals;
  employees: EmployeeStatsRow[];
}): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = "I-Locale CRM";
  wb.created = new Date();

  // Sheet 1: Overview Totals
  const wsSummary = wb.addWorksheet("ملخص الإجماليات", {
    views: [{ rightToLeft: true }],
  });
  wsSummary.columns = [
    { header: "المؤشر", key: "metric", width: 32 },
    { header: "القيمة", key: "value", width: 24 },
  ];
  styleHeaderRow(wsSummary.getRow(1));

  const { totals } = data;
  const summaryRows: Array<{ metric: string; value: string | number }> = [
    { metric: "الفترة الزمنية", value: fmtPeriod(data.period) },
    { metric: "تاريخ استخراج التقرير", value: fmtDate(new Date()) },
    { metric: "إجمالي الموظفين", value: totals.employeesCount },
    { metric: "إجمالي العملاء المتعامل معهم", value: totals.customers.totalHandled },
    { metric: "إجمالي الطلبات", value: totals.requests.total },
    { metric: "الطلبات النشطة (معيّنة)", value: totals.requests.assigned },
    { metric: "الطلبات المغلقة", value: totals.requests.closed },
    { metric: "الطلبات المرفوضة", value: totals.requests.rejected },
    { metric: "الطلبات منتهية المهلة (Timeout)", value: totals.requests.timedOut },
    { metric: "إجمالي الصفقات", value: totals.deals.total },
    { metric: "صفقات جديدة", value: totals.deals.new },
    { metric: "صفقات قيد التفاوض", value: totals.deals.inProgress },
    { metric: "صفقات بانتظار موافقة الإغلاق", value: totals.deals.pendingApproval },
    { metric: "صفقات رابحة (WON)", value: totals.deals.won },
    { metric: "صفقات بانتظار موافقة الخسارة", value: totals.deals.pendingLossApproval },
    { metric: "صفقات خاسرة (LOST)", value: totals.deals.lost },
    { metric: "نسبة الفوز الإجمالية", value: totals.deals.winRate },
    { metric: "إجمالي قيمة الصفقات", value: totals.deals.totalValue },
    { metric: "قيمة الصفقات الرابحة", value: totals.deals.wonValue },
    { metric: "إجمالي المهام", value: totals.tasks.total },
    { metric: "مهام قيد التنفيذ", value: totals.tasks.inProgress },
    { metric: "مهام مكتملة", value: totals.tasks.completed },
    { metric: "مهام متأخرة", value: totals.tasks.overdue },
    { metric: "إجمالي المحادثات", value: totals.chats.total },
    { metric: "محادثات واتساب", value: totals.chats.whatsapp },
    { metric: "محادثات إنستجرام", value: totals.chats.instagram },
    { metric: "إجمالي التنبيهات والإنذارات", value: totals.warnings.total },
    { metric: "ملاحظات توجيهية", value: totals.warnings.notes },
    { metric: "تحذيرات إدارية", value: totals.warnings.warnings },
    { metric: "إنذارات رسمية", value: totals.warnings.penalties },
  ];

  for (const r of summaryRows) {
    const row = wsSummary.addRow(r);
    row.alignment = { vertical: "middle", horizontal: "right" };
  }

  // Sheet 2: Per-Employee Table
  const wsEmp = wb.addWorksheet("إحصائيات الموظفين", {
    views: [{ rightToLeft: true }],
  });
  wsEmp.columns = [
    { header: "اسم الموظف", key: "name", width: 24 },
    { header: "البريد الإلكتروني", key: "email", width: 26 },
    { header: "القسم", key: "department", width: 18 },
    { header: "الفريق", key: "team", width: 18 },
    { header: "التوفر", key: "availability", width: 12 },
    { header: "العملاء", key: "customers", width: 12 },
    { header: "إجمالي الطلبات", key: "reqTotal", width: 14 },
    { header: "طلبات نشطة", key: "reqAssigned", width: 12 },
    { header: "طلبات مغلقة", key: "reqClosed", width: 12 },
    { header: "مرفوضة", key: "reqRejected", width: 10 },
    { header: "منتهية المهلة", key: "reqTimedOut", width: 13 },
    { header: "إجمالي الصفقات", key: "dealsTotal", width: 14 },
    { header: "قيد التفاوض", key: "dealsInProgress", width: 13 },
    { header: "بانتظار الموافقة", key: "dealsPending", width: 15 },
    { header: "رابحة", key: "dealsWon", width: 10 },
    { header: "خاسرة", key: "dealsLost", width: 10 },
    { header: "نسبة الفوز", key: "winRate", width: 12 },
    { header: "قيمة الرابحة", key: "wonValue", width: 15 },
    { header: "إجمالي القيمة", key: "totalValue", width: 15 },
    { header: "المهام", key: "tasksTotal", width: 10 },
    { header: "مهام مكتملة", key: "tasksCompleted", width: 13 },
    { header: "مهام متأخرة", key: "tasksOverdue", width: 13 },
    { header: "المحادثات", key: "chatsTotal", width: 12 },
    { header: "ملاحظات", key: "notes", width: 10 },
    { header: "تحذيرات", key: "warnings", width: 10 },
    { header: "إنذارات", key: "penalties", width: 10 },
    { header: "مستوى التنبيه", key: "alertLevel", width: 20 },
  ];
  styleHeaderRow(wsEmp.getRow(1));

  for (const item of data.employees) {
    const { employee: e, stats: s } = item;
    const row = wsEmp.addRow({
      name: e.name || "-",
      email: e.email,
      department: e.department?.name || "-",
      team: e.team?.name || "-",
      availability: AVAILABILITY_AR[e.availability] || e.availability,
      customers: s.customers.totalHandled,
      reqTotal: s.requests.total,
      reqAssigned: s.requests.assigned,
      reqClosed: s.requests.closed,
      reqRejected: s.requests.rejected,
      reqTimedOut: s.requests.timedOut,
      dealsTotal: s.deals.total,
      dealsInProgress: s.deals.inProgress,
      dealsPending: s.deals.pendingApproval + s.deals.pendingLossApproval,
      dealsWon: s.deals.won,
      dealsLost: s.deals.lost,
      winRate: s.deals.winRate,
      wonValue: s.deals.wonValue,
      totalValue: s.deals.totalValue,
      tasksTotal: s.tasks.total,
      tasksCompleted: s.tasks.completed,
      tasksOverdue: s.tasks.overdue,
      chatsTotal: s.chats.total,
      notes: s.warnings.notes,
      warnings: s.warnings.warnings,
      penalties: s.warnings.penalties,
      alertLevel: s.warnings.alertLevel,
    });
    row.alignment = { vertical: "middle", horizontal: "center" };
  }

  const totalRow = wsEmp.addRow({
    name: `الإجمالي (${totals.employeesCount} موظف)`,
    email: "",
    department: "",
    team: "",
    availability: "",
    customers: totals.customers.totalHandled,
    reqTotal: totals.requests.total,
    reqAssigned: totals.requests.assigned,
    reqClosed: totals.requests.closed,
    reqRejected: totals.requests.rejected,
    reqTimedOut: totals.requests.timedOut,
    dealsTotal: totals.deals.total,
    dealsInProgress: totals.deals.inProgress,
    dealsPending: totals.deals.pendingApproval + totals.deals.pendingLossApproval,
    dealsWon: totals.deals.won,
    dealsLost: totals.deals.lost,
    winRate: totals.deals.winRate,
    wonValue: totals.deals.wonValue,
    totalValue: totals.deals.totalValue,
    tasksTotal: totals.tasks.total,
    tasksCompleted: totals.tasks.completed,
    tasksOverdue: totals.tasks.overdue,
    chatsTotal: totals.chats.total,
    notes: totals.warnings.notes,
    warnings: totals.warnings.warnings,
    penalties: totals.warnings.penalties,
    alertLevel: "",
  });
  styleTotalsRow(totalRow);

  return wb;
}

export function buildSingleEmployeeStatsExcel(data: {
  period: { from: string | null; to: string | null };
  employee: EmployeeInfo;
  stats: EmployeeMetrics;
  records: UnifiedEmployeeRecord[];
}): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = "I-Locale CRM";
  wb.created = new Date();

  const { employee: e, stats: s } = data;

  // Sheet 1: Employee Profile & KPIs
  const wsSummary = wb.addWorksheet("ملخص الموظف", {
    views: [{ rightToLeft: true }],
  });
  wsSummary.columns = [
    { header: "البيان", key: "label", width: 30 },
    { header: "القيمة", key: "value", width: 32 },
  ];
  styleHeaderRow(wsSummary.getRow(1));

  const profileRows: Array<{ label: string; value: string | number }> = [
    { label: "اسم الموظف", value: e.name || "-" },
    { label: "البريد الإلكتروني", value: e.email },
    { label: "المسمى الوظيفي", value: e.jobTitle || "-" },
    { label: "القسم", value: e.department?.name || "-" },
    { label: "الفريق", value: e.team?.name || "-" },
    { label: "حالة التوفر", value: AVAILABILITY_AR[e.availability] || e.availability },
    { label: "الفترة الزمنية", value: fmtPeriod(data.period) },
    { label: "تاريخ التقرير", value: fmtDate(new Date()) },
    { label: "إجمالي العملاء المتعامل معهم", value: s.customers.totalHandled },
    { label: "إجمالي الطلبات", value: s.requests.total },
    { label: "طلبات نشطة", value: s.requests.assigned },
    { label: "طلبات مغلقة", value: s.requests.closed },
    { label: "طلبات مرفوضة", value: s.requests.rejected },
    { label: "طلبات منتهية المهلة", value: s.requests.timedOut },
    { label: "إجمالي الصفقات", value: s.deals.total },
    { label: "صفقات قيد التفاوض", value: s.deals.inProgress },
    { label: "صفقات بانتظار موافقة الإغلاق", value: s.deals.pendingApproval },
    { label: "صفقات رابحة", value: s.deals.won },
    { label: "صفقات بانتظار موافقة الخسارة", value: s.deals.pendingLossApproval },
    { label: "صفقات خاسرة", value: s.deals.lost },
    { label: "نسبة الفوز", value: s.deals.winRate },
    { label: "قيمة الصفقات الرابحة", value: s.deals.wonValue },
    { label: "إجمالي قيمة الصفقات", value: s.deals.totalValue },
    { label: "إجمالي المهام", value: s.tasks.total },
    { label: "مهام قيد التنفيذ", value: s.tasks.inProgress },
    { label: "مهام مكتملة", value: s.tasks.completed },
    { label: "مهام متأخرة", value: s.tasks.overdue },
    { label: "إجمالي المحادثات", value: s.chats.total },
    { label: "محادثات واتساب / إنستجرام", value: `${s.chats.whatsapp} / ${s.chats.instagram}` },
    { label: "ملاحظات / تحذيرات / إنذارات", value: `${s.warnings.notes} / ${s.warnings.warnings} / ${s.warnings.penalties}` },
    { label: "مستوى التنبيه", value: s.warnings.alertLevel },
  ];

  for (const r of profileRows) {
    const row = wsSummary.addRow(r);
    row.alignment = { vertical: "middle", horizontal: "right" };
  }

  // Sheet 2: Unified Requests & Deals table
  const wsRecords = wb.addWorksheet("سجل الطلبات والصفقات", {
    views: [{ rightToLeft: true }],
  });
  wsRecords.columns = [
    { header: "تاريخ التعيين / الإنشاء", key: "date", width: 20 },
    { header: "اسم العميل", key: "customerName", width: 22 },
    { header: "رقم الهاتف", key: "customerPhone", width: 18 },
    { header: "القناة", key: "channel", width: 12 },
    { header: "حالة الطلب", key: "requestStatus", width: 16 },
    { header: "تاريخ إغلاق الطلب", key: "closedAt", width: 20 },
    { header: "عنوان الصفقة", key: "dealTitle", width: 24 },
    { header: "المرحلة (Stage)", key: "stage", width: 18 },
    { header: "حالة الصفقة", key: "dealStatus", width: 20 },
    { header: "القيمة", key: "value", width: 14 },
    { header: "العملة", key: "currency", width: 10 },
    { header: "عدد الإنذارات", key: "warningsCount", width: 14 },
    { header: "سبب الخسارة / ملاحظات", key: "notes", width: 32 },
    { header: "ملاحظة المراجع", key: "reviewNote", width: 28 },
  ];
  styleHeaderRow(wsRecords.getRow(1));

  for (const rec of data.records) {
    const row = wsRecords.addRow({
      date: fmtDate(rec.effectiveDate),
      customerName: rec.customer?.name || "-",
      customerPhone: rec.customer?.phone || "-",
      channel: rec.channel ? CHANNEL_AR[rec.channel] || rec.channel : "-",
      requestStatus: rec.request
        ? REQUEST_STATUS_AR[rec.request.status] || rec.request.status
        : "صفقة مباشرة",
      closedAt: fmtDate(rec.request?.closedAt),
      dealTitle: rec.deal?.title || "-",
      stage: rec.deal?.stage?.name || "-",
      dealStatus: rec.deal
        ? DEAL_STATUS_AR[rec.deal.status] || rec.deal.status
        : "بدون صفقة",
      value: rec.deal?.value ?? 0,
      currency: rec.deal?.currency || "-",
      warningsCount: rec.deal?.warningsCount ?? 0,
      notes: rec.deal?.lossReason || rec.deal?.notes || "-",
      reviewNote: rec.deal?.leaderReviewNote || "-",
    });
    row.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  }

  return wb;
}
