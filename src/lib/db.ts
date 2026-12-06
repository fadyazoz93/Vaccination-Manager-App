import { createClient } from "@libsql/client";

const isVercel = process.env.VERCEL === "1" || !!process.env.VERCEL;
const defaultDbPath = isVercel ? "file:/tmp/local.db" : "file:local.db";
const url = process.env.TURSO_DATABASE_URL || defaultDbPath;
const authToken = process.env.TURSO_AUTH_TOKEN;

export const db = createClient({
  url,
  authToken: authToken || undefined,
});

export async function createTables() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS vaccine_employees (
      nationalId TEXT PRIMARY KEY,
      name TEXT,
      category TEXT,
      phone TEXT,
      dose1 TEXT,
      dose2 TEXT,
      dose3 TEXT,
      notes TEXT
    );
  `);

  // Mandatory Indexing for vaccine_employees
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_emp_category ON vaccine_employees(category);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_emp_name ON vaccine_employees(name);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_emp_dose1 ON vaccine_employees(dose1);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_emp_dose2 ON vaccine_employees(dose2);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_emp_dose3 ON vaccine_employees(dose3);`);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS vaccine_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS needlestick_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      injured_name TEXT NOT NULL,
      national_id TEXT NOT NULL,
      incident_date TEXT NOT NULL,
      has_report INTEGER NOT NULL DEFAULT 0,
      has_virus1 INTEGER NOT NULL DEFAULT 0,
      has_virus2 INTEGER NOT NULL DEFAULT 0,
      has_virus3 INTEGER NOT NULL DEFAULT 0,
      report_status TEXT NOT NULL DEFAULT 'open',
      notes TEXT DEFAULT '',
      pdf_file_id TEXT NOT NULL DEFAULT '',
      pdf_file_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  // Safe migrations for existing databases
  try {
    await db.execute(`ALTER TABLE needlestick_incidents ADD COLUMN report_status TEXT NOT NULL DEFAULT 'open';`);
  } catch {
    // Column already exists
  }
  try {
    await db.execute(`ALTER TABLE needlestick_incidents ADD COLUMN pdf_file_id TEXT NOT NULL DEFAULT '';`);
  } catch {
    // Column already exists
  }
  try {
    await db.execute(`ALTER TABLE needlestick_incidents ADD COLUMN pdf_file_name TEXT NOT NULL DEFAULT '';`);
  } catch {
    // Column already exists
  }

  // Mandatory Indexing for needlestick_incidents
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_ns_date ON needlestick_incidents(incident_date);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_ns_national_id ON needlestick_incidents(national_id);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_ns_name ON needlestick_incidents(injured_name);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_ns_status ON needlestick_incidents(report_status);`);

  // Dedicated table for needlestick PDF files (isolated from main table reads to save Turso row reads & bandwidth)
  await db.execute(`
    CREATE TABLE IF NOT EXISTS needlestick_pdfs (
      incident_id INTEGER PRIMARY KEY,
      file_name TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      pdf_data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_ns_pdf_updated ON needlestick_pdfs(updated_at);`);
}

export async function createInfectionTable() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS inf_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      incident_type TEXT NOT NULL,
      report_date TEXT NOT NULL,
      staff_name TEXT NOT NULL
    );
  `);

  // Mandatory Indexing for inf_incidents
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_inf_date ON inf_incidents(report_date);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_inf_type ON inf_incidents(incident_type);`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_inf_staff ON inf_incidents(staff_name);`);

  console.log("تم التأكد من تصميم جدول وفهارس مكافحة العدوى بنجاح!");
}

export async function addIncident(type: string, date: string, staff: string) {
  await db.execute({
    sql: "INSERT INTO inf_incidents (incident_type, report_date, staff_name) VALUES (?, ?, ?)",
    args: [type, date, staff],
  });
}
