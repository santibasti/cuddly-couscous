// Supabase connection ("cloud mode"). Switched on by VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY; without them the app stays in demo mode (localStorage).
// The app keeps working on an in-memory copy of the database (so every screen and every business rule is unchanged). This module
//   1. loads that copy from Supabase after sign-in (`fetchAll`),
//   2. writes each changed row back (`pushChanges`) — the database's own triggers and row-level security then re-check every rule,
//   3. hands out document numbers from the server so two people never get the same one (`reserveNumbers`).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AuditLog, DB, Settings, TableName, UserAccount } from './types';
import { permsFor } from './rbac';

const URL = import.meta.env?.VITE_SUPABASE_URL as string | undefined;
const KEY = import.meta.env?.VITE_SUPABASE_ANON_KEY as string | undefined;
export const CLOUD = !!(URL && KEY);

let _client: SupabaseClient | null = null;
export const supabase = (): SupabaseClient => (_client ??= createClient(URL!, KEY!, { auth: { persistSession: true, autoRefreshToken: true } }));

/** A direct call to an Edge Function as the signed-in user (for replies that are not JSON, such as audio). */
export async function fnFetch(name: string, init: { body?: BodyInit; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
  const { data } = await supabase().auth.getSession(); const token = data.session?.access_token;
  if (!token) throw new Error('Please sign in again.');
  return fetch(`${URL}/functions/v1/${name}`, { method: 'POST', body: init.body, headers: { apikey: KEY!, Authorization: `Bearer ${token}`, ...(init.headers ?? {}) }, signal: init.signal });
}

/** Tables copied between the app and Supabase, parents first (foreign keys). `users`, `notifications` and `audit` are handled separately. */
export const SYNC_TABLES = ['branches', 'clients', 'sites', 'communications', 'complaints', 'services', 'inquiries', 'quotations', 'employees', 'jobs', 'attendance', 'corrections', 'holidays', 'reviews', 'adjustments', 'periods', 'runs', 'locations', 'items', 'stock', 'requests', 'assets', 'checkouts', 'tickets', 'invoices', 'payments', 'expenses', 'petty', 'workflows', 'variations', 'incidents', 'discount_requests', 'client_feedback', 'back_jobs', 'payment_confirmations', 'ocular_visits', 'quote_images', 'followups', 'followup_rules', 'job_orders', 'service_reports', 'maint_profiles', 'maint_plans', 'maint_templates', 'maint_records'] as const satisfies readonly TableName[];
export type SyncTable = (typeof SYNC_TABLES)[number];
const RENAME: Partial<Record<SyncTable, Record<string, string>>> = { periods: { start: 'period_start', end: 'period_end' } };
const invert = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([a, b]) => [b, a]));

/* ---------- value conversion (PostgREST JSON <-> the app's own shapes) ---------- */
const TZ = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d(:?\d\d)?)$/;
const TIME = /^\d\d:\d\d:\d\d(\.\d+)?$/;
const LOCAL = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/;
/** timestamptz → ISO string with Z (same as the app writes); timestamp → 'YYYY-MM-DDTHH:mm' (local Manila time); time → 'HH:mm'; null → absent. Nested JSON is left alone. */
export function fromDb(row: Record<string, unknown>, rename: Record<string, string> = {}): Record<string, unknown> {
  const back = invert(rename); const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    let x = v;
    if (typeof v === 'string') {
      if (TZ.test(v)) x = new Date(v.replace(' ', 'T')).toISOString();
      else if (LOCAL.test(v)) x = v.replace(' ', 'T').slice(0, 16);
      else if (TIME.test(v)) x = v.slice(0, 5);                      // time columns come back as HH:mm:ss; the app uses HH:mm
    }
    out[back[k] ?? k] = x;
  }
  return out;
}
const SKIP_PUSH = new Set(['id', 'created_at', 'created_by']);
/** App row → database row. Fields cleared in the app (present before, gone now) are sent as null. */
export function toDb(row: Record<string, unknown>, before?: Record<string, unknown>, rename: Record<string, string> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // an empty date-time box saves as '' in the app, but a timestamp column takes a value or nothing: '' made the database reject the save ("invalid input syntax for type timestamp with time zone")
  for (const [k, v] of Object.entries(row)) if (v !== undefined) out[rename[k] ?? k] = v === '' && /_at$/.test(k) ? null : v;
  if (before) for (const k of Object.keys(before)) if (!(k in row) || row[k] === undefined) out[rename[k] ?? k] = null;
  return out;
}

