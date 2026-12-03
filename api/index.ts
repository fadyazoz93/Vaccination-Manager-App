import "dotenv/config";
import express from "express";
import path from "path";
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
      const sheetId = process.env.VITE_SHEET_ID || dbSheetId || "";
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
        sql: "SELECT id, injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, notes, created_at FROM needlestick_incidents ORDER BY incident_date DESC, id DESC LIMIT ? OFFSET ?",
        args: [limit, offset]
      });

      const incidents = result.rows.map(row => ({
        id: Number(row.id),
        injuredName: row.injured_name ? String(row.injured_name) : "",
        nationalId: row.national_id ? String(row.national_id) : "",
        incidentDate: row.incident_date ? String(row.incident_date) : "",
        hasReport: Number(row.has_report) === 1,
        hasVirus1: Number(row.has_virus1) === 1,
        hasVirus2: Number(row.has_virus2) === 1,
        hasVirus3: Number(row.has_virus3) === 1,
        notes: row.notes ? String(row.notes) : "",
        createdAt: row.created_at ? String(row.created_at) : ""
      }));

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

      if (!injuredName) {
        res.json({ status: "error", message: "اسم المصاب مطلوب" });
        return;
      }
      if (!nationalId) {
        res.json({ status: "error", message: "الرقم القومي مطلوب" });
        return;
      }

      const rawId = params.id !== undefined && params.id !== null && params.id !== "" ? Number(params.id) : null;
      const nowIso = new Date().toISOString();

      if (rawId !== null && Number.isInteger(rawId) && rawId > 0) {
        await db.execute({
          sql: `UPDATE needlestick_incidents
                SET injured_name = ?, national_id = ?, incident_date = ?, has_report = ?, has_virus1 = ?, has_virus2 = ?, has_virus3 = ?, notes = ?
                WHERE id = ?`,
          args: [injuredName, nationalId, incidentDate, hasReport, hasVirus1, hasVirus2, hasVirus3, notes, rawId]
        });

        const updatedRecord = {
          id: rawId,
          injuredName,
          nationalId,
          incidentDate,
          hasReport: hasReport === 1,
          hasVirus1: hasVirus1 === 1,
          hasVirus2: hasVirus2 === 1,
          hasVirus3: hasVirus3 === 1,
          notes,
          createdAt: String(params.createdAt || nowIso)
        };
        memoryCache.mutateNeedlestick(updatedRecord);
        res.json({ status: "success", message: "تم تحديث حالة الوخز بنجاح", incident: updatedRecord });
      } else {
        const insertRes = await db.execute({
          sql: `INSERT INTO needlestick_incidents (injured_name, national_id, incident_date, has_report, has_virus1, has_virus2, has_virus3, notes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [injuredName, nationalId, incidentDate, hasReport, hasVirus1, hasVirus2, hasVirus3, notes, nowIso]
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
          notes,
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
        sql: "DELETE FROM needlestick_incidents WHERE id = ?",
        args: [id]
      });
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
