import { Router } from "express";
import { z } from "zod";
import { DateTime } from "luxon";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import { Employee, Attendance } from "../models.js";
import {
  assert,
  context,
  today,
  dateRange,
  pagination,
  monthSchema,
  objectId,
  escapeRegex,
} from "../../lib/core.js";
import {
  employeeScope,
  requirePermission,
  canSeePay,
} from "../roles/permissions.js";
import {
  attendanceRows,
  summarize,
  type AttendanceRow,
} from "../attendance/attendance.service.js";
import {
  attendancePdf,
  attendanceRegister,
  attendanceWorkbook,
  groupAttendance,
} from "./attendance-register.js";
import { calculatePayroll } from "../payroll/payroll.service.js";

export const reportsRouter = Router();
export const safeCell = (value: unknown) => {
  const s = String(value ?? "");
  return /^[\s]*[=+\-@\t\r]/.test(s) ? `'${s}` : s;
};
export function csv(rows: unknown[][]) {
  return (
    "\uFEFF" +
    rows
      .map((row) =>
        row.map((v) => `"${safeCell(v).replace(/"/g, '""')}"`).join(","),
      )
      .join("\r\n")
  );
}
export function reportTable(rows: AttendanceRow[], _currencyCode?: string) {
  return [
    [
      "Employee",
      "Code",
      "Date",
      "Status",
      "Hours",
      "Incomplete",
    ],
    ...rows.map((r) => [
      r.employeeName,
      r.employeeCode,
      r.workDate,
      r.status,
      r.totalHours.toFixed(2),
      r.isIncomplete ? "Yes" : "No",
    ]),
  ];
}
function reportAccess(req: Express.Request) {
  assert(
    req.auth!.permissions.canGenerateReports ||
      req.auth!.user.role === "EMPLOYEE" ||
      req.auth!.user.role === "HR",
    403,
    "FORBIDDEN",
    "Report access is unavailable.",
  );
}
reportsRouter.get("/reports/attendance", async (req, res) => {
  reportAccess(req);
  const query = req.auth!.permissions.canGenerateReports
    ? req.query
    : {
        ...req.query,
        employeeId: String(
          (await Employee.findOne({ userId: req.auth!.user._id }))?._id ||
            "000000000000000000000000",
        ),
      };
  const register = req.query.view === "register";
  const rows = await attendanceRows(req, query, register),
    { page, limit } = pagination(req.query);
  const data = register ? groupAttendance(rows) : rows;
  const summaryRows = register && req.query.from !== req.query.to
    ? rows.filter((row) => row.id)
    : rows;
  res.json({
    data: data.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total: data.length, summary: summarize(summaryRows) },
  });
});
function moneyText(value: number, code: string) {
  const digits =
    new Intl.NumberFormat("en", { style: "currency", currency: code })
      .resolvedOptions().maximumFractionDigits ?? 2;
  return `${code} ${new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value / 10 ** digits)}`;
}
reportsRouter.get(
  "/reports/attendance/export",
  requirePermission("canExportReports"),
  async (req, res) => {
    assert(
      req.auth!.permissions.canGenerateReports,
      403,
      "FORBIDDEN",
      "Report generation permission is required.",
    );
    const format = z.enum(["xlsx", "pdf"]).parse(req.query.format);
    const company = await context();
    const { start, end } = dateRange(
      req.query.from,
      req.query.to,
      today(company.timezone),
    );
    const rows = await attendanceRows(req, { ...req.query, from: start, to: end }, true);
    const register = attendanceRegister(rows, start, end);
    const filename = `Attendance_${start}_${end}.${format}`;
    if (format === "xlsx") {
      const workbook = await attendanceWorkbook(register);
      res.attachment(filename)
        .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .send(workbook);
      return;
    }
    const doc = attendancePdf(register, company.name, rows, (amount) =>
      moneyText(amount, company.currency),
    );
    res.attachment(filename).type("application/pdf");
    doc.pipe(res);
    doc.end();
  },
);
reportsRouter.get("/payroll/monthly", async (req, res) => {
  const company = await context();
  const hasRange = Boolean(req.query.from || req.query.to);
  const month = hasRange
    ? String(req.query.from || today(company.timezone)).slice(0, 7)
    : monthSchema.parse(req.query.month);
  const { start, end } = hasRange
    ? dateRange(req.query.from, req.query.to, today(company.timezone))
    : {
        start: `${month}-01`,
        end: DateTime.fromISO(`${month}-01`).endOf("month").toISODate()!,
      };
  const employeeId = objectId.optional().parse(req.query.employeeId);
  const { page, limit } = pagination(req.query);
  const scope = canSeePay(req)
    ? await employeeScope(req)
    : { userId: req.auth!.user._id };
  const search = z.string().trim().max(100).optional().parse(req.query.search);
  const match = search ? new RegExp(escapeRegex(search), "i") : undefined;
  const filter = {
    $and: [
      scope,
      ...(employeeId ? [{ _id: employeeId }] : []),
      ...(match
        ? [
            {
              $or: [
                { fullName: match },
                { employeeCode: match },
              ],
            },
          ]
        : []),
    ],
    joiningDate: { $lte: end },
  };
  const [employees, total] = await Promise.all([
    Employee.find(filter)
      .sort({ fullName: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Employee.countDocuments(filter),
  ]);
  const records = await Attendance.find({
    employeeId: { $in: employees.map((e) => e._id) },
    workDate: { $gte: start, $lte: end },
  }).lean();
  const fromDt = DateTime.fromISO(start, { zone: "utc" });
  const toDt = DateTime.fromISO(end, { zone: "utc" });
  const dayList = Array.from(
    { length: Math.max(0, Math.round(toDt.diff(fromDt, "days").days) + 1) },
    (_, i) => fromDt.plus({ days: i }).toISODate()!,
  );
  const data = employees.map((employee) => {
    const empRecords = records.filter(
      (r) => String(r.employeeId) === String(employee._id),
    );
    const daily = dayList.map((workDate) => {
      const rec = empRecords.find((r) => r.workDate === workDate);
      const minutes =
        rec && rec.regularApproved && !rec.isIncomplete
          ? rec.regularMinutes
          : 0;
      return {
        workDate,
        minutes,
        amount: Math.round((minutes * employee.hourlyRate) / 60),
      };
    });
    return {
      employeeId: employee._id,
      employeeName: employee.fullName,
      employeeCode: employee.employeeCode,
      payType: employee.payType,
      month,
      currency: company.currency,
      ...calculatePayroll(
        employee,
        empRecords,
        month,
        today(company.timezone),
      ),
      daily,
    };
  });
  res.json({ data, meta: { page, limit, total, days: dayList } });
});
reportsRouter.get(
  "/reports/payroll/export",
  requirePermission("canExportReports"),
  async (req, res) => {
    assert(
      req.auth!.permissions.canGenerateReports,
      403,
      "FORBIDDEN",
      "Report generation permission is required.",
    );
    const company = await context();
    const format = z.enum(["xlsx", "pdf"]).parse(req.query.format),
      hasRange = Boolean(req.query.from || req.query.to),
      month = hasRange
        ? String(req.query.from || today(company.timezone)).slice(0, 7)
        : monthSchema.parse(req.query.month),
      { start, end } = hasRange
        ? dateRange(req.query.from, req.query.to, today(company.timezone))
        : {
            start: `${month}-01`,
            end: DateTime.fromISO(`${month}-01`).endOf("month").toISODate()!,
          },
      periodLabel = hasRange ? `${start} to ${end}` : month,
      employeeId = objectId.optional().parse(req.query.employeeId),
      search = z.string().trim().max(100).optional().parse(req.query.search);
    const scope = canSeePay(req)
        ? await employeeScope(req)
        : { userId: req.auth!.user._id },
      match = search ? new RegExp(escapeRegex(search), "i") : undefined;
    const employees = await Employee.find({
      $and: [
        scope,
        ...(employeeId ? [{ _id: employeeId }] : []),
        ...(match
          ? [{ $or: [{ fullName: match }, { employeeCode: match }] }]
          : []),
      ],
      joiningDate: { $lte: end },
    })
      .sort({ fullName: 1, _id: 1 })
      .lean();
    const records = await Attendance.find({
      employeeId: { $in: employees.map((e) => e._id) },
      workDate: { $gte: start, $lte: end },
    }).lean();
    const fromDt = DateTime.fromISO(start, { zone: "utc" });
    const toDt = DateTime.fromISO(end, { zone: "utc" });
    const dayObjects = Array.from(
      { length: Math.max(0, Math.round(toDt.diff(fromDt, "days").days) + 1) },
      (_, i) => fromDt.plus({ days: i }),
    );
    const rows = employees.map((employee) => {
      const empRecords = records.filter(
        (r) => String(r.employeeId) === String(employee._id),
      );
      const daily = dayObjects.map((d) => {
        const workDate = d.toISODate()!;
        const rec = empRecords.find((r) => r.workDate === workDate);
        const minutes =
          rec && rec.regularApproved && !rec.isIncomplete
            ? rec.regularMinutes
            : 0;
        return {
          workDate,
          minutes,
          amount: Math.round((minutes * employee.hourlyRate) / 60),
        };
      });
      return {
        employeeName: employee.fullName,
        employeeCode: employee.employeeCode,
        ...calculatePayroll(
          employee,
          empRecords,
          month,
          today(company.timezone),
        ),
        daily,
      };
    });
    res.attachment(`Salary_${hasRange ? `${start}_${end}` : month}.${format}`);
    if (format === "xlsx") {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Salary", {
        views: [{ state: "frozen", xSplit: 2, ySplit: 1 }],
        pageSetup: {
          orientation: "landscape",
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          printTitlesRow: "1:1",
        },
      });
      sheet.columns = [
        { width: 28 },
        { width: 14 },
        ...dayObjects.map(() => ({ width: 12 })),
        { width: 12 },
        { width: 16 },
      ];
      const header = sheet.addRow([
        "Employee",
        "Code",
        ...dayObjects.map((d) => d.toFormat("d LLL\nccc")),
        "Total Hr",
        `Total (${company.currency})`,
      ]);
      header.height = 30;
      header.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FF17664E" },
        };
      });
      for (const r of rows) {
        const row = sheet.addRow([
          r.employeeName,
          r.employeeCode,
          ...r.daily.map((d) => (d.amount > 0 ? (d.amount / 100).toFixed(2) : "–")),
          (r.regularMinutes / 60).toFixed(2),
          (r.netPayable / 100).toFixed(2),
        ]);
        row.height = 20;
        row.eachCell((cell, col) => {
          cell.alignment = {
            vertical: "middle",
            horizontal: col <= 2 ? "left" : "center",
          };
          if (col === row.cellCount) {
            cell.font = { bold: true, color: { argb: "FF17664E" } };
          }
        });
      }
      res
        .type(
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
        .send(Buffer.from(await workbook.xlsx.writeBuffer()));
      return;
    }
    const margin = 30;
    const employeeWidth = 135;
    const hoursWidth = 55;
    const totalWidth = 75;
    const fixedWidth = employeeWidth + hoursWidth + totalWidth;
    const pageWidth = Math.max(
      842,
      2 * margin + fixedWidth + dayObjects.length * 42,
    );
    const doc = new PDFDocument({
      size: [595, pageWidth],
      layout: "landscape",
      margin,
      bufferPages: true,
    });
    res.type("application/pdf");
    doc.pipe(res);
    const contentWidth = pageWidth - 2 * margin;
    const dayWidth = Math.min(72, (contentWidth - fixedWidth) / Math.max(1, dayObjects.length));
    const tableWidth = fixedWidth + dayObjects.length * dayWidth;
    const hoursX = margin + employeeWidth + dayObjects.length * dayWidth;
    const totalX = hoursX + hoursWidth;
    const rowHeight = 24;
    const headerHeight = 32;
    let y = 0;
    const drawText = (val: string, x: number, top: number, w: number, align: "left" | "center" | "right" = "left") => {
      doc.text(val, x, top, { width: w, align, height: 12, ellipsis: true, lineBreak: false });
    };
    const drawHeader = () => {
      doc.font("Helvetica-Bold").fontSize(17).fillColor("#17664E");
      doc.text(company.name, margin, margin, { width: contentWidth, height: 24, ellipsis: true });
      doc.font("Helvetica").fontSize(10).fillColor("#34443B");
      doc.text(`Salary report · ${periodLabel} · ${company.currency}`, margin, margin + 23);
      y = margin + 46;
      doc.rect(margin, y, tableWidth, headerHeight).fill("#EEF5F1");
      doc.font("Helvetica-Bold").fontSize(8).fillColor("#34443B");
      drawText("Employee", margin + 6, y + 11, employeeWidth - 12);
      dayObjects.forEach((d, idx) => {
        const x = margin + employeeWidth + idx * dayWidth;
        drawText(d.toFormat("d LLL"), x, y + 5, dayWidth, "center");
        doc.font("Helvetica").fontSize(7).fillColor("#67776D");
        drawText(d.toFormat("ccc"), x, y + 17, dayWidth, "center");
        doc.font("Helvetica-Bold").fontSize(8).fillColor("#34443B");
      });
      drawText("Total Hr", hoursX, y + 11, hoursWidth, "center");
      drawText("Total", totalX, y + 11, totalWidth - 6, "right");
      doc.font("Helvetica");
      y += headerHeight;
    };
    drawHeader();
    rows.forEach((row, index) => {
      if (y + rowHeight > doc.page.height - margin) {
        doc.addPage();
        drawHeader();
      }
      if (index % 2) doc.rect(margin, y, tableWidth, rowHeight).fill("#F8FAF8");
      doc.font("Helvetica-Bold").fontSize(8).fillColor("#26312B");
      drawText(row.employeeName, margin + 6, y + 4, employeeWidth - 12);
      doc.font("Helvetica").fontSize(7).fillColor("#67776D");
      drawText(row.employeeCode, margin + 6, y + 14, employeeWidth - 12);
      doc.font("Helvetica").fontSize(8).fillColor("#26312B");
      row.daily.forEach((d, idx) => {
        const x = margin + employeeWidth + idx * dayWidth;
        drawText(
          d.amount > 0 ? (d.amount / 100).toFixed(2) : "–",
          x,
          y + 8,
          dayWidth,
          "center",
        );
      });
      drawText(`${(row.regularMinutes / 60).toFixed(2)}h`, hoursX, y + 8, hoursWidth, "center");
      doc.font("Helvetica-Bold").fillColor("#17664E");
      drawText(moneyText(row.netPayable, company.currency), totalX, y + 8, totalWidth - 6, "right");
      y += rowHeight;
    });
    if (!rows.length)
      doc
        .fontSize(10)
        .fillColor("#5c6661")
        .text("No employees matched this date range.", margin, y + 8, {
          width: contentWidth,
        });
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      doc
        .fontSize(8)
        .fillColor("#8b958f")
        .text(
          `Page ${i + 1} of ${pages.count}`,
          40,
          doc.page.height - 30,
          { width: contentWidth, align: "right", lineBreak: false },
        );
    }
    doc.end();
  },
);
reportsRouter.get("/dashboard/summary", async (req, res) => {
  const company = await context(),
    date = today(company.timezone);
  const rows = await attendanceRows(req, { from: date, to: date });
  const history = await attendanceRows(req, {
    from: DateTime.fromISO(date).minus({ days: 6 }).toISODate(),
    to: date,
  });
  const summary = summarize(rows);
  const trend = Array.from({ length: 7 }, (_, i) => {
    const day = DateTime.fromISO(date).minus({ days: 6 - i });
    return {
      date: day.toISODate(),
      label: day.toFormat("ccc"),
      ...summarize(history.filter((r) => r.workDate === day.toISODate())),
    };
  });
  const people = await Employee.countDocuments({
    $and: [await employeeScope(req), { status: "ACTIVE" }],
  });
  res.json({
    data: {
      date,
      company,
      ...summary,
      headcount: people,
      attendanceRate: rows.length
        ? Math.round((summary.present / rows.length) * 100)
        : 0,
      trend,
      recent: rows
        .filter((r) => r.inTime)
        .sort((a, b) => +new Date(b.inTime!) - +new Date(a.inTime!))
        .slice(0, 5),
    },
  });
});