/* ---------- reading ---------- */
const NEWER_TABLES = new Set(['maint_profiles', 'maint_plans', 'maint_templates', 'maint_records', 'job_orders', 'service_reports']);
/** The database answers through a small pool of connections. Loading ~45 tables at once, for everyone signing in together, used it up ("Timed out acquiring connection from connection pool"):
 *  load a few at a time, and when the pool is full wait a moment and ask again. */
const BUSY = /timed? ?out acquiring|connection pool|PGRST00[23]|could not query the database for the schema cache|gateway|too many connections|HTTP 50[234]|statement timeout|canceling statement/i;
/** A database that is only slow or busy for a moment. A statement timeout (Postgres code 57014) belongs here: it is NOT a refusal of the person's account, so it is retried and never signs anyone out. */
export const isBusy = (e: { message?: string; code?: string } | null | undefined) => !!e && (e.code === 'PGRST002' || e.code === 'PGRST003' || e.code === '53300' || e.code === '57014' || BUSY.test(e.message ?? ''));
/** A table the database does not have yet. Not the same as the API being briefly unable to read its schema (PGRST002), which must be retried, never read as "empty". */
export const isMissingTable = (e: { message?: string; code?: string } | null | undefined) => !!e && !isBusy(e) && (e.code === 'PGRST205' || e.code === '42P01' || /could not find the table|does not exist/i.test(e.message ?? ''));
async function patient<T extends { error: { message?: string; code?: string } | null }>(run: () => PromiseLike<T>): Promise<T> {
  let r = await run();
  for (let i = 0; i < 5 && isBusy(r.error); i++) { await new Promise((ok) => setTimeout(ok, 800 * 2 ** i + Math.random() * 500)); r = await run(); }
  return r;
}
const LOAD_AT_ONCE = 5;
/** Rows per request. quote_images keeps each picture INSIDE its row (up to about 2 MB), so 1000 rows in one request overran the database's statement time limit: that table is read in small pages. */
const PAGE_ROWS: Record<string, number> = { quote_images: 10 };
export const pageOf = (table: string): number => PAGE_ROWS[table] ?? 1000;
async function inBatches<T, R>(items: readonly T[], fn: (x: T) => Promise<R>, n = LOAD_AT_ONCE): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}
async function readAll(table: string, order = 'id'): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []; const page = pageOf(table);
  for (let from = 0; ; from += page) {
    const { data, error } = await patient(() => supabase().from(table).select('*').order(order).range(from, from + page - 1));
    // a table from a newer migration that has not been applied yet reads as empty (the app still works; apply the migration to use it)
    if (error && NEWER_TABLES.has(table) && isMissingTable(error)) return [];
    if (error) throw new CloudError(`Could not load ${table}: ${error.message}`, error.code);
    rows.push(...(data ?? []));
    if (!data || data.length < page) break;
  }
  return rows;
}
export class CloudError extends Error { constructor(m: string, public code?: string) { super(m); } }

export const emptyDB = (): DB => ({
  users: [], branches: [], clients: [], sites: [], communications: [], complaints: [], services: [], inquiries: [], quotations: [], jobs: [], employees: [], attendance: [], corrections: [],
  holidays: [], reviews: [], adjustments: [], periods: [], runs: [], locations: [], items: [], stock: [], requests: [], assets: [], checkouts: [], tickets: [], invoices: [], payments: [],
  expenses: [], petty: [], notifications: [], workflows: [], variations: [], incidents: [], discount_requests: [], client_feedback: [], back_jobs: [], payment_confirmations: [], ocular_visits: [],
  quote_images: [], followups: [], followup_rules: [], job_orders: [], service_reports: [], maint_profiles: [], maint_plans: [], maint_templates: [], maint_records: [], audit: [], settings: { counters: {} } as unknown as Settings, version: 1,
});

export const toUser = (p: Record<string, unknown>): UserAccount => {
  const r = fromDb(p);
  return { ...(r as object), pass_hash: '', created_at: (r.created_at as string) ?? new Date().toISOString(), updated_at: (r.created_at as string) ?? new Date().toISOString(), created_by: 'system', active: r.active !== false } as unknown as UserAccount;
};
export const toAudit = (a: Record<string, unknown>): AuditLog => {
  const r = fromDb(a); const { table_name, ...rest } = r;
  return { ...rest, table: table_name } as unknown as AuditLog;
};

