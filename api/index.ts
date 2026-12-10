import "dotenv/config";
import express from "express";
import path from "path";
import dns from "node:dns/promises";
import net from "node:net";
import { db, createTables, createInfectionTable } from "../src/lib/db.js";
import { parse } from "csv-parse/sync";
import { syncGoogleSheets, extractSheetId } from "../sync.js";
import { memoryCache } from "../src/lib/cache.js";

export const app = express();

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Initialize DB and mandatory indexes safely
let dbInitialized = false;
async function ensureDbInitialized() {
  if (dbInitialized) return;
  try {
    await createTables();
    await createInfectionTable();
    console.log("Database tables and mandatory indexes verified successfully!");
    dbInitialized = true;
  } catch (error) {
    console.error("Failed to create tables or sync data:", error);
    throw error;
  }
}

// Sync endpoint from Google Sheets (Manual event-driven trigger)
app.post("/api/sync", async (req, res) => {
  try {
    await ensureDbInitialized();
    const { sheetId } = req.body || {};
    const cleanId = extractSheetId(sheetId || "");
    if (cleanId) {
      await db.execute({
        sql: "INSERT INTO vaccine_settings (key, value) VALUES ('sheet_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [cleanId]
      });
      memoryCache.setSetting("sheet_id", cleanId);
    }
    const result = await syncGoogleSheets(cleanId);
    // Invalidate and refresh cache
    memoryCache.invalidateAll();
    res.json({ status: "success", message: "Synced successfully from Google Sheets", data: result });
  } catch (err: any) {
    res.json({ status: "error", message: err.message });
  }
});

// ==========================================
// Needlestick Case PDF Storage (Direct Turso DB + Bounded In-Memory Cache)
// Works automatically on Vercel with zero extra env vars or logins!
// ==========================================
const MAX_PDF_BYTES = 3 * 1024 * 1024; // 3 MB (fits safely within Vercel 4.5MB request limit after base64)

