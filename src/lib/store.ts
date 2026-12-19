import { useSyncExternalStore } from 'react';
import type { AuditLog, Base, DB, Invoice, Payment, PayrollPeriod, Role, TableName, UserAccount } from './types';
import { permsFor } from './rbac';
import { isoNow, sha256, uid } from './util';
import { seedDB } from './demoseed';
import { geoHooks, geoPatch } from './geo-ph';
import { syncHub } from './sync';
import { kvDel, kvGet, kvSet } from './outbox';
import { supabase, fetchProfiles, updateProfile, CLOUD, type JournalEntry, applyOutbox, isNetworkError, currentUserId, emptyDB, getSyncState, setSyncState, adminSetPassword, completeSettings, fetchAll, fetchLatest, tablesBehind, fetchProfile, fetchTables, isRuleError, pushChanges, reserveNumbers, signIn, signOut, type SyncTable } from './cloud';

type Rows = { [K in TableName]: DB[K] extends (infer R)[] ? R : never };
type NewRow<T extends TableName> = Omit<Rows[T], keyof Base> & Partial<Base>;

const KEY = 'topmop-ops-db-v4';
/** Does this copy of the data carry the company settings the screens read (company details, pay multipliers, …)? */
const settingsOk = (d: DB) => !!(d.settings && d.settings.company && d.settings.multipliers && d.settings.reminder_days && d.settings.access && typeof d.settings.std_hours_per_day === 'number');
const SESSION = 'topmop-ops-session-v1';

export class PermissionError extends Error {}
const GEO_ADDRESS: Partial<Record<TableName, string>> = { sites: 'address', clients: 'address', ocular_visits: 'location' };

export class RuleError extends Error {}

const TABLE_LABEL: Partial<Record<TableName, string>> = {
  stock: 'stock transaction', invoices: 'invoice', periods: 'payroll period', checkouts: 'equipment out/in record', payments: 'payment',
};

class Store {
  private _db: DB;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sessionUser: string | null = null;
  private _reason: string | null = null;
  private _discountOK = false;
  /* cloud mode: the server's copy of the data as last loaded / written, rows changed by automations, reserved document numbers */
  private baseline: DB;
  private soft = new Set<string>();
  private pool: Record<string, number[]> = {};
  /** order in which rows were changed, so they are written to the database in the same order (parents first, workflow before job status …) */
  private journal: JournalEntry[] = [];
  private note(table: string, kind: 'insert' | 'update', row: unknown, before?: unknown) { if (CLOUD) { this.journal.push({ t: table, id: (row as Base).id, kind, row: row as Record<string, unknown>, before: before as Record<string, unknown> | undefined, ...(this._reason && (table === 'workflows' || table === 'jobs') ? { reason: this._reason } : {}), ...(this.soft.has((row as Base).id) ? { soft: true } : {}) }); this.saveOutbox(); } }
  /** What must survive closing the app while offline: unsent changes and unused document numbers (saved on this device). */
  private outTimer: ReturnType<typeof setTimeout> | null = null;
  private snapTimer: ReturnType<typeof setTimeout> | null = null;
  private saveOutbox() {
    if (!CLOUD || !this.sessionUser) return;
    if (this.outTimer) clearTimeout(this.outTimer);
    this.outTimer = setTimeout(() => { const u = this.sessionUser; if (!u) return; void (this.journal.length ? kvSet(`outbox:${u}`, this.journal) : kvDel(`outbox:${u}`)); void kvSet(`pool:${u}`, this.pool); }, 250);
  }
  /** A copy of the server's data, so the app can open with no connection. */
  private saveSnapshot() {
    if (!CLOUD || !this.sessionUser || !settingsOk(this.baseline)) return;
    if (this.snapTimer) clearTimeout(this.snapTimer);
    this.snapTimer = setTimeout(() => { const u = this.sessionUser; if (!u) return; const b = this.baseline; void kvSet(`snap:${u}`, { at: isoNow(), sync: getSyncState(), db: { ...b, audit: b.audit.slice(0, 100), notifications: [] } }); }, 4000);
  }
  private flushing = false;
  private lastUid: string | null = null;
  bootStatus: 'booting' | 'ready' = 'ready';
  getBoot = () => this.bootStatus;