/** Everything the signed-in person is allowed to see (row-level security hides the rest). */
export async function fetchTables(tables: readonly SyncTable[]): Promise<Partial<Record<SyncTable, Record<string, unknown>[]>>> {
  const out: Partial<Record<SyncTable, Record<string, unknown>[]>> = {};
  await Promise.all(tables.map(async (t) => { out[t] = (await readAll(t)).map((r) => fromDb(r, RENAME[t])); }));
  return out;
}
/** A login that can read only its own employee row still needs the names (and photos) of the people on its jobs: add them as name-only entries. */
async function addRoster(emps: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  if (emps.length > 1) return emps;                                    // a login that can see the staff list already has everyone
  try {
    const { data, error } = await supabase().rpc('team_roster');
    if (error || !Array.isArray(data)) return emps;
    const have = new Set(emps.map((e) => e.id)); const now = new Date().toISOString();
    const more = (data as Record<string, unknown>[]).filter((r) => !have.has(r.id)).map((r) => ({
      id: r.id, created_at: now, updated_at: now, created_by: 'system', code: '', full_name: r.full_name, position: r.position ?? '', tier: r.tier ?? 'Technician', department: r.department ?? 'Field Operations', branch_id: r.branch_id ?? '',
      pay_basis: 'daily', daily_rate: 0, monthly_salary: 0, payroll_type: 'daily', hire_date: '', bank_name: '', bank_account: '', payout_method: 'Cash', mobile: '', emergency_name: '', emergency_mobile: '', sss: '', philhealth: '', pagibig: '', tin: '',
      status: r.status ?? 'active', documents: [], trainings: [], shift_start: '08:00', shift_end: '17:00', rest_day: 0, ...(r.avatar ? { avatar: r.avatar } : {}), ...(r.rating != null ? { rating: Number(r.rating) } : {}),
    }));
    return [...emps, ...more];
  } catch { return emps; }                                               // function not in the database yet: names stay as they were
}
/** Settings saved on the server may lack newer options (or, after a bad save, whole sections): fill what is missing from the built-in defaults so no screen reads a setting that is not there. */
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export async function completeSettings(server: Settings): Promise<Settings> {
  const need = ['company', 'multipliers', 'access', 'reminder_days', 'statutory', 'channels'];
  const s = server as unknown as Record<string, unknown>;
  if (need.every((k) => s[k] !== undefined) && typeof s.std_hours_per_day === 'number') return server;
  const { seedDB } = await import('./seed');
  const def = seedDB().settings as unknown as Record<string, unknown>; const out: Record<string, unknown> = { ...s };
  for (const [k, v] of Object.entries(def)) {
    if (out[k] === undefined || out[k] === null) out[k] = v;
    else if (isObj(v) && isObj(out[k])) out[k] = { ...v, ...(out[k] as Record<string, unknown>) };
  }
  return out as unknown as Settings;
}
/* What the last full load saw, so the periodic refresh can ask only for rows changed since (a full reload every 90 seconds on every open screen used most of the free egress). */
let marks: Partial<Record<SyncTable, string>> = {}; let auditAt = ''; let settingsAt = ''; let fullAt = 0;
let profilesAt = ''; let slowAt = 0;   // the people list, the company settings and the activity log are small and rarely change: they are asked for only when the change check says so, or every few minutes
const FULL_EVERY = 60 * 60000;   // a full reload this often also picks up removed / hidden rows (it used to be every 15 minutes, and it re-read every quotation picture each time: too much for a small database)
const maxOf = (rows: Record<string, unknown>[], col: string, from = '') => rows.reduce((m, r) => { const v = r[col] as string | undefined; return v && v > m ? v : m; }, from);
/** Only people with the audit permission can read the activity log; for everyone else the database would scan the whole table to return nothing (and time out), so it is not asked for. */
let auditAllowed = false;
async function loadAudit(since?: string): Promise<{ rows: Record<string, unknown>[]; failed: boolean }> {
  if (!auditAllowed) return { rows: [], failed: false };
  // the list needs only the light columns; the old / new values (which can carry whole records) are fetched when one entry is opened
  let q = supabase().from('audit_logs').select('id, at, user_id, user_name, action, table_name, record_id, summary, reason').order('at', { ascending: false }).limit(since ? 200 : 300);
  if (since) q = q.gt('at', since);
  const { data, error } = await q;
  return error ? { rows: [], failed: true } : { rows: (data ?? []) as Record<string, unknown>[], failed: false };   // the log is not needed to work: never block sign-in on it
}
/** The old / new values of one activity-log entry. */
export async function fetchAuditDetail(id: string): Promise<{ before?: unknown; after?: unknown }> {
  const { data, error } = await supabase().from('audit_logs').select('before, after').eq('id', id).maybeSingle();
  if (error) throw new CloudError(error.message, error.code);
  return { before: data?.before ?? undefined, after: data?.after ?? undefined };
}
/** What the app has already loaded, so the next check (or the next time the app is opened from its saved copy) asks only for what changed since, instead of reloading everything. It travels with the saved copy of the data and is put back with it. */
export interface SyncState { marks: Partial<Record<SyncTable, string>>; auditAt: string; settingsAt: string; profilesAt: string; fullAt: number }
export const getSyncState = (): SyncState => ({ marks: { ...marks }, auditAt, settingsAt, profilesAt, fullAt });
/** Puts a saved state back (nothing given = forget everything, so the next load is a complete one). `slowAt` is always cleared so the people list, settings and activity log are read once. */
export function setSyncState(st?: Partial<SyncState> | null) {
  marks = { ...(st?.marks ?? {}) }; auditAt = st?.auditAt ?? ''; settingsAt = st?.settingsAt ?? ''; profilesAt = st?.profilesAt ?? ''; fullAt = typeof st?.fullAt === 'number' ? st.fullAt : 0; slowAt = 0;
}
/** Tables whose rows carry whole pictures inside them (quote_images). The periodic full reload leaves them alone; they are still read in full on sign-in and on an explicit refresh, and whenever one of them changes (the change check). */
const HEAVY_TABLES: readonly string[] = ['quote_images'];
export async function fetchAll(reuse?: DB): Promise<DB> {
  const load = reuse ? SYNC_TABLES.filter((t) => !HEAVY_TABLES.includes(t)) : SYNC_TABLES;
  const [raw, profiles, settings] = await Promise.all([
    inBatches(load, async (t) => [t, await readAll(t)] as const),
    readAll('profiles'),
    supabase().from('settings').select('data, updated_at').eq('id', 'main').maybeSingle(),
  ]);
  const db = emptyDB() as unknown as Record<string, unknown>;
  const nm: typeof marks = {};
  for (const [t, rows] of raw) { db[t] = rows.map((r) => fromDb(r, RENAME[t])); nm[t] = maxOf(rows, 'updated_at'); }
  if (reuse) for (const t of HEAVY_TABLES) { db[t] = (reuse as unknown as Record<string, unknown>)[t]; nm[t as SyncTable] = marks[t as SyncTable]; }   // kept as they are
  db.employees = await addRoster(db.employees as Record<string, unknown>[]);
  marks = nm; fullAt = Date.now(); slowAt = Date.now(); profilesAt = maxOf(profiles, 'updated_at');
  if (settings.error) throw new CloudError(`Could not load the company settings: ${settings.error.message}`, settings.error.code);   // never open the app half-loaded (a slow server must not leave it without settings)
  db.users = profiles.map(toUser);
  settingsAt = (settings.data?.updated_at as string | undefined) ?? '';
  if (settings.data?.data) db.settings = await completeSettings(settings.data.data as Settings);
  // may this person read the activity log?
  const uid = await currentUserId().catch(() => null);
  const role = (profiles.find((p) => p.id === uid)?.role as string | undefined) ?? null;
  auditAllowed = !!role && permsFor(role as never, (db.settings as Settings).access).has('admin.audit');
  const au = await loadAudit();
  db.audit = au.rows.map(toAudit);
  auditAt = maxOf(au.rows, 'at');
  return db as unknown as DB;
}
/** True only when the table is certainly not newer than what we already hold; any doubt (odd format, missing value) means "fetch it". */
export function isUnchanged(remote: string | null | undefined, local: string | undefined): boolean {
  if (remote === undefined) return false;                 // the database did not report this table
  if (remote === null) return true;                       // empty table: nothing to fetch
  if (!local) return false;
  const r = Date.parse(remote), l = Date.parse(local);
  return remote <= local && !Number.isNaN(r) && !Number.isNaN(l) && r <= l;
}
let marksRpc = true;   // turns off for this visit when the database does not have sync_marks yet (migration 0095)
async function tableMarks(): Promise<Record<string, string | null> | null> {
  if (!marksRpc) return null;
  try {
    const { data, error } = await supabase().rpc('sync_marks', { p_tables: [...SYNC_TABLES, 'profiles', 'settings'] });
    if (error) { if (error.code === 'PGRST202' || error.code === '42883' || isMissingTable(error)) marksRpc = false; return null; }
    return data && typeof data === 'object' ? (data as Record<string, string | null>) : null;
  } catch { return null; }
}
/** Do the people list, the company settings and the activity log need to be read on this background check? Only when the change check says they moved, or every few minutes (the activity log has no change mark). Without a change check (older database) every time, as before. */
export const SLOW_EVERY = 3 * 60000;
export function smallStuffDue(remote: Record<string, string | null> | null, o: { profilesAt: string; settingsAt: string; slowAt: number; now?: number }): boolean {
  const now = o.now ?? Date.now();
  if (!remote || !o.slowAt || now - o.slowAt > SLOW_EVERY) return true;
  return !isUnchanged(remote.profiles, o.profilesAt) || !isUnchanged(remote.settings, o.settingsAt);
}
/** Only what changed since the last load, merged into `cur`; a full load when there is no baseline yet or it is a while old. */
let fullBlockedUntil = 0;   // after a failed periodic full reload: keep syncing only what changed, and try the full reload again later
/** Is a full reload due? First load and an explicit refresh always are; the periodic one is skipped for a few minutes after it failed. */
export const needsFullReload = (full: boolean, loadedAt: number, blockedUntil: number, now = Date.now()) => full || !loadedAt || (now - loadedAt > FULL_EVERY && now >= blockedUntil);
/** The tables where a missing row matters most right now. */
const COUNT_CHECKED = ['jobs', 'workflows', 'variations', 'quotations', 'attendance', 'job_orders', 'invoices'] as const;
/** The cheap "did I miss anything?" check: asks the database only HOW MANY rows each important table has and compares with what this screen holds. (The change check looks at the newest change time, so a row that was saved late with an older time would never be noticed; counting catches it.) Returns the tables that have more rows on the server than here. Nothing is changed. */
export async function tablesBehind(cur: DB): Promise<string[]> {
  const res = await Promise.all(COUNT_CHECKED.map(async (t) => {
    try {
      const { count, error } = await supabase().from(t).select('id', { count: 'exact', head: true });
      const have = ((cur as unknown as Record<string, unknown[] | undefined>)[t] ?? []).length;
      return !error && typeof count === 'number' && count > have ? t : null;
    } catch { return null; }
  }));
  return res.filter((t): t is (typeof COUNT_CHECKED)[number] => t !== null);
}
export async function fetchLatest(cur: DB, full = false, keepHeavy = false): Promise<DB> {
  if (needsFullReload(full, fullAt, fullBlockedUntil)) {
    // A slow database used to make this full reload fail, and because it was retried on EVERY check, nothing was ever synced again (another person's change never arrived) until the app was reopened.
    try { return await fetchAll((full && !keepHeavy) || !fullAt ? undefined : cur); }
    catch (e) { if (full || !fullAt) throw e; fullBlockedUntil = Date.now() + 5 * 60000; console.warn('The periodic full reload failed; syncing only the changes for now', e); }
  }
  const db = { ...cur } as unknown as Record<string, unknown>;
  const remote = await tableMarks();   // one request that says which tables moved (null = ask every table, as before)
  const todo = remote ? SYNC_TABLES.filter((t) => !isUnchanged(remote[t], marks[t])) : SYNC_TABLES;
  const changes = await inBatches(todo, async (t) => {
    const rows: Record<string, unknown>[] = [];
    const page = pageOf(t);
    for (let from = 0; ; from += page) {
      const { data, error } = await patient(() => supabase().from(t).select('*').gte('updated_at', marks[t] ?? '1970-01-01T00:00:00Z').order('updated_at').order('id').range(from, from + page - 1));
      if (error) { if (NEWER_TABLES.has(t) && isMissingTable(error)) break; throw new CloudError(`Could not load ${t}: ${error.message}`, error.code); }
      rows.push(...(data ?? []));
      if (!data || data.length < page) break;
    }
    return [t, rows] as const;
  });
  const nm: typeof marks = {};   // the new "received up to here" marks: written only when the WHOLE check has succeeded (a failure in the last step used to leave them advanced while the changes were thrown away, so those changes were never asked for again)
  for (const [t, rows] of changes) {
    if (!rows.length) continue;
    nm[t] = maxOf(rows, 'updated_at', marks[t] ?? '');
    const list = (cur[t] as unknown as { id: string }[]).slice(); const at = new Map(list.map((r, i) => [r.id, i]));
    for (const r of rows.map((x) => fromDb(x, RENAME[t]) as { id: string })) { const i = at.get(r.id); if (i === undefined) list.push(r); else if (JSON.stringify(list[i]) !== JSON.stringify(r)) list[i] = r; }
    db[t] = list;
  }
  if (!smallStuffDue(remote as Record<string, string | null> | null, { profilesAt, settingsAt, slowAt })) { Object.assign(marks, nm); return db as unknown as DB; }   // nothing else to ask: one request for the whole check
  const [prof, st, au] = await Promise.all([
    readAll('profiles'),
    supabase().from('settings').select('data, updated_at').eq('id', 'main').gt('updated_at', settingsAt || '1970-01-01T00:00:00Z').maybeSingle(),
    loadAudit(auditAt || '1970-01-01T00:00:00Z'),
  ]);
  db.users = prof.map(toUser);
  let nextSettingsAt = settingsAt;
  if (st.data?.data) { db.settings = await completeSettings(st.data.data as Settings); nextSettingsAt = (st.data.updated_at as string) ?? settingsAt; }
  let nextAuditAt = auditAt;
  if (au.rows.length) { nextAuditAt = maxOf(au.rows, 'at', auditAt); db.audit = [...au.rows.map(toAudit), ...cur.audit].slice(0, 500); }
  // everything succeeded: now (and only now) remember how far we have received
  Object.assign(marks, nm); slowAt = Date.now(); profilesAt = maxOf(prof, 'updated_at'); settingsAt = nextSettingsAt; auditAt = nextAuditAt;
  return db as unknown as DB;
}
export async function fetchProfile(uid: string): Promise<UserAccount | null> {
  const { data, error } = await supabase().from('profiles').select('*').eq('id', uid).maybeSingle();
  if (error) throw new CloudError(error.message, error.code);
  return data ? toUser(data) : null;
}