function sanitizeCasePdfFilename(caseName: string, fallbackId?: string): string {
  const cleaned = String(caseName || "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.pdf$/i, "")
    .slice(0, 110)
    .trim();

  const base = cleaned || String(fallbackId || "needlestick-case").replace(/[^a-zA-Z0-9_-]/g, "") || "needlestick-case";
  return `${base}.pdf`;
}

function mapNeedlestickRow(row: Record<string, any>) {
  const hasReport = Number(row.has_report) === 1;
  const hasVirus1 = Number(row.has_virus1) === 1;
  const hasVirus2 = Number(row.has_virus2) === 1;
  const hasVirus3 = Number(row.has_virus3) === 1;
  const allComplete = hasReport && hasVirus1 && hasVirus2 && hasVirus3;
  const reportStatus = (allComplete || String(row.report_status || "") === "closed") ? "closed" : "open";
  return {
    id: Number(row.id),
    injuredName: row.injured_name ? String(row.injured_name) : "",
    nationalId: row.national_id ? String(row.national_id) : "",
    incidentDate: row.incident_date ? String(row.incident_date) : "",
    hasReport,
    hasVirus1,
    hasVirus2,
    hasVirus3,
    reportStatus,
    notes: row.notes ? String(row.notes) : "",
    pdfFileId: row.pdf_file_id ? String(row.pdf_file_id) : "",
    pdfFileName: row.pdf_file_name ? String(row.pdf_file_name) : "",
    createdAt: row.created_at ? String(row.created_at) : ""
  };
}

app.post("/api/needlestick/pdf/upload", async (req, res) => {
  try {
    await ensureDbInitialized();

    const incidentId = Number(req.body?.incidentId);
    if (!Number.isInteger(incidentId) || incidentId <= 0) {
      res.status(400).json({ status: "error", message: "معرف الحالة غير صالح" });
      return;
    }

    const rawBase64 = String(req.body?.pdfBase64 || "").replace(/^data:application\/pdf;base64,/i, "").trim();
    if (!rawBase64) {
      res.status(400).json({ status: "error", message: "يرجى اختيار ملف PDF صالح" });
      return;
    }

    const pdfBuffer = Buffer.from(rawBase64, "base64");
    if (pdfBuffer.length < 5 || pdfBuffer.length > MAX_PDF_BYTES) {
      res.status(400).json({ status: "error", message: "حجم ملف PDF يجب أن لا يتجاوز 3 ميجابايت" });
      return;
    }

    if (pdfBuffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      res.status(400).json({ status: "error", message: "الملف المحدد ليس ملف PDF صالحاً" });
      return;
    }

    const incResult = await db.execute({
      sql: "SELECT id, injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, report_status, notes, pdf_file_id, pdf_file_name, created_at FROM needlestick_incidents WHERE id = ? LIMIT 1",
      args: [incidentId]
    });

    if (incResult.rows.length === 0) {
      res.status(404).json({ status: "error", message: "لم يتم العثور على سجل الحالة" });
      return;
    }

    const incident = mapNeedlestickRow(incResult.rows[0] as Record<string, any>);
    const desiredName = sanitizeCasePdfFilename(
      String(req.body?.caseName || incident.injuredName || ""),
      incident.nationalId || `case_${incident.id}`
    );
    const savedFileId = `turso_${incidentId}`;
    const nowIso = new Date().toISOString();

    await db.execute({
      sql: `INSERT INTO needlestick_pdfs (incident_id, file_name, file_size, pdf_data, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(incident_id) DO UPDATE SET
              file_name = excluded.file_name,
              file_size = excluded.file_size,
              pdf_data = excluded.pdf_data,
              updated_at = excluded.updated_at`,
      args: [incidentId, desiredName, pdfBuffer.length, rawBase64, nowIso]
    });

    await db.execute({
      sql: "UPDATE needlestick_incidents SET pdf_file_id = ?, pdf_file_name = ? WHERE id = ?",
      args: [savedFileId, desiredName, incidentId]
    });

    const updatedIncident = {
      ...incident,
      pdfFileId: savedFileId,
      pdfFileName: desiredName
    };

    // Optimistic Write-Through: update both incident cache and bounded PDF cache (0 extra DB reads)
    memoryCache.mutateNeedlestick(updatedIncident);
    memoryCache.setNeedlestickPdf(incidentId, desiredName, rawBase64);

    res.json({
      status: "success",
      message: `تم حفظ الملف (${desiredName}) بنجاح`,
      incident: updatedIncident
    });
  } catch (err: any) {
    console.error("Turso PDF Upload Error:", err);
    res.status(500).json({ status: "error", message: "حدث خطأ أثناء حفظ ملف PDF في قاعدة البيانات" });
  }
});

app.get("/api/needlestick/pdf/download/:incidentId", async (req, res) => {
  try {
    await ensureDbInitialized();

    const incidentId = Number(req.params.incidentId);
    if (!Number.isInteger(incidentId) || incidentId <= 0) {
      res.status(400).json({ status: "error", message: "معرف الحالة غير صالح" });
      return;
    }

    // 1. Check bounded in-memory PDF cache first (0 Turso row reads)
    let fileName = "";
    let pdfBase64 = "";
    const cachedPdf = memoryCache.getNeedlestickPdf(incidentId);
    if (cachedPdf) {
      fileName = cachedPdf.fileName;
      pdfBase64 = cachedPdf.pdfBase64;
    } else {
      // 2. Cache Miss: Targeted indexed PK lookup (explicit columns only)
      const result = await db.execute({
        sql: "SELECT file_name, pdf_data FROM needlestick_pdfs WHERE incident_id = ? LIMIT 1",
        args: [incidentId]
      });
      if (result.rows.length === 0) {
        res.status(404).json({ status: "error", message: "لا يوجد ملف PDF مرفق لهذه الحالة" });
        return;
      }
      fileName = result.rows[0].file_name ? String(result.rows[0].file_name) : `case_${incidentId}.pdf`;
      pdfBase64 = result.rows[0].pdf_data ? String(result.rows[0].pdf_data) : "";
      if (pdfBase64) {
        memoryCache.setNeedlestickPdf(incidentId, fileName, pdfBase64);
      }
    }

    if (!pdfBase64) {
      res.status(404).json({ status: "error", message: "لا يوجد ملف PDF مرفق لهذه الحالة" });
      return;
    }

    const pdfBytes = Buffer.from(pdfBase64, "base64");
    const safeDownloadName = sanitizeCasePdfFilename(fileName, `case_${incidentId}`);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="case_${incidentId}.pdf"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`
    );
    res.send(pdfBytes);
  } catch (err: any) {
    console.error("Turso PDF Download Error:", err);
    res.status(500).json({ status: "error", message: "حدث خطأ أثناء تنزيل ملف PDF" });
  }
});

app.post("/api/needlestick/pdf/delete", async (req, res) => {
  try {
    await ensureDbInitialized();

    const incidentId = Number(req.body?.incidentId);
    if (!Number.isInteger(incidentId) || incidentId <= 0) {
      res.status(400).json({ status: "error", message: "معرف الحالة غير صالح" });
      return;
    }

    const incResult = await db.execute({
      sql: "SELECT id, injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, report_status, notes, pdf_file_id, pdf_file_name, created_at FROM needlestick_incidents WHERE id = ? LIMIT 1",
      args: [incidentId]
    });

    if (incResult.rows.length === 0) {
      res.status(404).json({ status: "error", message: "لم يتم العثور على سجل الحالة" });
      return;
    }

    const incident = mapNeedlestickRow(incResult.rows[0] as Record<string, any>);

    await db.execute({
      sql: "DELETE FROM needlestick_pdfs WHERE incident_id = ?",
      args: [incidentId]
    });

    await db.execute({
      sql: "UPDATE needlestick_incidents SET pdf_file_id = '', pdf_file_name = '' WHERE id = ?",
      args: [incidentId]
    });

    const updatedIncident = {
      ...incident,
      pdfFileId: "",
      pdfFileName: ""
    };

    memoryCache.removeNeedlestickPdf(incidentId);
    memoryCache.mutateNeedlestick(updatedIncident);
    res.json({ status: "success", message: "تم حذف ملف PDF بنجاح", incident: updatedIncident });
  } catch (err: any) {
    console.error("Turso PDF Delete Error:", err);
    res.status(500).json({ status: "error", message: "حدث خطأ أثناء حذف ملف PDF" });
  }
});

// ==========================================
// Mizan Al-Adaa (ميزان الأداء) Per-Indicator Ingest Integration
// Stores dedicated per-indicator URLs in Turso (vaccine_settings) with Cache-Aside
// and proxies GET (test-link) & POST (export) with strict HTTPS + DNS SSRF protection.
// ==========================================
const MIZAN_SETTING_KEY = "mizan_config";
const DEFAULT_SOURCE_APP_NAME = "برنامج التطعيمات";

interface MizanIndicatorLink {
  url: string;
  kpiName: string;
}

interface MizanConfig {
  links: Record<string, MizanIndicatorLink>;
  autoExportEnabled: boolean;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = String(ip || "").trim().toLowerCase();
  if (!clean) return true;
  if (net.isIPv4(clean)) return isPrivateOrReservedIpv4(clean);
  if (net.isIPv6(clean)) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) return true;
    if (clean.startsWith("ff")) return true;
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice(7);
      if (net.isIPv4(mapped)) return isPrivateOrReservedIpv4(mapped);
      const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateOrReservedIpv4(v4);
      }
      return true;
    }
    return false;
  }
  return true;
}

function normalizeMizanIndicatorUrlSyntax(rawInput: string): { url: string; hostname: string } {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    throw new Error("يرجى إدخال رابط استقبال ميزان الأداء الخاص بالمؤشر");
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("صيغة الرابط غير صالحة، يرجى إدخال رابط كامل مثل https://mueh-ipc-kpis.vercel.app/api/ingest/<معرّف-المؤشر>");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("يجب أن يبدأ رابط الاستقبال بـ https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("الرابط غير مسموح باحتوائه على بيانات مصادقة");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error("منفذ الرابط غير مدعوم");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    net.isIP(host) !== 0
  ) {
    throw new Error("يرجى إدخال نطاق عام صالح لتطبيق ميزان الأداء");
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.includes("..") || !/\/api\/ingest\/[^/?#]+$/i.test(cleanPath)) {
    throw new Error("يجب أن يحتوي الرابط على مسار المؤشر الكامل بصيغة /api/ingest/<معرّف-المؤشر>");
  }

  // Use the exact indicator URL verbatim without ever appending /api/ingest again
  return {
    url: `${parsed.origin}${cleanPath}`,
    hostname: host
  };
}

async function resolveAndValidateMizanIndicatorUrl(rawInput: string): Promise<string> {
  const { url, hostname } = normalizeMizanIndicatorUrlSyntax(rawInput);

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error("تعذر الوصول إلى نطاق تطبيق ميزان الأداء، يرجى التحقق من الرابط");
  }
  if (!records.length || records.some(r => isPrivateOrReservedIp(r.address))) {
    throw new Error("العنوان المستهدف غير مسموح به لأسباب أمنية");
  }

  return url;
}

function sanitizeMizanConfig(raw: any): MizanConfig {
  const links: Record<string, MizanIndicatorLink> = {};
  if (raw?.links && typeof raw.links === "object" && !Array.isArray(raw.links)) {
    const entries = Object.entries(raw.links).slice(0, 50);
    for (const [k, v] of entries) {
      const cleanKey = String(k || "").trim().slice(0, 80);
      if (!cleanKey) continue;
      const rawUrl = typeof v === "string" ? v : String((v as any)?.url || "");
      const trimmedUrl = rawUrl.trim();
      if (!trimmedUrl) continue;
      const normalizedUrl = normalizeMizanIndicatorUrlSyntax(trimmedUrl).url;
      const kpiName = typeof v === "object" && v !== null
        ? String((v as any).kpiName || "").trim().slice(0, 240)
        : "";
      links[cleanKey] = { url: normalizedUrl, kpiName };
    }
  }
  // Enabled by default (true) for existing and new configs unless explicitly turned off
  const autoExportEnabled = raw?.autoExportEnabled !== false;
  return { links, autoExportEnabled };
}

async function readMizanConfig(): Promise<MizanConfig> {
  const cached = memoryCache.getSetting(MIZAN_SETTING_KEY);
  if (cached !== null) {
    if (cached === "__UNSET__") {
      return { links: {}, autoExportEnabled: true };
    }
    try {
      return sanitizeMizanConfig(JSON.parse(cached));
    } catch {
      return { links: {}, autoExportEnabled: true };
    }
  }

  const result = await db.execute({
    sql: "SELECT value FROM vaccine_settings WHERE key = ? LIMIT 1",
    args: [MIZAN_SETTING_KEY]
  });

  if (result.rows.length > 0 && typeof result.rows[0].value === "string") {
    const raw = result.rows[0].value;
    memoryCache.setSetting(MIZAN_SETTING_KEY, raw);
    try {
      return sanitizeMizanConfig(JSON.parse(raw));
    } catch {
      return { links: {}, autoExportEnabled: true };
    }
  }

  memoryCache.setSetting(MIZAN_SETTING_KEY, "__UNSET__");
  return { links: {}, autoExportEnabled: true };
}

app.get("/api/mizan/config", async (_req, res) => {
  try {
    await ensureDbInitialized();
    const config = await readMizanConfig();
    res.json({ status: "success", config });
  } catch (err: any) {
    console.error("Load Mizan Config Error:", err);
    res.status(500).json({ status: "error", error: "تعذر تحميل إعدادات ميزان الأداء" });
  }
});

app.post("/api/mizan/config", async (req, res) => {
  try {
    await ensureDbInitialized();
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const existing = await readMizanConfig();
    // Preserve existing saved links when toggling autoExportEnabled alone, and preserve autoExportEnabled when omitted
    const mergedRaw = {
      links: body.links !== undefined ? body.links : existing.links,
      autoExportEnabled: typeof body.autoExportEnabled === "boolean" ? body.autoExportEnabled : existing.autoExportEnabled
    };
    const config = sanitizeMizanConfig(mergedRaw);
    const serialized = JSON.stringify(config);

    await db.execute({
      sql: "INSERT INTO vaccine_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      args: [MIZAN_SETTING_KEY, serialized]
    });
    memoryCache.setSetting(MIZAN_SETTING_KEY, serialized);

    res.json({
      status: "success",
      message: "تم حفظ إعدادات ميزان الأداء بنجاح",
      config
    });
  } catch (err: any) {
    const msg = err && err.message ? String(err.message) : "تعذر حفظ روابط ميزان الأداء";
    res.status(400).json({ status: "error", error: msg });
  }
});

app.post("/api/mizan/test-link", async (req, res) => {
  try {
    const targetUrl = await resolveAndValidateMizanIndicatorUrl(String(req.body?.url || ""));

    const upstreamRes = await fetch(targetUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12000)
    });

    const rawText = await upstreamRes.text();
    if (rawText.length > 2 * 1024 * 1024) {
      res.status(502).json({ status: "error", error: "حجم استجابة ميزان الأداء أكبر من المسموح" });
      return;
    }

    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      res.status(502).json({ status: "error", error: "الرابط لا يُرجع استجابة JSON صالحة" });
      return;
    }

    if (!upstreamRes.ok || (data && data.error)) {
      res.status(upstreamRes.ok ? 400 : upstreamRes.status).json({
        status: "error",
        error: String(data?.error || data?.message || `فشل اختبار الرابط (رمز ${upstreamRes.status})`)
      });
      return;
    }

    const kpiObj = data && data.kpi && typeof data.kpi === "object" ? data.kpi : null;
    const kpiName = kpiObj && kpiObj.name ? String(kpiObj.name).trim().slice(0, 240) : "";
    if (!kpiName) {
      res.status(502).json({
        status: "error",
        error: "لم يتم العثور على اسم المؤشر (kpi.name) في استجابة ميزان الأداء"
      });
      return;
    }

    res.json({
      status: "success",
      url: targetUrl,
      kpi: {
        id: String(kpiObj?.id ?? "").trim().slice(0, 120),
        policyCode: String(kpiObj?.policyCode ?? "").trim().slice(0, 120),
        name: kpiName
      }
    });
  } catch (err: any) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const msg = isTimeout
      ? "انتهت مهلة الاتصال برابط ميزان الأداء، يرجى المحاولة مرة أخرى"
      : (err && err.message ? String(err.message) : "تعذر اختبار رابط ميزان الأداء");
    res.status(400).json({ status: "error", error: msg });
  }
});

app.post("/api/mizan/export", async (req, res) => {
  try {
    const targetUrl = await resolveAndValidateMizanIndicatorUrl(String(req.body?.url || ""));
    const sourceApp = String(req.body?.sourceApp || DEFAULT_SOURCE_APP_NAME).trim().slice(0, 120) || DEFAULT_SOURCE_APP_NAME;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    // Deduplicate and sort monthly items ascending (YYYY-MM)
    const periodMap = new Map<string, number>();
    for (const item of rawItems.slice(0, 240)) {
      const period = String(item?.period || "").trim();
      const value = Number(item?.value);
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(period) && Number.isFinite(value)) {
        periodMap.set(period, value);
      }
    }

    const cleanedItems = Array.from(periodMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, value]) => ({ period, value }));

    if (cleanedItems.length === 0) {
      res.status(400).json({
        status: "error",
        error: "لا توجد بيانات شهرية صالحة للتصدير لهذا المؤشر"
      });
      return;
    }

    // Exact per-indicator JSON payload (no policyCode, no auth headers)
    const payload = {
      replaceExisting: req.body?.replaceExisting !== false,
      sourceApp,
      items: cleanedItems
    };

    const upstreamRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15000)
    });

    const rawText = await upstreamRes.text();
    let data: any = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (!upstreamRes.ok || (data && data.error)) {
      const errMsg =
        (data && (data.error || data.message))
          ? String(data.error || data.message)
          : `فشل إرسال البيانات إلى ميزان الأداء (رمز ${upstreamRes.status})`;
      res.status(upstreamRes.ok ? 400 : upstreamRes.status).json({
        status: "error",
        error: errMsg
      });
      return;
    }

    const appliedCount =
      data && typeof data.appliedCount === "number"
        ? data.appliedCount
        : cleanedItems.length;

    res.json({
      status: "success",
      appliedCount,
      sentCount: cleanedItems.length,
      kpiName: data?.kpi?.name ? String(data.kpi.name).trim().slice(0, 240) : "",
      data
    });
  } catch (err: any) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    const msg = isTimeout
      ? "انتهت مهلة الإرسال إلى رابط ميزان الأداء، يرجى المحاولة مرة أخرى"
      : (err && err.message ? String(err.message) : "تعذر الاتصال برابط ميزان الأداء أثناء التصدير");
    res.status(400).json({ status: "error", error: msg });
  }
});

// ==========================================
// Print Header Logos (Google Drive Right & Left Logos)
// Stores validated Google Drive logo URLs/IDs in Turso (vaccine_settings)
// and serves raster images safely via fixed Google Drive endpoints by fileId only.
// ==========================================
const PRINT_LOGOS_SETTING_KEY = "print_header_logos";
const GOOGLE_DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,80}$/;
const ALLOWED_GOOGLE_DRIVE_HOSTS = new Set([
  "drive.google.com",
  "drive.usercontent.google.com",
  "lh3.googleusercontent.com"
]);
const ALLOWED_LOGO_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);
const MAX_LOGO_IMAGE_BYTES = 5 * 1024 * 1024;
const DRIVE_IMAGE_CACHE_TTL_MS = 15 * 60 * 1000;
const driveImageCache = new Map<string, { buffer: Buffer; contentType: string; expiresAt: number }>();

interface PrintHeaderLogosConfig {
  rightLogoUrl: string;
  rightLogoFileId: string;
  leftLogoUrl: string;
  leftLogoFileId: string;
}

function emptyPrintHeaderLogos(): PrintHeaderLogosConfig {
  return {
    rightLogoUrl: "",
    rightLogoFileId: "",
    leftLogoUrl: "",
    leftLogoFileId: ""
  };
}

function parseGoogleDriveLogoLink(rawInput: string, sideLabel: string): { url: string; fileId: string } {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    return { url: "", fileId: "" };
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`صيغة رابط Google Drive (${sideLabel}) غير صالحة`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`يجب أن يبدأ رابط Google Drive (${sideLabel}) بـ https://`);
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== "443")) {
    throw new Error(`رابط Google Drive (${sideLabel}) غير صالح`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GOOGLE_DRIVE_HOSTS.has(host)) {
    throw new Error(`يرجى إدخال رابط مشاركة من Google Drive فقط (${sideLabel})`);
  }

  let candidateId = "";
  const pathMatch = parsed.pathname.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]{10,80})(?:\/|$|=)/);
  if (pathMatch && pathMatch[1]) {
    candidateId = pathMatch[1];
  } else {
    const queryId = parsed.searchParams.get("id") || "";
    if (queryId) {
      candidateId = queryId.trim();
    }
  }

  if (!GOOGLE_DRIVE_FILE_ID_REGEX.test(candidateId)) {
    throw new Error(`تعذر استخراج معرّف الصورة من رابط Google Drive (${sideLabel})، تأكد من نسخ رابط المشاركة الكامل`);
  }

  return {
    url: trimmed.slice(0, 500),
    fileId: candidateId
  };
}