  constructor() {
    if (CLOUD) {
      this._db = emptyDB(); this.baseline = this._db; this.bootStatus = 'booting';
      syncHub.setFlusher(() => this.flushCloud());
      if (typeof window !== 'undefined') {
        // check for other people's changes: every 20 seconds for the Owner (who approves discounts and decisions others are waiting on), every 30 seconds for everyone else (one light 'what changed?' request each time)
        setInterval(() => { this.startNudge(); const gap = this.user?.role === 'owner' ? 20000 : 30000; if (Date.now() - this.lastPoll >= gap - 1000) { const stalled = this.lastFresh > 0 && Date.now() - this.lastFresh > 180000; void this.refreshCloud(stalled, stalled); void this.countCheck(); } }, 10000); // nothing received for 3 minutes: do a complete check, not the small one
        // coming back to the app: pull the latest at once if the data is a little old
        let hiddenAt = 0;
        // coming back to the app after a while (iPhone freezes background pages): take everything again, not just the small 'what changed' check
        document.addEventListener('visibilitychange', () => { if (document.hidden) { hiddenAt = Date.now(); return; } const away = hiddenAt ? Date.now() - hiddenAt : 0; hiddenAt = 0; if (away > 120000 || Date.now() - this.lastFresh > 180000) void this.refreshCloud(true, true); else if (Date.now() - this.lastFresh > 30000) void this.refreshCloud(); });
      }
      void this.bootCloud();
      return;
    }
    let db: DB | null = null;
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) { db = JSON.parse(raw) as DB; for (const t of ['maint_profiles', 'maint_plans', 'maint_templates', 'maint_records', 'service_reports']) if (!(db as unknown as Record<string, unknown>)[t]) (db as unknown as Record<string, unknown>)[t] = []; if (!db.discount_requests) db.discount_requests = []; if (!db.client_feedback) db.client_feedback = []; if (!db.back_jobs) db.back_jobs = []; if (!db.payment_confirmations) db.payment_confirmations = []; if (!db.ocular_visits) db.ocular_visits = []; if (!db.quote_images) db.quote_images = []; if (!db.followups) db.followups = []; if (!db.followup_rules) db.followup_rules = []; if (!db.job_orders) db.job_orders = []; db.payments = db.payments.map((p) => ((p.method as string) === 'Check' ? { ...p, method: 'Cheque' as const } : (['Credit Card', 'Other'] as string[]).includes(p.method) ? { ...p, method: 'Bank Transfer' as const } : p)); }   // data saved before Discount Requests existed
    } catch { /* ignore corrupted / unavailable storage */ }
    this._db = db ?? seedDB();
    this.baseline = this._db;
    try { this.sessionUser = localStorage.getItem(SESSION); } catch { /* noop */ }
    if (!db) this.persistNow();
  }

  /* ---- cloud mode (Supabase) ---- */
  private async bootCloud() {
    let uid: string | null = null;
    try { uid = await currentUserId(); } catch { /* offline: fall back to the last signed-in person below */ }
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (!uid && offline) { try { uid = localStorage.getItem('topmop-last-user'); } catch { /* noop */ } }
    if (uid) {
      // open at once from the copy saved on this device and bring in the latest from the server in the background (the first sign-in on a device still waits for the data)
      let snap = offline ? undefined : await kvGet<{ at: string; db: DB; sync?: Parameters<typeof setSyncState>[0] }>(`snap:${uid}`).catch(() => undefined);
      if (snap?.db && !settingsOk(snap.db)) { void kvDel(`snap:${uid}`); snap = undefined; }   // a saved copy without the company settings would crash the screens: load fresh instead
      if (snap?.db) {
        this._db = { ...snap.db, version: 1 }; this.baseline = this._db; this.sessionUser = uid;
        setSyncState(snap.sync);   // remember what the saved copy already has: the refresh below asks only for what changed since (a copy saved before this existed has no state, so it gets one complete load)
        try { await this.restoreLocal(uid); } catch { /* the saved copy still opens */ }
        this.bootStatus = 'ready'; this.listeners.forEach((l) => l());
        void this.freshen(uid);
        return;
      }
      try { await this.afterSignIn(uid); }
      catch (e) {
        if (isNetworkError(e) && !(await this.openOffline(uid))) { /* nothing saved on this device yet: show the sign-in page */ }
        else if (!isNetworkError(e)) { try { await signOut(); } catch { /* noop */ } }
      }
    }
    this.bootStatus = 'ready'; this.listeners.forEach((l) => l());
  }
  /** Background step after opening from the saved copy: load the latest data and swap it in unless this person already has unsent changes (the regular refresh retries then). */
  private async freshen(uid: string) {
    try {
      const [prof, db] = await Promise.all([fetchProfile(uid), fetchLatest(this._db)]);   // only the changes (one light request) unless a complete reload is due
      if (!prof || !prof.active) { try { await signOut(); } catch { /* noop */ } this._db = emptyDB(); this.baseline = this._db; this.sessionUser = null; this.pool = {}; this.journal = []; this.listeners.forEach((l) => l()); return; }
      try { localStorage.setItem('topmop-last-user', uid); } catch { /* noop */ }
      if (this._db === this.baseline && !this.flushing && syncHub.getSnapshot().pending === 0) {
        this._db = { ...db, notifications: this._db.notifications, version: this._db.version + 1 }; this.baseline = this._db; this.saveSnapshot(); this.listeners.forEach((l) => l());
      }
      this.markFresh();
      for (const k of ['QT', 'JOB', 'INV', 'OR', 'EMP', 'INC', 'DR', 'BJ', 'OV', 'JO', 'MT', 'SR']) void this.refill(k);
    } catch (e) {
      if (!isNetworkError(e)) { try { await signOut(); } catch { /* noop */ } this._db = emptyDB(); this.baseline = this._db; this.sessionUser = null; this.pool = {}; this.journal = []; this.listeners.forEach((l) => l()); }
      /* offline or slow: the saved copy stays and the regular refresh tries again */
    }
  }
  private lastFresh = 0;
  private freshWaiters = new Set<() => void>();
  private markFresh() { this.lastFresh = Date.now(); const w = [...this.freshWaiters]; this.freshWaiters.clear(); w.forEach((f) => { try { f(); } catch { /* a waiter must not stop the others */ } }); }
  /** True once the data on screen is the server's (or this is the offline / demo copy). Automations wait for this so they never work on a stale saved copy. */
  isFresh = () => !CLOUD || this.lastFresh > 0;
  /** Run `fn` now if the data is fresh, otherwise as soon as it is. */
  whenFresh(fn: () => void) { if (this.isFresh()) fn(); else this.freshWaiters.add(fn); }
  /** No connection: open from the copy saved on this device, then send the queued changes when the connection returns. */
  private async openOffline(uid: string): Promise<boolean> {
    const snap = await kvGet<{ at: string; db: DB }>(`snap:${uid}`);
    if (!snap?.db) return false;
    if (!settingsOk(snap.db)) snap.db = { ...snap.db, settings: await completeSettings(snap.db.settings ?? ({ counters: {} } as never)) };
    this._db = { ...snap.db, version: 1 }; this.baseline = this._db; this.sessionUser = uid;
    await this.restoreLocal(uid);
    this.markFresh();
    this.listeners.forEach((l) => l());
    return true;
  }
  /** Put back what this device still has to send (rebased on the current data) and the document numbers it reserved. */
  private async restoreLocal(uid: string) {
    const pool = await kvGet<Record<string, number[]>>(`pool:${uid}`); if (pool) for (const [k, v] of Object.entries(pool)) this.pool[k] = [...new Set([...(this.pool[k] ?? []), ...v])];
    const pending = await kvGet<JournalEntry[]>(`outbox:${uid}`);
    if (pending?.length) {
      const r = applyOutbox(this.baseline, pending);
      this._db = { ...r.db, version: this._db.version + 1 }; this.journal = r.entries;
      syncHub.setPending(r.entries.length);
      void this.flushCloud().catch(() => { /* still offline: retried when the connection returns */ });
    }
  }
  private async afterSignIn(uid: string) {
    const prof = await fetchProfile(uid);
    if (!prof) throw new Error('Your login is not set up yet. Ask the administrator to create your profile.');
    if (!prof.active) throw new Error('This account is disabled. Contact your administrator.');
    const db = await fetchAll();
    this._db = { ...db, version: 1 }; this.baseline = this._db; this.sessionUser = uid;
    try { localStorage.setItem('topmop-last-user', uid); } catch { /* noop */ }
    await this.restoreLocal(uid);
    for (const k of ['QT', 'JOB', 'INV', 'OR', 'EMP', 'INC', 'DR', 'BJ', 'OV', 'JO', 'MT', 'SR']) void this.refill(k);
    this.saveSnapshot();
    this.markFresh();
    this.listeners.forEach((l) => l());
  }
  private async refill(kind: string) {
    try { const nums = await reserveNumbers(kind, 20); this.pool[kind] = [...(this.pool[kind] ?? []), ...nums]; this.saveOutbox(); } catch { /* retried on next use */ }
  }
  private cloudError(msg: string) { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('topmop:cloud-error', { detail: `NOT SAVED — the database refused the change and it was undone. ${msg}` })); }
  /** Write every changed row to Supabase; the database re-checks every rule. A refused change is undone by reloading the server's copy. */
  private async flushCloud() {
    if (!CLOUD || !this.sessionUser || this.flushing) return;
    this.flushing = true;
    try {
      while (this._db !== this.baseline) {
        const next = this._db; const ver = next.version; const jn = this.journal.length;
        let res;
        try { res = await pushChanges(this.baseline, next, this.soft, this.journal.slice(0, jn)); }
        catch (e) {
          if (isRuleError(e)) {
            this.soft.clear(); this.journal = [];
            if (/duplicate key/i.test((e as Error).message) && /(number|receipt_no)_key/.test((e as Error).message)) { this.pool = {}; for (const k of ['QT', 'JOB', 'INV', 'OR', 'EMP', 'INC', 'DR', 'BJ', 'OV', 'JO', 'MT', 'SR']) void this.refill(k); }   // numbers saved on this device were already used elsewhere: start from fresh ones
            this.saveOutbox(); this.cloudError((e as Error).message); await this.reloadCloud(); return;
          }
          throw e;                                            // network trouble: stay queued ("Offline Draft")
        }
        this.soft.clear(); this.journal.splice(0, jn); this.baseline = next; this.saveOutbox(); this.saveSnapshot();
        // pick up what the database added or changed itself (timestamps, follow-ups scheduled by triggers, …)
        const tables: SyncTable[] = [...res.touched]; if (res.touched.has('jobs') && !tables.includes('followups')) tables.push('followups');
        if (tables.length && this._db.version === ver) {
          try {
            const fresh = await fetchTables(tables);
            if (this._db.version === ver) { this._db = { ...this._db, ...fresh } as DB; this.baseline = this._db; this.saveSnapshot(); this.listeners.forEach((l) => l()); }
          } catch { /* the next refresh picks it up */ }
        }
      }
    } finally { this.flushing = false; }
  }
  /** Cloud: Admin edits a login (role, linked employee, on / off). The login itself is created in Supabase. */
  async saveProfile(id: string, patch: { name?: string; role?: Role; employee_id?: string | null; active?: boolean }) {
    this.require('admin.users');
    const u = this._db.users.find((x) => x.id === id) ?? (() => { throw new RuleError('User not found.'); })();
    if (id === this.user?.id && ((patch.role && patch.role !== 'owner') || patch.active === false)) throw new RuleError('You cannot remove your own Owner role or switch off your own login.');
    if (patch.employee_id && this._db.users.some((x) => x.id !== id && x.active && x.employee_id === patch.employee_id)) throw new RuleError('That employee is already linked to another login.');
    if ((patch.active ?? u.active) && (patch.role ?? u.role) !== 'viewer' && !(patch.employee_id ?? u.employee_id) && !['owner', 'ops', 'finance'].includes(patch.role ?? u.role)) throw new RuleError('Link a Team Leader or crew login to their employee record, so attendance and "my jobs" work.');
    await updateProfile(id, patch);
    this._db = { ...this._db, users: await fetchProfiles(), version: this._db.version + 1 }; this.baseline = this._db; this.saveSnapshot(); this.listeners.forEach((l) => l());
    this.audit('update', 'users', id, `Login ${u.email}: ${Object.entries(patch).map(([k, v]) => `${k} → ${v ?? 'none'}`).join(', ')}`);
  }
  private async reloadCloud() {
    const db = await fetchAll();
    this._db = { ...db, notifications: this._db.notifications, version: this._db.version + 1 }; this.baseline = this._db; this.saveSnapshot();
    this.listeners.forEach((l) => l());
  }
  /** Pull other people's changes every so often, but never while this person has unsent changes. */
  private lastPoll = 0;
  /** When this device last got the server's latest data (shown next to the refresh button). */
  get lastPull() { return this.lastFresh; }
  /** The refresh button: reload everything now (unless this device still has changes waiting to be sent). */
  async pullNow(): Promise<'updated' | 'busy' | 'offline'> {
    if (!CLOUD || !this.sessionUser) return 'updated';
    if (this.flushing || syncHub.getSnapshot().pending > 0 || this._db !== this.baseline) return 'busy';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
    return (await this.refreshCloud(true)) ? 'updated' : 'offline';
  }
  /** Changes made on the server (a chat booking, an approval, an AI step) leave an event row; hearing one pulls the newest data within seconds instead of waiting for the next regular refresh. At most once every 8 seconds, and only the changed rows are fetched. */
  private nudgeOn = false; private nudgedAt = 0;
  private startNudge() {
    if (this.nudgeOn || !CLOUD || !this.sessionUser) return; this.nudgeOn = true;
    try {
      supabase().channel('store-nudge').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_events' }, () => { if (Date.now() - this.nudgedAt < 8000) return; this.nudgedAt = Date.now(); setTimeout(() => void this.refreshCloud(), 1500); }).subscribe();
    } catch { this.nudgeOn = false; /* the regular refresh still works */ }
  }
  /** Every 10 minutes: count the rows of the important tables on the server; if this screen holds fewer, take a complete copy (pictures kept). */
  private lastCount = 0;
  private async countCheck() {
    if (!CLOUD || !this.sessionUser || typeof document !== 'undefined' && document.hidden || Date.now() - this.lastCount < 10 * 60000 || this._db !== this.baseline || this.flushing || syncHub.getSnapshot().pending > 0) return;
    this.lastCount = Date.now();
    try { const behind = await tablesBehind(this._db); if (behind.length) { console.warn('This screen was missing rows in', behind.join(', '), '- taking a complete copy'); await this.refreshCloud(true, true); } } catch { /* the next check tries again */ }
  }
  /** Why this screen is not getting new data right now (shown on the amber "old" button): a save that is still going, changes waiting to be sent, unsaved edits, or the last refresh error. Empty when all is well. */
  private syncNote = '';
  get lastSyncNote() { return this.syncNote; }
  private async refreshCloud(full = false, keepHeavy = false): Promise<boolean> {
    if (!CLOUD || !this.sessionUser) return false;
    const pend = syncHub.getSnapshot().pending;
    if (this.flushing || pend > 0 || this._db !== this.baseline) { this.syncNote = this.flushing ? 'a save is still being sent' : pend > 0 ? `${pend} change${pend === 1 ? '' : 's'} waiting to be sent` : 'edits on this screen are not saved yet'; return false; }
    if (typeof document !== 'undefined' && document.hidden && !full) return false;
    this.lastPoll = Date.now();
    const ver = this._db.version; const before = getSyncState();
    try { const db = await fetchLatest(this._db, full, keepHeavy); this.lastFresh = Date.now(); this.syncNote = ''; if (this._db.version === ver && this._db === this.baseline && !this.flushing) { this._db = { ...db, notifications: this._db.notifications, version: ver }; this.baseline = this._db; this.saveSnapshot(); this.listeners.forEach((l) => l()); } else { setSyncState(before); this.listeners.forEach((l) => l()); /* the result was not used (the person was editing): forget that it was fetched, or those changes would never be asked for again */ } return true; } catch (e) { console.warn('Background refresh failed; it will be tried again', e); this.syncNote = `the last refresh failed (${String((e as Error)?.message ?? e).slice(0, 120)})`; return false; /* offline or slow: try again later */ }
  }

  /* ---- subscription ---- */
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  getDB = () => this._db;
  private emit() { this.listeners.forEach((l) => l()); this.persist(); syncHub.noteWrite(); }
  private persist() { if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => this.persistNow(), 300); }
  private persistNow() {
    if (CLOUD) return;
    try { localStorage.setItem(KEY, JSON.stringify(this._db)); }
    catch { console.warn('Storage quota reached; demo data will not persist this change.'); }
  }
  private set(mut: (d: DB) => DB) { this._db = { ...mut(this._db), version: this._db.version + 1 }; this.emit(); }

  /* ---- auth (demo mode: local accounts; production uses Supabase Auth) ---- */
  get user(): UserAccount | null { return this._db.users.find((u) => u.id === this.sessionUser && u.active && !u.deleted_at) ?? null; }
  get role(): Role | null { return this.user?.role ?? null; }
  can(perm: string): boolean {
    const u = this.user; if (!u) return false;
    return permsFor(u.role, this._db.settings.access).has(perm);
  }
  require(perm: string) { if (!this.can(perm)) throw new PermissionError(`Your role is not permitted to do this (${perm}).`); }

  async login(email: string, password: string): Promise<UserAccount> {
    if (CLOUD) {
      const au = await signIn(email, password);
      try { await this.afterSignIn(au.id); } catch (e) { await signOut(); this.sessionUser = null; throw e; }
      this.audit('login', 'users', au.id, `${this.user?.name} signed in`);
      return this.user as UserAccount;
    }
    const u = this._db.users.find((x) => x.email.toLowerCase() === email.trim().toLowerCase() && !x.deleted_at);
    const h = await sha256(`topmop:${password}`);
    if (!u || u.pass_hash !== h) throw new Error('Invalid email or password.');
    if (!u.active) throw new Error('This account is disabled. Contact your administrator.');
    this.sessionUser = u.id;
    try { localStorage.setItem(SESSION, u.id); } catch { /* noop */ }
    this.audit('login', 'users', u.id, `${u.name} signed in`);
    this.set((d) => d);
    return u;
  }
  logout() {
    const u = this.user;
    if (CLOUD) {
      this.lastUid = this.sessionUser; this.sessionUser = null; this.listeners.forEach((l) => l());
      void this.flushCloud().catch(() => { /* unsent changes are lost on sign-out while offline */ }).finally(async () => {
        const uid = this.lastUid; this.journal.length === 0 && uid && (await kvDel(`outbox:${uid}`), await kvDel(`snap:${uid}`), await kvDel(`pool:${uid}`));   // keep unsent offline changes for the next sign-in; otherwise leave nothing behind on a shared device
        try { localStorage.removeItem('topmop-last-user'); } catch { /* noop */ }
        await signOut(); this._db = emptyDB(); this.baseline = this._db; this.pool = {}; this.journal = []; this.listeners.forEach((l) => l());
      });
      return;
    }
    if (u) this.audit('logout', 'users', u.id, `${u.name} signed out`);
    this.sessionUser = null;
    try { localStorage.removeItem(SESSION); } catch { /* noop */ }
    this.set((d) => d);
  }
  async setPassword(userId: string, password: string) {
    this.require('admin.users');
    if (CLOUD) { await adminSetPassword(userId, password); return; }
    const h = await sha256(`topmop:${password}`);
    this.update('users', userId, { pass_hash: h } as never, 'update', 'Password reset');
  }

  /* ---- audit ---- */
  audit(action: AuditLog['action'], table: string, recordId: string, summary: string, before?: unknown, after?: unknown) {
    const u = this.user;
    const entry: AuditLog = { id: uid(), at: isoNow(), user_id: u?.id ?? 'system', user_name: u?.name ?? 'System', action, table, record_id: recordId, summary, before, after, ...(this._reason ? { reason: this._reason } : {}) };
    this._db = { ...this._db, audit: [entry, ...this._db.audit].slice(0, 5000) };
  }

  /* ---- generic CRUD with audit & guards ---- */
  insert<T extends TableName>(table: T, data: NewRow<T>, summary?: string): Rows[T] {
    if (CLOUD && table === 'users') throw new RuleError('User accounts are managed in Supabase (Authentication → Users, plus the profiles table).');
    this.guardDiscountInsert(table, data as unknown as Record<string, unknown>);
    const now = isoNow();
    const row = { ...data, id: (data as { id?: string }).id ?? uid(), created_at: now, updated_at: now, created_by: this.user?.id ?? 'system' } as unknown as Rows[T];
    const ga = GEO_ADDRESS[table];
    if (ga) { const g = geoPatch(String((row as unknown as Record<string, unknown>)[ga] ?? ''), row as never); if (Object.keys(g).length) { Object.assign(row as object, g); queueMicrotask(() => geoHooks.onChange?.()); } }
    this.audit('create', table, (row as Base).id, summary ?? `Created ${table.replace(/s$/, '')} ${describe(row)}`, undefined, row);
    this.set((d) => ({ ...d, [table]: [...(d[table] as unknown[]), row] }) as DB);
    this.note(table, 'insert', row);
    return row;
  }

  update<T extends TableName>(table: T, id: string, patch: Partial<Rows[T]>, action: AuditLog['action'] = 'update', summary?: string): Rows[T] {
    if (CLOUD && table === 'users') throw new RuleError('User accounts are managed in Supabase (Authentication → Users, plus the profiles table).');
    const list = this._db[table] as unknown as (Base & Record<string, unknown>)[];
    const before = list.find((r) => r.id === id);
    if (!before) throw new RuleError(`Record not found in ${table}`);
    this.guardUpdate(table, before, patch as Record<string, unknown>);
    this.guardDiscountUpdate(table, before, patch as Record<string, unknown>);
    const after = { ...before, ...patch, updated_at: isoNow(), updated_by: this.user?.id ?? 'system' } as Record<string, unknown>;
    const ga = GEO_ADDRESS[table];
    // a changed address is geocoded again; coordinates set on purpose in the same patch (Admin fix) are kept
    if (ga && ('lat' in patch ? false : (ga in patch && patch[ga as never] !== before[ga]) || !before.geo_status)) {
      const g = geoPatch(String(after[ga] ?? ''), after as never); if (Object.keys(g).length) { Object.assign(after, g); queueMicrotask(() => geoHooks.onChange?.()); }
    }
    this.audit(action, table, id, summary ?? `Updated ${table.replace(/s$/, '')} ${describe(after)}`, pickChanged(before, patch as Record<string, unknown>), pickChanged(after, patch as Record<string, unknown>));
    this.set((d) => ({ ...d, [table]: (d[table] as unknown as Base[]).map((r) => (r.id === id ? after : r)) }) as DB);
    this.note(table, 'update', after, before);
    return after as unknown as Rows[T];
  }

  remove(table: TableName, id: string, opts: { cascade?: boolean } = {}) {
    const list = this._db[table] as unknown as (Base & Record<string, unknown>)[];
    const before = list.find((r) => r.id === id);
    if (!before) return;
    if (!opts.cascade) this.guardDelete(table, before);
    this.audit('delete', table, id, `Soft-deleted ${table.replace(/s$/, '')} ${describe(before)}`, before);
    const gone = { ...before, deleted_at: isoNow(), deleted_by: this.user?.id ?? 'system' };
    this.set((d) => ({ ...d, [table]: (d[table] as unknown as Base[]).map((r) => (r.id === id ? (gone as unknown as Base) : r)) }) as DB);
    this.note(table, 'update', gone, before);
  }
  restore(table: TableName, id: string) {
    this.require('admin.users');
    this.audit('restore', table, id, `Restored ${table} record`);
    const was = (this._db[table] as unknown as Base[]).find((r) => r.id === id); const back = { ...was, deleted_at: null, deleted_by: null };
    this.set((d) => ({ ...d, [table]: (d[table] as unknown as Base[]).map((r) => (r.id === id ? (back as unknown as Base) : r)) }) as DB);
    if (was) this.note(table, 'update', back, was);
  }

  /** Immutable-record rules: finalized payroll, approved invoices, stock transactions, completed asset checkouts. */
  private guardDelete(table: TableName, r: Base & Record<string, unknown>) {
    const nice = TABLE_LABEL[table] ?? table;
    if (table === 'stock') throw new RuleError('Stock transactions cannot be deleted. Post a reversal or adjustment instead.');
    if (table === 'periods' && ((r as unknown as PayrollPeriod).locked || (r as unknown as PayrollPeriod).status !== 'Draft')) throw new RuleError('Only draft payroll periods can be removed. Finalized payroll is locked.');
    if (table === 'runs') throw new RuleError('Payroll runs cannot be deleted.');
    if (table === 'invoices' && (r as unknown as Invoice).status !== 'Draft') throw new RuleError('Approved invoices cannot be deleted. Reverse the invoice instead.');
    if (table === 'workflows') throw new RuleError('Job workflow records cannot be deleted.');
    if (table === 'variations') throw new RuleError('Variations cannot be deleted; reject them instead.');
    if (table === 'incidents') throw new RuleError('Incident reports cannot be deleted; resolve them instead.');
    if (table === 'quote_images') this.guardImageParent(r as unknown as { quotation_id?: string; variation_id?: string });
    if (table === 'job_orders') throw new RuleError('A Job Order Confirmation cannot be deleted; a changed booking creates a revised version and the earlier one is marked Superseded.');
    if (table === 'followups') throw new RuleError('Follow-ups cannot be deleted; mark them Not Interested or Snoozed instead.');
    if (table === 'ocular_visits') throw new RuleError('Ocular visits cannot be deleted; cancel them instead.');
    if (table === 'payment_confirmations') throw new RuleError('Payment confirmations cannot be deleted.');
    if (table === 'back_jobs') throw new RuleError('Back jobs cannot be deleted; close or reject them.');
    if (table === 'client_feedback') throw new RuleError('Client feedback cannot be deleted.');
    if (table === 'discount_requests') throw new RuleError('Discount requests cannot be deleted; they stay on record with their status.');
    if (table === 'checkouts' && (r.status === 'Released' || r.status === 'Returned')) throw new RuleError('Completed or active equipment out/in records cannot be deleted.');
    if (table === 'payments' && ((r as unknown as Payment).status ?? 'Verified') === 'Verified') throw new RuleError('A verified payment cannot be deleted. Reverse the payment instead.');
    if (table === 'attendance' && r.approval === 'Approved') throw new RuleError('Approved attendance cannot be deleted. File a correction request.');
    if (table === 'users' && r.id === this.user?.id) throw new RuleError('You cannot delete your own account.');
    void nice;
  }
  private guardUpdate(table: TableName, r: Base & Record<string, unknown>, patch: Record<string, unknown>) {
    if (table === 'stock' && !('approval' in patch && Object.keys(patch).every((k) => ['approval', 'approved_by'].includes(k)))) throw new RuleError('Stock transactions are immutable. Post a reversal or adjustment instead.');
    if (table === 'periods' && r.locked && !('deleted_at' in patch)) throw new RuleError('This payroll period is finalized and locked.');
    if (table === 'runs') {
      const p = this._db.periods.find((x) => x.id === r.period_id);
      if (p?.locked) throw new RuleError('This payroll run is finalized and locked.');
    }
    if (table === 'invoices' && r.status === 'Approved') {
      const allowed = ['status', 'reversal_reason', 'reversed_at', 'last_reminder', 'notes', 'due_date'];
      if (!Object.keys(patch).every((k) => allowed.includes(k))) throw new RuleError('Approved invoices are locked. Reverse the invoice and issue a new one.');
    }
    if (table === 'payments' && ((r.status as string | undefined) ?? 'Verified') === 'Verified' && !Object.keys(patch).every((k) => ['reversed', 'reversal_reason', 'cheque_status', 'cleared_at', 'notes'].includes(k))) throw new RuleError('A verified payment is locked. Reverse it with a reason and record a new one.');
    if (table === 'quote_images' && !('deleted_at' in patch)) this.guardImageParent(r as unknown as { quotation_id?: string; variation_id?: string });
    if (table === 'job_orders' && ['Sent to Client', 'Superseded'].includes(String(r.status))) {
      // a sent Job Order is a record of what the client was told: only its status line, resend log and Superseded link may change
      const free = ['status', 'superseded_by_id', 'history', 'last_sent_at', 'sent_count', 'updated_at', 'updated_by'];
      // booking date, VIP flag and the assigned vehicle follow the booking in place (no new version needed)
      const content = (patch as { content?: Record<string, unknown> }).content; const old = (r as { content?: Record<string, unknown> }).content ?? {};
      const inPlace = !!content && Object.keys(patch).every((k) => free.includes(k) || k === 'content') && [...new Set([...Object.keys(content), ...Object.keys(old)])].every((k) => ['booking_date', 'vip', 'vehicle'].includes(k) || JSON.stringify(content[k]) === JSON.stringify(old[k]));
      if (!inPlace && !Object.keys(patch).every((k) => free.includes(k))) throw new RuleError('A Job Order that was sent to the client cannot be edited. A revised version is created when the booking changes.');
      if (r.status === 'Superseded' && patch.status && patch.status !== 'Superseded') throw new RuleError('A superseded Job Order cannot be reopened.');
    }
    if (table === 'assets' && patch.status === 'Available' && r.status !== 'Available') {
      const out = this._db.checkouts.find((c) => c.asset_id === r.id && c.status === 'Released' && !c.deleted_at);
      if (out) throw new RuleError(`${String(r.name)} is checked out to ${this._db.jobs.find((j) => j.id === out.job_id)?.number ?? 'a job'}. Return it on the Equipment Out/In page (or finish that job's close-out) before marking it Available.`);
    }
    if (table === 'checkouts' && r.status === 'Returned') throw new RuleError('Completed out/in records are locked.');
    if (table === 'workflows' && r.closed_at && !(this._reason && (this.role === 'ops' || this.role === 'owner'))) throw new RuleError('A closed job workflow is locked. An Operations Manager or Admin can correct it with a reason.');
    if (table === 'variations' && r.status === 'Approved' && !this._reason) throw new RuleError('An approved variation is locked. Create a new variation or correct it with a reason.');
    if (table === 'incidents' && r.status === 'Resolved' && !this._reason) throw new RuleError('A resolved incident is locked. Correct it with a reason.');
  }

  /** Discounts are never typed in directly by Team Leaders / Field staff — they submit a Discount Request and only Owner / Admin approves it. */
  private static DISCOUNT_TABLES = ['quotations', 'variations', 'invoices'];
  private lineDisc = (items: unknown) => ((items as { discount?: number }[] | undefined) ?? []).reduce((s, i) => s + (i.discount || 0), 0);
  private guardDiscountInsert(table: TableName, row: Record<string, unknown>) {
    if (!Store.DISCOUNT_TABLES.includes(table) || !this.user || this._discountOK || this.can('discount.approve')) return;
    if (((row.discount as number) || 0) > 0 || this.lineDisc(row.items) > 0) throw new PermissionError('Discounts need Owner / Admin approval. Submit a Discount Request instead.');
  }
  private guardDiscountUpdate(table: TableName, before: Record<string, unknown>, patch: Record<string, unknown>) {
    if (!Store.DISCOUNT_TABLES.includes(table) || !this.user || this._discountOK || this.can('discount.approve')) return;
    const changed = ('discount' in patch && (patch.discount as number || 0) !== (before.discount as number || 0)) || ('items' in patch && this.lineDisc(patch.items) !== this.lineDisc(before.items));
    if (changed) throw new PermissionError('Only the Owner / Admin can apply or edit a discount. Submit a Discount Request instead.');
  }
  /** Run a rule-checked action that carries an already-approved discount (e.g. invoicing an approved quotation). */
  allowDiscount<T>(fn: () => T): T { this._discountOK = true; try { return fn(); } finally { this._discountOK = false; } }

  /** Images on an approved / rejected / expired quotation or an approved / rejected variation are part of that record and cannot change. */
  private guardImageParent(r: { quotation_id?: string; variation_id?: string }) {
    const q = r.quotation_id ? this._db.quotations.find((x) => x.id === r.quotation_id) : undefined;
    const v = r.variation_id ? this._db.variations.find((x) => x.id === r.variation_id) : undefined;
    if (q && ['Approved', 'Rejected', 'Expired'].includes(q.status)) throw new RuleError(`Images on an ${q.status.toLowerCase()} quotation are locked with it. Duplicate the quotation to add new ones.`);
    if (v && ['Approved', 'Rejected'].includes(v.status)) throw new RuleError(`Images on an ${v.status.toLowerCase()} variation are locked with it.`);
  }

  /** Settings & counters */
  patchSettings(patch: Partial<DB['settings']>, summary = 'Updated settings') {
    this.audit('update', 'settings', 'settings', summary, undefined, patch);
    this.set((d) => ({ ...d, settings: { ...d.settings, ...patch } }));
  }
  private numberTaken(kind: string, no: string): boolean {
    const f: Record<string, [TableName, string]> = { QT: ['quotations', 'number'], JOB: ['jobs', 'number'], INV: ['invoices', 'number'], OR: ['payments', 'receipt_no'], INC: ['incidents', 'number'], DR: ['discount_requests', 'number'], BJ: ['back_jobs', 'number'], OV: ['ocular_visits', 'number'], JO: ['job_orders', 'number'], MT: ['maint_records', 'number'] };
    const t = f[kind]; if (!t) return false;
    return (this._db[t[0]] as unknown as Record<string, unknown>[]).some((r) => r[t[1]] === no);
  }
  nextNumber(kind: 'QT' | 'JOB' | 'INV' | 'OR' | 'EMP' | 'INC' | 'DR' | 'BJ' | 'OV' | 'JO' | 'MT' | 'SR'): string {
    if (CLOUD) {
      const pool = this.pool[kind]; const fmt = (x: number) => (kind === 'EMP' ? `TM-${String(x).padStart(3, '0')}` : `${kind}-${new Date().getFullYear()}-${String(x).padStart(4, '0')}`);
      // a number already on a record is never handed out again (another tab or device may have used it from the same saved pool)
      let n = pool?.shift(); while (n !== undefined && this.numberTaken(kind, fmt(n))) n = pool.shift();
      if (n === undefined) { void this.refill(kind); throw new RuleError('Document numbers are still loading from the server. Try again in a moment.'); }
      if (pool.length < 8) void this.refill(kind);
      this.saveOutbox();
      return fmt(n);
    }
    const n = (this._db.settings.counters[kind] ?? 0) + 1;
    this._db = { ...this._db, settings: { ...this._db.settings, counters: { ...this._db.settings.counters, [kind]: n } } };
    const yr = new Date().getFullYear();
    return kind === 'EMP' ? `TM-${String(n).padStart(3, '0')}` : `${kind}-${yr}-${String(n).padStart(4, '0')}`;
  }
  /* ---- automation helpers (system-attributed, not permission checked) ---- */
  /** Changes this device's copy only — for a record the database function has already updated. */
  patchLocal<T extends TableName>(table: T, id: string, patch: Partial<Rows[T]>) { this.set((d) => ({ ...d, [table]: (d[table] as unknown as Base[]).map((r) => (r.id === id ? ({ ...r, ...patch } as Base) : r)) }) as DB); }
  system<T extends TableName>(table: T, id: string, patch: Partial<Rows[T]>, summary?: string) { this.soft.add(id); return this.update(table, id, patch, 'update', summary); }
  systemInsert<T extends TableName>(table: T, data: NewRow<T>, summary?: string) { const r = this.insert(table, data, summary); this.soft.add((r as Base).id); const e = this.journal.find((j) => j.id === (r as Base).id && j.kind === 'insert'); if (e) e.soft = true; return r; }
  syncNotifications(list: Omit<Rows['notifications'], keyof Base | 'read_by'>[]) {
    const old = new Map(this._db.notifications.map((n) => [n.key, n]));
    const now = isoNow();
    const next = list.map((l) => {
      const o = old.get(l.key);
      return o ? { ...o, ...l, updated_at: o.updated_at } : ({ id: uid(), created_at: now, updated_at: now, created_by: 'system', read_by: [], ...l } as Rows['notifications']);
    });
    const sig = (a: Rows['notifications'][]) => JSON.stringify(a.map((n) => [n.key, n.title, n.body, n.severity, n.read_by]).sort());
    if (sig(next) === sig(this._db.notifications)) return;
    this.set((d) => ({ ...d, notifications: next }));
  }
  markRead(ids: string[]) {
    const uidv = this.user?.id; if (!uidv) return;
    this.set((d) => ({ ...d, notifications: d.notifications.map((n) => (ids.includes(n.id) && !n.read_by.includes(uidv) ? { ...n, read_by: [...n.read_by, uidv] } : n)) }));
  }

  /** Run edits with a recorded reason (stored on every audit entry written inside `fn`). */
  withReason<T>(reason: string, fn: () => T): T {
    if (!reason.trim()) throw new RuleError('A reason is required for this change.');
    this._reason = reason.trim();
    try { return fn(); } finally { this._reason = null; }
  }
  /** Batch several mutations into a single emit (still audited individually). */
  batch(fn: () => void) { fn(); }

  reset() {
    if (CLOUD) throw new RuleError('Resetting is only available in demo mode.');
    this._db = seedDB();
    this.sessionUser = null;
    try { localStorage.removeItem(SESSION); } catch { /* noop */ }
    this.emit();
  }
}