export async function fetchProfiles(): Promise<UserAccount[]> { return (await readAll('profiles')).map(toUser); }
/** Admin: set a login's name, role, linked employee or on / off switch. Row-level security only lets people with admin.users do this. */
export async function updateProfile(id: string, patch: { name?: string; role?: string; employee_id?: string | null; active?: boolean }) {
  const { error } = await supabase().from('profiles').update(patch).eq('id', id);
  if (error) throw new CloudError(error.message, error.code);
}

/* ---------- writing ---------- */
export interface Diff { inserts: [SyncTable, Record<string, unknown>][]; updates: [SyncTable, Record<string, unknown>, Record<string, unknown>][] }
/** Rows added or replaced since `prev`. Row objects are replaced (never edited) by the store, so a changed reference means a change. */
export function diffDB(prev: DB, next: DB): Diff {
  const d: Diff = { inserts: [], updates: [] };
  for (const t of SYNC_TABLES) {
    const a = prev[t] as unknown as { id: string }[]; const b = next[t] as unknown as { id: string }[];
    if (a === b) continue;
    const before = new Map(a.map((r) => [r.id, r]));
    for (const r of b) {
      const o = before.get(r.id);
      if (!o) d.inserts.push([t, r as never]);
      else if (o !== r && JSON.stringify(o) !== JSON.stringify(r)) d.updates.push([t, r as never, o as never]);
    }
  }
  return d;
}
export const settingsChanged = (prev: DB, next: DB) => prev.settings !== next.settings && JSON.stringify({ ...prev.settings, counters: 0 }) !== JSON.stringify({ ...next.settings, counters: 0 });