function sanitizePrintHeaderLogosConfig(raw: any): PrintHeaderLogosConfig {
  const right = parseGoogleDriveLogoLink(String(raw?.rightLogoUrl || ""), "الشعار الأيمن");
  const left = parseGoogleDriveLogoLink(String(raw?.leftLogoUrl || ""), "الشعار الأيسر");
  return {
    rightLogoUrl: right.url,
    rightLogoFileId: right.fileId,
    leftLogoUrl: left.url,
    leftLogoFileId: left.fileId
  };
}

async function readPrintHeaderLogosConfig(): Promise<PrintHeaderLogosConfig> {
  const cached = memoryCache.getSetting(PRINT_LOGOS_SETTING_KEY);
  if (cached !== null) {
    if (cached === "__UNSET__") return emptyPrintHeaderLogos();
    try {
      return sanitizePrintHeaderLogosConfig(JSON.parse(cached));
    } catch {
      return emptyPrintHeaderLogos();
    }
  }

  const result = await db.execute({
    sql: "SELECT value FROM vaccine_settings WHERE key = ? LIMIT 1",
    args: [PRINT_LOGOS_SETTING_KEY]
  });

  if (result.rows.length > 0 && typeof result.rows[0].value === "string") {
    const raw = result.rows[0].value;
    memoryCache.setSetting(PRINT_LOGOS_SETTING_KEY, raw);
    try {
      return sanitizePrintHeaderLogosConfig(JSON.parse(raw));
    } catch {
      return emptyPrintHeaderLogos();
    }
  }

  memoryCache.setSetting(PRINT_LOGOS_SETTING_KEY, "__UNSET__");
  return emptyPrintHeaderLogos();
}