function describe(r: unknown): string {
  const o = r as Record<string, unknown>;
  return String(o.number ?? o.name ?? o.full_name ?? o.code ?? o.label ?? o.title ?? o.summary ?? String(o.id ?? '').slice(0, 8));
}
function pickChanged(o: Record<string, unknown>, patch: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) out[k] = typeof o[k] === 'string' && (o[k] as string).startsWith('data:') ? '[file]' : o[k];
  return out;
}

export const store = new Store();
export const useBoot = () => useSyncExternalStore(store.subscribe, store.getBoot);
export const useDB = (): DB => useSyncExternalStore(store.subscribe, store.getDB);
export function useAuth() {
  const db = useDB();
  const user = db.users.find((u) => u.id === (store as unknown as { sessionUser: string | null }).sessionUser && u.active && !u.deleted_at) ?? null;
  const perms = user ? permsFor(user.role, db.settings.access) : new Set<string>();
  const employee = user?.employee_id ? db.employees.find((e) => e.id === user.employee_id) ?? null : null;
  return { user, perms, can: (p: string) => perms.has(p), any: (ps: string[]) => ps.some((p) => perms.has(p)), employee, db };
}
export const live = <T extends { deleted_at?: string | null }>(a: T[]): T[] => a.filter((x) => !x.deleted_at);
