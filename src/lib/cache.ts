/**
 * In-Memory Cache-Aside Pattern Implementation
 * Designed to prevent row reads exhaustion on Turso cloud database.
 * 
 * Rules enforced:
 * 1. Checks memory cache first (returns data with 0 cloud database reads).
 * 2. Cache miss triggers cloud query, populates cache with TTL.
 * 3. Mutations (Insert/Update/Delete) mutate local memory cache directly (Optimistic/Write-Through).
 * 4. Eliminates subsequent SELECT queries after writes.
 */

export interface CachedItem<T> {
  data: T;
  expiresAt: number;
}

// Default TTL: 10 minutes (600,000 ms)
const DEFAULT_TTL_MS = 10 * 60 * 1000;

class MemoryCacheManager {
  private allEmployeesCache: CachedItem<any[]> | null = null;
  private employeeMap = new Map<string, CachedItem<any>>();
  private settingsMap = new Map<string, CachedItem<string>>();
  private needlesticksCache: CachedItem<any[]> | null = null;

  // --- All Employees Cache ---
  getAllEmployees(): any[] | null {
    if (this.allEmployeesCache && Date.now() < this.allEmployeesCache.expiresAt) {
      return this.allEmployeesCache.data;
    }
    return null;
  }

  setAllEmployees(employees: any[], ttlMs: number = DEFAULT_TTL_MS): void {
    const expiresAt = Date.now() + ttlMs;
    this.allEmployeesCache = {
      data: employees,
      expiresAt,
    };

    // Also populate individual map for O(1) indexed lookup
    for (const emp of employees) {
      if (emp && emp.nationalId) {
        this.employeeMap.set(String(emp.nationalId), {
          data: emp,
          expiresAt,
        });
      }
    }
  }

  // --- Single Employee Cache ---
  getEmployee(nationalId: string): any | null {
    const item = this.employeeMap.get(String(nationalId));
    if (item && Date.now() < item.expiresAt) {
      return item.data;
    }
    return null;
  }

  mutateEmployee(emp: any, oldNationalId?: string, ttlMs: number = DEFAULT_TTL_MS): void {
    const expiresAt = Date.now() + ttlMs;
    const newId = String(emp.nationalId);
    const oldId = oldNationalId ? String(oldNationalId) : newId;

    if (oldId !== newId) {
      this.employeeMap.delete(oldId);
    }
    this.employeeMap.set(newId, { data: emp, expiresAt });

    // Mutate existing allEmployees array without refetching from cloud DB
    if (this.allEmployeesCache) {
      const list = this.allEmployeesCache.data;
      const existingIdx = list.findIndex(e => String(e.nationalId) === oldId);
      if (existingIdx >= 0) {
        list[existingIdx] = { ...list[existingIdx], ...emp };
      } else {
        list.push(emp);
      }
      this.allEmployeesCache.expiresAt = Math.max(this.allEmployeesCache.expiresAt, Date.now() + ttlMs);
    }
  }

  mutateMultipleEmployees(emps: any[], ttlMs: number = DEFAULT_TTL_MS): void {
    for (const emp of emps) {
      this.mutateEmployee(emp, undefined, ttlMs);
    }
  }

  removeEmployee(nationalId: string): void {
    const id = String(nationalId);
    this.employeeMap.delete(id);

    if (this.allEmployeesCache) {
      this.allEmployeesCache.data = this.allEmployeesCache.data.filter(
        e => String(e.nationalId) !== id
      );
    }
  }

  removeMultipleEmployees(nationalIds: string[]): void {
    const idSet = new Set(nationalIds.map(String));
    for (const id of idSet) {
      this.employeeMap.delete(id);
    }
    if (this.allEmployeesCache) {
      this.allEmployeesCache.data = this.allEmployeesCache.data.filter(
        e => !idSet.has(String(e.nationalId))
      );
    }
  }

  // --- Needlestick Incidents Cache ---
  getNeedlesticks(): any[] | null {
    if (this.needlesticksCache && Date.now() < this.needlesticksCache.expiresAt) {
      return this.needlesticksCache.data;
    }
    return null;
  }

  setNeedlesticks(items: any[], ttlMs: number = DEFAULT_TTL_MS): void {
    this.needlesticksCache = {
      data: items,
      expiresAt: Date.now() + ttlMs,
    };
  }

  mutateNeedlestick(item: any, ttlMs: number = DEFAULT_TTL_MS): void {
    if (!this.needlesticksCache) return;
    const list = this.needlesticksCache.data;
    const idx = list.findIndex(i => Number(i.id) === Number(item.id));
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...item };
    } else {
      list.unshift(item);
    }
    list.sort((a, b) => String(b.incidentDate || "").localeCompare(String(a.incidentDate || "")) || Number(b.id) - Number(a.id));
    this.needlesticksCache.expiresAt = Math.max(this.needlesticksCache.expiresAt, Date.now() + ttlMs);
  }

  removeNeedlestick(id: number): void {
    if (!this.needlesticksCache) return;
    this.needlesticksCache.data = this.needlesticksCache.data.filter(
      i => Number(i.id) !== Number(id)
    );
  }

  // --- Needlestick PDF Bounded Cache (max 15 PDFs in RAM) ---
  private needlestickPdfMap = new Map<number, CachedItem<{ fileName: string; pdfBase64: string }>>();

  getNeedlestickPdf(incidentId: number): { fileName: string; pdfBase64: string } | null {
    const key = Number(incidentId);
    const item = this.needlestickPdfMap.get(key);
    if (item && Date.now() < item.expiresAt) {
      return item.data;
    }
    if (item) this.needlestickPdfMap.delete(key);
    return null;
  }

  setNeedlestickPdf(incidentId: number, fileName: string, pdfBase64: string, ttlMs: number = DEFAULT_TTL_MS): void {
    const key = Number(incidentId);
    if (this.needlestickPdfMap.size >= 15 && !this.needlestickPdfMap.has(key)) {
      const oldestKey = this.needlestickPdfMap.keys().next().value;
      if (oldestKey !== undefined) this.needlestickPdfMap.delete(oldestKey);
    }
    this.needlestickPdfMap.set(key, {
      data: { fileName, pdfBase64 },
      expiresAt: Date.now() + ttlMs,
    });
  }

  removeNeedlestickPdf(incidentId: number): void {
    this.needlestickPdfMap.delete(Number(incidentId));
  }

  // --- Settings Cache ---
  getSetting(key: string): string | null {
    const item = this.settingsMap.get(key);
    if (item && Date.now() < item.expiresAt) {
      return item.data;
    }
    return null;
  }

  setSetting(key: string, value: string, ttlMs: number = DEFAULT_TTL_MS * 2): void {
    this.settingsMap.set(key, {
      data: value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  // --- Invalidation ---
  invalidateAll(): void {
    this.allEmployeesCache = null;
    this.employeeMap.clear();
  }
}

export const memoryCache = new MemoryCacheManager();