/** True for database rule / permission failures (the change is refused); false for network trouble (the change stays queued). */
export const isRuleError = (e: unknown) => typeof (e as { code?: unknown })?.code === 'string' && (e as { code: string }).code !== '' && !/^(FETCH|ECONN|PGRST30)/i.test((e as { code: string }).code);

/** Columns the app still carries on a row but the database no longer has (e.g. photos): left out of the save instead of failing it. */
const missingCols: Record<string, Set<string>> = {};
const stripMissing = (t: string, row: Record<string, unknown>) => { for (const c of missingCols[t] ?? []) delete row[c]; return row; };
/** Runs a save; if the database says a column does not exist, remembers it, drops it and tries again. */
async function tolerant(t: string, row: Record<string, unknown>, go: (r: Record<string, unknown>) => PromiseLike<{ error: { message: string; code?: string } | null; data?: unknown }>) {
  for (let i = 0; i < 8; i++) {
    const res = await go(stripMissing(t, { ...row }));
    const col = res.error?.code === 'PGRST204' ? /'([^']+)' column/.exec(res.error.message)?.[1] : undefined;
    if (!res.error || !col) return res;
    (missingCols[t] ??= new Set()).add(col);
  }
  return { error: { message: 'Too many unknown columns.', code: 'PGRST204' } as { message: string; code?: string }, data: null };
}