app.get("/api/print-logos", async (_req, res) => {
  try {
    await ensureDbInitialized();
    const config = await readPrintHeaderLogosConfig();
    res.json({ status: "success", config });
  } catch (err: any) {
    console.error("Load Print Logos Error:", err);
    res.status(500).json({ status: "error", error: "تعذر تحميل إعدادات شعارات الترويسة" });
  }
});

app.post("/api/print-logos", async (req, res) => {
  try {
    await ensureDbInitialized();
    const config = sanitizePrintHeaderLogosConfig(req.body || {});
    const serialized = JSON.stringify(config);

    await db.execute({
      sql: "INSERT INTO vaccine_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      args: [PRINT_LOGOS_SETTING_KEY, serialized]
    });
    memoryCache.setSetting(PRINT_LOGOS_SETTING_KEY, serialized);

    res.json({
      status: "success",
      message: "تم حفظ شعارات الترويسة بنجاح",
      config
    });
  } catch (err: any) {
    const msg = err && err.message ? String(err.message) : "تعذر حفظ شعارات الترويسة";
    res.status(400).json({ status: "error", error: msg });
  }
});

app.get("/api/print-logos/image/:fileId", async (req, res) => {
  try {
    const fileId = String(req.params.fileId || "").trim();
    if (!GOOGLE_DRIVE_FILE_ID_REGEX.test(fileId)) {
      res.status(400).json({ status: "error", error: "معرّف صورة Google Drive غير صالح" });
      return;
    }

    const now = Date.now();
    const cached = driveImageCache.get(fileId);
    if (cached && cached.expiresAt > now) {
      res.setHeader("Content-Type", cached.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=900");
      res.send(cached.buffer);
      return;
    }

    const safeId = encodeURIComponent(fileId);
    const candidateUrls = [
      `https://drive.google.com/thumbnail?id=${safeId}&sz=w600`,
      `https://lh3.googleusercontent.com/d/${safeId}=w600`,
      `https://drive.google.com/uc?export=download&id=${safeId}`
    ];

    let fetchedBuffer: Buffer | null = null;
    let fetchedContentType = "";

    for (const upstreamUrl of candidateUrls) {
      try {
        const upstreamRes = await fetch(upstreamUrl, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
          headers: {
            Accept: "image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5"
          }
        });

        if (!upstreamRes.ok) continue;

        try {
          const finalUrl = new URL(upstreamRes.url || upstreamUrl);
          const finalHost = finalUrl.hostname.toLowerCase();
          const isTrustedGoogleHost =
            finalUrl.protocol === "https:" &&
            (finalHost === "google.com" ||
              finalHost.endsWith(".google.com") ||
              finalHost.endsWith(".googleusercontent.com"));
          if (!isTrustedGoogleHost) continue;
        } catch {
          continue;
        }

        const rawCt = String(upstreamRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!ALLOWED_LOGO_IMAGE_MIME_TYPES.has(rawCt)) continue;

        const contentLen = Number(upstreamRes.headers.get("content-length") || 0);
        if (contentLen > MAX_LOGO_IMAGE_BYTES) continue;

        const arrBuf = await upstreamRes.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length === 0 || buf.length > MAX_LOGO_IMAGE_BYTES) continue;

        fetchedBuffer = buf;
        fetchedContentType = rawCt === "image/jpg" ? "image/jpeg" : rawCt;
        break;
      } catch {
        continue;
      }
    }

    if (!fetchedBuffer || !fetchedContentType) {
      res.status(404).json({
        status: "error",
        error: "تعذر تحميل الصورة من Google Drive، تأكد من أن مشاركة الملف مضبوطة على (أي شخص لديه الرابط)"
      });
      return;
    }

    if (driveImageCache.size >= 20) {
      const oldestKey = driveImageCache.keys().next().value;
      if (oldestKey) driveImageCache.delete(oldestKey);
    }
    driveImageCache.set(fileId, {
      buffer: fetchedBuffer,
      contentType: fetchedContentType,
      expiresAt: now + DRIVE_IMAGE_CACHE_TTL_MS
    });

    res.setHeader("Content-Type", fetchedContentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=900");
    res.send(fetchedBuffer);
  } catch (err) {
    console.error("Drive Logo Proxy Error:", err);
    res.status(502).json({ status: "error", error: "تعذر جلب الصورة من Google Drive" });
  }
});