/** Re-applies changes that were made offline (and never sent) on top of a fresh copy from the server, so nothing typed offline is lost. */
export function applyOutbox(db: DB, entries: JournalEntry[]): { db: DB; entries: JournalEntry[] } {
  const next = { ...db } as unknown as Record<string, unknown[]>; const out: JournalEntry[] = [];
  const known = new Set<string>(SYNC_TABLES);
  for (const e of entries) {
    if (!known.has(e.t)) continue;
    const list = (next[e.t] as { id: string }[]).slice();
    const at = list.findIndex((r) => r.id === e.id);
    if (e.kind === 'insert') { if (at >= 0) continue; list.push(e.row as never); next[e.t] = list; out.push(e); continue; }       // already on the server → nothing to send
    if (at < 0) continue;                                                                                                       // the record is gone on the server
    const cur = list[at] as unknown as Record<string, unknown>; const was = e.before ?? {};
    const merged: Record<string, unknown> = { ...cur };
    for (const k of new Set([...Object.keys(e.row), ...Object.keys(was)])) if (JSON.stringify(e.row[k]) !== JSON.stringify(was[k])) { if (e.row[k] === undefined || e.row[k] === null) delete merged[k]; else merged[k] = e.row[k]; }
    list[at] = merged as never; next[e.t] = list;
    out.push({ ...e, row: merged, before: cur });
  }
  return { db: next as unknown as DB, entries: out };
}

export interface JournalEntry { t: string; id: string; kind: 'insert' | 'update'; row: Record<string, unknown>; before?: Record<string, unknown>; /** a correction made with a reason (sent together with it, so the database rules can allow it) */ reason?: string; /** automatic housekeeping: if the database refuses it for this person, skip it quietly */ soft?: boolean }
/**
 * Replays the changes in the exact order the app made them. The database checks every step (e.g. a discount goes Pending → Approved → Applied,
 * a job is Closed only after its workflow is), so what matters is not just the final state of each row but the order it got there.
 */
export async function pushChanges(prev: DB, next: DB, soft: Set<string>, journal: JournalEntry[] = []): Promise<{ touched: Set<SyncTable>; softFailed: number }> {
  const touched = new Set<SyncTable>(); let softFailed = 0;
  const softIds = new Set([...soft, ...journal.filter((j) => j.soft).map((j) => j.id)]);   // entries restored after a restart keep their quiet-skip flag
  const run = async (id: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { if (softIds.has(id) && isRuleError(e)) softFailed++; else throw e; }   // automatic housekeeping may be refused for this role; never block the person's own work
  };
  const known = new Set<string>(SYNC_TABLES);
  const ops: JournalEntry[] = [];
  for (const e of journal) {
    if (!known.has(e.t)) continue;
    ops.push(e);                                                                      // every step is sent (never merged): the database validates each transition
  }
  // anything changed without being journaled (should not happen) still gets saved, after the rest
  const seen = new Set(ops.map((o) => `${o.t}:${o.id}`));
  const diff = diffDB(prev, next);
  for (const [t, r] of diff.inserts) if (!seen.has(`${t}:${r.id}`)) ops.push({ t, id: r.id as string, kind: 'insert', row: r });
  for (const [t, r, o] of diff.updates) if (!seen.has(`${t}:${r.id}`)) ops.push({ t, id: r.id as string, kind: 'update', row: r, before: o });
  for (const op of ops) {
    const t = op.t as SyncTable; const r = op.row; touched.add(t);
    if (op.kind === 'insert') {
      const row = toDb(r, undefined, RENAME[t]);
      await run(op.id, async () => { const { error } = await tolerant(t, row, (x) => supabase().from(t).insert(x)); if (error && !(error.code === '23505' && /pkey|\(id\)/i.test(error.message))) throw new CloudError(error.message, error.code); });   // already saved before the app closed → fine
    } else {
      // send only what this step changed (columns the database manages itself, like verified_at, must not be overwritten with the app's copy)
      const changed: Record<string, unknown> = {}; const bef = op.before ?? {};
      for (const k of new Set([...Object.keys(r), ...Object.keys(bef)])) if (JSON.stringify(r[k]) !== JSON.stringify(bef[k])) changed[k] = r[k] === undefined ? null : r[k];
      const row = toDb(changed, undefined, RENAME[t]); for (const k of SKIP_PUSH) delete row[k]; delete row.updated_at; delete row.updated_by;
      if (!Object.keys(row).length) continue;
      if ((t === 'workflows' || t === 'jobs') && op.reason) {
        const missing = (e: { code?: string; message: string }) => e.code === 'PGRST202' || e.code === '42883' || /could not find the function|does not exist/i.test(e.message);   // database not updated yet: send it the plain way
        const done = await (async () => { const { error } = await supabase().rpc(t === 'jobs' ? 'update_job_with_reason' : 'update_workflow_with_reason', { p_id: op.id, p_patch: row, p_reason: op.reason }); if (!error) return true; if (missing(error)) return false; return new CloudError(error.message, error.code ?? 'P0001'); })();
        if (done === true) continue;
        if (done instanceof CloudError) { if (softIds.has(op.id) && isRuleError(done)) { softFailed++; continue; } throw done; }
      }
      await run(op.id, async () => {
        const { data, error } = await tolerant(t, row, (x) => supabase().from(t).update(x).eq('id', op.id).select('id'));
        if (error) throw new CloudError(error.message, error.code);
        if (!(data as unknown[] | null | undefined)?.length && Object.keys(row).length && Object.keys(row).every((k) => missingCols[t]?.has(k))) throw new CloudError(`The database has not been updated for this change yet (${Object.keys(row).join(', ')}). Ask the administrator to run the latest database update (supabase db push), then try again.`, '42501');
        if (!(data as unknown[] | null | undefined)?.length) throw new CloudError(`You do not have permission to change this record (${t.replace(/_/g, ' ')}).`, '42501');
      });
    }
  }
  if (settingsChanged(prev, next) && next.settings.company && next.settings.multipliers) {   // never save settings that are missing whole sections (a half-loaded copy would wipe the real ones)
    const { error } = await supabase().rpc('save_settings', { p_data: next.settings });
    if (error) throw new CloudError(error.message, error.code ?? 'P0001');
  }
  return { touched, softFailed };
}