// Main API Endpoint with In-Memory Cache-Aside Pattern & Query Optimization
app.all("/api", async (req, res) => {
  // Both GET query params and POST body could contain action
  const params = { ...req.query, ...req.body };
  const action = params.action;

  try {
    await ensureDbInitialized();

    if (action === "getEmployee") {
      const nationalId = String(params.nationalId || "").trim();
      if (!nationalId) {
        res.json({ status: "error", message: "National ID is required" });
        return;
      }

      // 1. Check in-memory cache first (0 cloud row reads)
      const cached = memoryCache.getEmployee(nationalId);
      if (cached) {
        const doses: string[] = [];
        if (cached.dose1) doses.push(String(cached.dose1));
        if (cached.dose2) doses.push(String(cached.dose2));
        if (cached.dose3) doses.push(String(cached.dose3));

        res.json({
          status: "success",
          source: "cache",
          employee: { ...cached, doses }
        });
        return;
      }

      // 2. Cache Miss: Targeted indexed query specifying ONLY required columns (No SELECT *)
      const result = await db.execute({
        sql: "SELECT nationalId, name, category, phone, dose1, dose2, dose3, notes FROM vaccine_employees WHERE nationalId = ? LIMIT 1",
        args: [nationalId]
      });

      if (result.rows.length > 0) {
        const emp = result.rows[0];
        const employeeData = {
          nationalId: String(emp.nationalId),
          name: emp.name ? String(emp.name) : "",
          category: emp.category ? String(emp.category) : "",
          phone: emp.phone ? String(emp.phone) : "",
          dose1: emp.dose1 ? String(emp.dose1) : "",
          dose2: emp.dose2 ? String(emp.dose2) : "",
          dose3: emp.dose3 ? String(emp.dose3) : "",
          notes: emp.notes ? String(emp.notes) : "",
          doses: [] as string[]
        };
        if (emp.dose1) employeeData.doses.push(String(emp.dose1));
        if (emp.dose2) employeeData.doses.push(String(emp.dose2));
        if (emp.dose3) employeeData.doses.push(String(emp.dose3));

        // Store in memory cache for subsequent zero-cost reads
        memoryCache.mutateEmployee(employeeData);

        res.json({ status: "success", source: "database", employee: employeeData });
      } else {
        res.json({ status: "error", message: "Employee not found" });
      }
    } 
    else if (action === "getAllEmployees") {
      // 1. Check in-memory cache first (0 cloud row reads)
      const cached = memoryCache.getAllEmployees();
      if (cached && !params.forceRefresh) {
        res.json({ status: "success", source: "cache", employees: cached });
        return;
      }

      // 2. Cache Miss: Targeted indexed query with strict projection (No SELECT *) and pagination limit
      const limit = Math.min(Math.max(parseInt(String(params.limit || 5000), 10) || 5000, 1), 10000);
      const offset = Math.max(parseInt(String(params.offset || 0), 10) || 0, 0);

      const result = await db.execute({
        sql: "SELECT nationalId, name, category, phone, dose1, dose2, dose3, notes FROM vaccine_employees ORDER BY nationalId ASC LIMIT ? OFFSET ?",
        args: [limit, offset]
      });

      const formattedEmployees = result.rows.map(row => ({
        nationalId: String(row.nationalId),
        name: row.name ? String(row.name) : "",
        category: row.category ? String(row.category) : "",
        phone: row.phone ? String(row.phone) : "",
        dose1: row.dose1 ? String(row.dose1) : "",
        dose2: row.dose2 ? String(row.dose2) : "",
        dose3: row.dose3 ? String(row.dose3) : "",
        notes: row.notes ? String(row.notes) : ""
      }));

      // Cache full dataset in memory with 10min TTL
      memoryCache.setAllEmployees(formattedEmployees);

      res.json({ status: "success", source: "database", employees: formattedEmployees });
    }
    else if (action === "saveEmployee" || action === "saveEmployeeData") {
      const { nationalId, oldNationalId, name, category, phone, dose1, dose2, dose3, notes } = params;
      
      const cleanId = String(nationalId || "").trim();
      const cleanOldId = oldNationalId ? String(oldNationalId).trim() : cleanId;

      if (!cleanId) {
        res.json({ status: "error", message: "National ID is required" });
        return;
      }

      // Handle ID change if modified
      if (cleanOldId && cleanOldId !== cleanId) {
        await db.execute({
          sql: "DELETE FROM vaccine_employees WHERE nationalId = ?",
          args: [cleanOldId]
        });
      }

      // Atomic UPSERT (No prior SELECT * read-before-write)
      await db.execute({
        sql: `INSERT INTO vaccine_employees (nationalId, name, category, phone, dose1, dose2, dose3, notes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(nationalId) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                phone = excluded.phone,
                dose1 = excluded.dose1,
                dose2 = excluded.dose2,
                dose3 = excluded.dose3,
                notes = excluded.notes`,
        args: [
          cleanId,
          String(name || "").trim(),
          String(category || "").trim(),
          String(phone || "").trim(),
          String(dose1 || "").trim(),
          String(dose2 || "").trim(),
          String(dose3 || "").trim(),
          String(notes || "").trim()
        ]
      });

      const updatedRecord = {
        nationalId: cleanId,
        name: String(name || "").trim(),
        category: String(category || "").trim(),
        phone: String(phone || "").trim(),
        dose1: String(dose1 || "").trim(),
        dose2: String(dose2 || "").trim(),
        dose3: String(dose3 || "").trim(),
        notes: String(notes || "").trim()
      };

      // Optimistic Write-Through: Update in-memory cache directly without re-reading from cloud DB
      memoryCache.mutateEmployee(updatedRecord, cleanOldId);

      res.json({ status: "success", message: "Employee saved successfully", employee: updatedRecord });
    }
    else if (action === "saveMultipleEmployees") {
      const employeesArray = typeof params.employees === "string" ? JSON.parse(params.employees) : params.employees;
      if (!employeesArray || !Array.isArray(employeesArray) || !employeesArray.length) {
        res.json({ status: "error", message: "No employees provided" });
        return;
      }

      // Atomic batch upsert with NO prior SELECT read-before-write
      const updatedList: any[] = [];
      for (const emp of employeesArray) {
        const id = String(emp.nationalId || "").trim();
        if (!id) continue;

        const record = {
          nationalId: id,
          name: String(emp.name || "").trim(),
          category: String(emp.category || "").trim(),
          phone: String(emp.phone || "").trim(),
          dose1: String(emp.dose1 || "").trim(),
          dose2: String(emp.dose2 || "").trim(),
          dose3: String(emp.dose3 || "").trim(),
          notes: String(emp.notes || "").trim()
        };

        await db.execute({
          sql: `INSERT INTO vaccine_employees (nationalId, name, category, phone, dose1, dose2, dose3, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(nationalId) DO UPDATE SET
                  name = excluded.name,
                  category = excluded.category,
                  phone = excluded.phone,
                  dose1 = excluded.dose1,
                  dose2 = excluded.dose2,
                  dose3 = excluded.dose3,
                  notes = excluded.notes`,
          args: [
            record.nationalId,
            record.name,
            record.category,
            record.phone,
            record.dose1,
            record.dose2,
            record.dose3,
            record.notes
          ]
        });
        updatedList.push(record);
      }

      // Local Mutation in memory cache
      memoryCache.mutateMultipleEmployees(updatedList);

      res.json({ status: "success", message: "Employees saved successfully", count: updatedList.length });
    }
    else if (action === "deleteEmployee") {
      const nationalId = String(params.nationalId || "").trim();
      await db.execute({
        sql: "DELETE FROM vaccine_employees WHERE nationalId = ?",
        args: [nationalId]
      });

      // Local Cache Mutation: Remove from memory without cloud re-fetch
      memoryCache.removeEmployee(nationalId);

      res.json({ status: "success", message: "Employee deleted" });
    }
    else if (action === "deleteMultipleEmployees") {
      const nationalIds = typeof params.nationalIds === "string" ? JSON.parse(params.nationalIds) : params.nationalIds;
      if (nationalIds && Array.isArray(nationalIds) && nationalIds.length > 0) {
        for (const id of nationalIds) {
          await db.execute({
            sql: "DELETE FROM vaccine_employees WHERE nationalId = ?",
            args: [String(id).trim()]
          });
        }
        memoryCache.removeMultipleEmployees(nationalIds);
      }
      res.json({ status: "success", message: "Employees deleted" });
    }
    else if (action === "importEmployees") {
      const employeesArray = typeof params.employees === "string" ? JSON.parse(params.employees) : params.employees;
      if (!employeesArray || !Array.isArray(employeesArray)) {
        res.json({ status: "error", message: "بيانات الموظفين غير صالحة" });
        return;
      }
      
      const mode = params.mode || "replace";
      if (mode === "replace") {
        await db.execute("DELETE FROM vaccine_employees");
      }
      
      // Deduplicate by nationalId, keeping the last occurrence
      const dedupedMap = new Map<string, any>();
      const seenIds = new Set<string>();
      for (const emp of employeesArray) {
        let nationalId = String(emp.nationalId || "").trim();
        
        const isPlaceholder = !nationalId || 
                              ['-', 'لا يوجد', 'بدون', '0', 'none', 'n/a', 'na', 'null', 'undefined', '.', 'مكرر', 'تحت الطلب', 'مؤقت', 'مجهول'].includes(nationalId) ||
                              nationalId.length < 3;

        if (isPlaceholder || seenIds.has(nationalId)) {
          const prefix = isPlaceholder ? 'TEMP_IMPORT_' : 'DUP_IMPORT_' + nationalId + '_';
          let uniqueId = prefix + Math.random().toString(36).substr(2, 6).toUpperCase();
          while (seenIds.has(uniqueId)) {
            uniqueId = prefix + Math.random().toString(36).substr(2, 6).toUpperCase();
          }
          nationalId = uniqueId;
          emp.nationalId = nationalId;
        }

        if (nationalId) {
          seenIds.add(nationalId);
          dedupedMap.set(nationalId, emp);
        }
      }
      
      const importedRecords: any[] = [];
      for (const [nationalId, emp] of dedupedMap.entries()) {
        const item = {
          nationalId,
          name: String(emp.name || "").trim(),
          category: String(emp.category || "").trim(),
          phone: String(emp.phone || "").trim(),
          dose1: String(emp.dose1 || "").trim(),
          dose2: String(emp.dose2 || "").trim(),
          dose3: String(emp.dose3 || "").trim(),
          notes: String(emp.notes || "").trim()
        };

        await db.execute({
          sql: `INSERT INTO vaccine_employees (nationalId, name, category, phone, dose1, dose2, dose3, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(nationalId) DO UPDATE SET
                  name = excluded.name,
                  category = excluded.category,
                  phone = excluded.phone,
                  dose1 = excluded.dose1,
                  dose2 = excluded.dose2,
                  dose3 = excluded.dose3,
                  notes = excluded.notes`,
          args: [
            item.nationalId,
            item.name,
            item.category,
            item.phone,
            item.dose1,
            item.dose2,
            item.dose3,
            item.notes
          ]
        });
        importedRecords.push(item);
      }

      // Update in-memory cache directly with the new state
      if (mode === "replace") {
        memoryCache.setAllEmployees(importedRecords);
      } else {
        memoryCache.mutateMultipleEmployees(importedRecords);
      }

      res.json({ status: "success", message: `تم استيراد ${importedRecords.length} موظف بنجاح`, count: importedRecords.length });
    }
    else if (action === "getSyncSettings") {
      const cachedSetting = memoryCache.getSetting("sheet_id");
      if (cachedSetting) {
        res.json({ status: "success", source: "cache", sheetId: cachedSetting });
        return;
      }

      const result = await db.execute({
        sql: "SELECT value FROM vaccine_settings WHERE key = 'sheet_id' LIMIT 1",
        args: []
      });
      const dbSheetId = result.rows.length > 0 ? (result.rows[0].value as string) : "";
      const sheetId = dbSheetId || "";
      memoryCache.setSetting("sheet_id", sheetId);
      res.json({ status: "success", source: "database", sheetId });
    }
    else if (action === "saveSyncSettings") {
      const { sheetId } = params;
      const cleanId = extractSheetId(sheetId || "");
      await db.execute({
        sql: "INSERT INTO vaccine_settings (key, value) VALUES ('sheet_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [cleanId]
      });
      memoryCache.setSetting("sheet_id", cleanId);
      res.json({ status: "success", message: "Settings saved successfully" });
    }
    else if (action === "getNeedlesticks") {
      const cached = memoryCache.getNeedlesticks();
      if (cached && !params.forceRefresh) {
        res.json({ status: "success", source: "cache", incidents: cached });
        return;
      }

      const limit = Math.min(Math.max(parseInt(String(params.limit || 2000), 10) || 2000, 1), 5000);
      const offset = Math.max(parseInt(String(params.offset || 0), 10) || 0, 0);

      const result = await db.execute({
        sql: "SELECT id, injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, report_status, notes, pdf_file_id, pdf_file_name, created_at FROM needlestick_incidents ORDER BY incident_date DESC, id DESC LIMIT ? OFFSET ?",
        args: [limit, offset]
      });

      const incidents = result.rows.map(row => mapNeedlestickRow(row as Record<string, any>));

      memoryCache.setNeedlesticks(incidents);
      res.json({ status: "success", source: "database", incidents });
    }
    else if (action === "saveNeedlestick") {
      const injuredName = String(params.injuredName || "").trim().slice(0, 200);
      const nationalId = String(params.nationalId || "").trim().slice(0, 30);
      const rawDate = String(params.incidentDate || "").trim();
      const todayIso = new Date().toISOString().slice(0, 10);
      const incidentDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayIso;
      const toBoolInt = (v: any) => (v === true || v === 1 || v === "1" || v === "true") ? 1 : 0;
      const hasReport = toBoolInt(params.hasReport);
      const hasVirus1 = toBoolInt(params.hasVirus1);
      const hasVirus2 = toBoolInt(params.hasVirus2);
      const hasVirus3 = toBoolInt(params.hasVirus3);
      const notes = String(params.notes || "").trim().slice(0, 500);

      const allComplete = hasReport === 1 && hasVirus1 === 1 && hasVirus2 === 1 && hasVirus3 === 1;
      const requestedStatus = params.reportStatus === "closed" ? "closed" : "open";
      const reportStatus = allComplete ? "closed" : requestedStatus;

      if (!injuredName) {
        res.json({ status: "error", message: "اسم المصاب مطلوب" });
        return;
      }
      if (!nationalId) {
        res.json({ status: "error", message: "الرقم القومي مطلوب" });
        return;
      }
      if (reportStatus === "closed" && !allComplete && !notes) {
        res.json({ status: "error", message: "يرجى كتابة الملاحظات لتوضيح سبب إغلاق المحضر مع عدم استيفاء جميع المرفقات" });
        return;
      }

      const rawId = params.id !== undefined && params.id !== null && params.id !== "" ? Number(params.id) : null;
      const nowIso = new Date().toISOString();

      if (rawId !== null && Number.isInteger(rawId) && rawId > 0) {
        await db.execute({
          sql: `UPDATE needlestick_incidents
                SET injured_name = ?, national_id = ?, incident_date = ?, has_report = ?, has_virus1 = ?, has_virus2 = ?, has_virus3 = ?, report_status = ?, notes = ?
                WHERE id = ?`,
          args: [injuredName, nationalId, incidentDate, hasReport, hasVirus1, hasVirus2, hasVirus3, reportStatus, notes, rawId]
        });

        const existingCached = memoryCache.getNeedlesticks()?.find(i => Number(i.id) === rawId);
        const existingPdfFileId = params.pdfFileId !== undefined ? String(params.pdfFileId || "") : String(existingCached?.pdfFileId || "");
        const existingPdfFileName = params.pdfFileName !== undefined ? String(params.pdfFileName || "") : String(existingCached?.pdfFileName || "");

        const updatedRecord = {
          id: rawId,
          injuredName,
          nationalId,
          incidentDate,
          hasReport: hasReport === 1,
          hasVirus1: hasVirus1 === 1,
          hasVirus2: hasVirus2 === 1,
          hasVirus3: hasVirus3 === 1,
          reportStatus,
          notes,
          pdfFileId: existingPdfFileId,
          pdfFileName: existingPdfFileName,
          createdAt: String(params.createdAt || existingCached?.createdAt || nowIso)
        };
        memoryCache.mutateNeedlestick(updatedRecord);
        res.json({ status: "success", message: "تم تحديث حالة الوخز بنجاح", incident: updatedRecord });
      } else {
        const insertRes = await db.execute({
          sql: `INSERT INTO needlestick_incidents (injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, report_status, notes, pdf_file_id, pdf_file_name, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?)`,
          args: [injuredName, nationalId, incidentDate, hasReport, hasVirus1, hasVirus2, hasVirus3, reportStatus, notes, nowIso]
        });

        const insertedId = Number(insertRes.lastInsertRowid || 0);
        const createdRecord = {
          id: insertedId,
          injuredName,
          nationalId,
          incidentDate,
          hasReport: hasReport === 1,
          hasVirus1: hasVirus1 === 1,
          hasVirus2: hasVirus2 === 1,
          hasVirus3: hasVirus3 === 1,
          reportStatus,
          notes,
          pdfFileId: "",
          pdfFileName: "",
          createdAt: nowIso
        };
        memoryCache.mutateNeedlestick(createdRecord);
        res.json({ status: "success", message: "تم تسجيل حالة الوخز بنجاح", incident: createdRecord });
      }
    }
    else if (action === "deleteNeedlestick") {
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.json({ status: "error", message: "معرف الحالة غير صالح" });
        return;
      }

      await db.execute({
        sql: "DELETE FROM needlestick_pdfs WHERE incident_id = ?",
        args: [id]
      });
      await db.execute({
        sql: "DELETE FROM needlestick_incidents WHERE id = ?",
        args: [id]
      });
      memoryCache.removeNeedlestickPdf(id);
      memoryCache.removeNeedlestick(id);
      res.json({ status: "success", message: "تم حذف حالة الوخز بنجاح" });
    }
    else if (action === "getExposedCategories") {
      const cachedSetting = memoryCache.getSetting("needlestick_exposed_categories");
      if (cachedSetting !== null && !params.forceRefresh) {
        let parsed: string[] = [];
        try {
          const arr = JSON.parse(cachedSetting);
          if (Array.isArray(arr)) parsed = arr.map(String);
        } catch {}
        res.json({ status: "success", source: "cache", categories: parsed, configured: cachedSetting !== "__UNSET__" });
        return;
      }

      const result = await db.execute({
        sql: "SELECT value FROM vaccine_settings WHERE key = 'needlestick_exposed_categories' LIMIT 1",
        args: []
      });

      if (result.rows.length > 0 && typeof result.rows[0].value === "string") {
        const raw = result.rows[0].value;
        memoryCache.setSetting("needlestick_exposed_categories", raw);
        let parsed: string[] = [];
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) parsed = arr.map(String);
        } catch {}
        res.json({ status: "success", source: "database", categories: parsed, configured: true });
      } else {
        memoryCache.setSetting("needlestick_exposed_categories", "__UNSET__");
        res.json({ status: "success", source: "database", categories: [], configured: false });
      }
    }
    else if (action === "saveExposedCategories") {
      const rawCategories = typeof params.categories === "string" ? JSON.parse(params.categories) : params.categories;
      if (!Array.isArray(rawCategories)) {
        res.json({ status: "error", message: "قائمة الفئات غير صالحة" });
        return;
      }

      const cleaned = Array.from(
        new Set(
          rawCategories
            .map((c: any) => String(c || "").trim().slice(0, 120))
            .filter(Boolean)
        )
      ).slice(0, 200);

      const serialized = JSON.stringify(cleaned);
      await db.execute({
        sql: "INSERT INTO vaccine_settings (key, value) VALUES ('needlestick_exposed_categories', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        args: [serialized]
      });
      memoryCache.setSetting("needlestick_exposed_categories", serialized);
      res.json({ status: "success", message: "تم حفظ الفئات المعرضة للوخز بنجاح", categories: cleaned });
    }
    else {
      res.json({ status: "error", message: "Unknown action" });
    }
  } catch (err: any) {
    console.error(err);
    res.json({ status: "error", message: err.message });
  }
});

// Start Server conditionally
if (process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  async function startServer() {
    const PORT = 3000;
    // Vite middleware for development
    if (process.env.NODE_ENV !== "production") {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }

  startServer();
}

export default app;