/** Reserve document numbers (QT, JOB, INV, OR, EMP, INC, DR, BJ, OV) so they are unique across everyone using the app. */
export async function reserveNumbers(kind: string, n: number): Promise<number[]> {
  const { data, error } = await supabase().rpc('next_numbers', { p_kind: kind, p_n: n });
  if (error) throw new CloudError(error.message, error.code);
  return data as number[];
}

/* ---------- auth ---------- */
export async function signIn(email: string, password: string) {
  const busy = (e: { message: string; status?: number }) => [502, 503, 504].includes(e.status ?? 0) || /^HTTP 50[234]$/.test(e.message) || /timed? ?out|gateway|connection pool|schema cache/i.test(e.message);
  let last: { message: string; status?: number } | null = null;
  for (let i = 0; i < 3; i++) {
    const { data, error } = await supabase().auth.signInWithPassword({ email: email.trim(), password });
    if (!error) return data.user;
    if (error.message === 'Invalid login credentials') throw new Error('Invalid email or password.');
    if (!busy(error)) throw new Error(error.message);
    last = error; await new Promise((r) => setTimeout(r, 1500 * (i + 1)));   // the server was slow to answer: try again
  }
  throw new Error(`The server is slow to respond right now (${last?.message ?? 'timeout'}). Nothing is wrong with your password — wait a minute and tap Sign in again.`);
}
/** Owner / Admin: set a new password for another person's login (done by the admin-set-password function, which holds the admin key). */
export async function adminSetPassword(userId: string, password: string) {
  const { callFn } = await import('./fnclient');
  await callFn<{ ok: boolean }>('admin-set-password', { user_id: userId, password });
}
/** The signed-in person sets a new password for their own login. */
export async function changeMyPassword(password: string) {
  const { error } = await supabase().auth.updateUser({ password });
  if (error) throw new Error(/same password|different from the old/i.test(error.message) ? 'Choose a password different from the current one.' : error.message);
}
export const signOut = () => supabase().auth.signOut();
/** True when the failure is the connection (offline, server unreachable) rather than a database rule. */
export const isNetworkError = (e: unknown) => isBusy(e as { message?: string; code?: string }) || !isRuleError(e) || /failed to fetch|network|load failed|fetch/i.test(String((e as Error)?.message ?? ''));
export async function currentUserId(): Promise<string | null> { return (await supabase().auth.getSession()).data.session?.user.id ?? null; }
