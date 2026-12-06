import { describe, expect, it, vi } from 'vitest';
import { CloudError, applyOutbox, diffDB, emptyDB, fromDb, isBusy, isNetworkError, getSyncState, isRuleError, needsFullReload, pageOf, setSyncState, pushChanges, settingsChanged, smallStuffDue, toDb } from './cloud';

const sent: Record<string, unknown>[] = []; const updates: Record<string, unknown>[] = [];
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      update: (row: Record<string, unknown>) => { updates.push(row); return { eq: () => ({ select: async () => ({ data: [{ id: 'x' }], error: null }) }) }; },
      insert: async (row: Record<string, unknown>) => {
        sent.push(row);
        return 'photos' in row ? { error: { message: "Could not find the 'photos' column of 'jobs' in the schema cache", code: 'PGRST204' } } : { error: null };
      },
    }),
  }),
}));

describe('Supabase mapping', () => {
  it('turns database values into the shapes the app uses', () => {
    const r = fromDb({ id: 'a', start_at: '2026-10-07T08:00:00', created_at: '2026-10-05T05:51:00.123+00:00', completed_at: null, shift_start: '08:00:00', date: '2026-10-07', items: [{ at: '2026-10-05T05:51:00+00:00' }], amount: 12.5, period_start: '2026-10-01' }, { start: 'period_start' });
    expect(r).toEqual({ id: 'a', start_at: '2026-10-07T08:00', created_at: '2026-10-05T05:51:00.123Z', shift_start: '08:00', date: '2026-10-07', items: [{ at: '2026-10-05T05:51:00+00:00' }], amount: 12.5, start: '2026-10-01' });
  });
  it('sends fields cleared in the app as null, and renames periods columns', () => {
    expect(toDb({ id: 'a', name: 'x', note: undefined, start: '2026-10-01' }, { id: 'a', name: 'x', note: 'old', start: '2026-10-01' }, { start: 'period_start' })).toEqual({ id: 'a', name: 'x', note: null, period_start: '2026-10-01' });
  });
  it('finds only the rows that were added or changed', () => {
    const a = emptyDB(); a.clients = [{ id: 'c1', name: 'A' }, { id: 'c2', name: 'B' }] as never;
    const b = { ...a, clients: [a.clients[0], { ...a.clients[1], name: 'B2' }, { id: 'c3', name: 'C' }] as never };
    const d = diffDB(a, b);
    expect(d.inserts.map(([t, r]) => [t, r.id])).toEqual([['clients', 'c3']]);
    expect(d.updates.map(([t, r]) => [t, r.id])).toEqual([['clients', 'c2']]);
    expect(diffDB(a, { ...a, clients: [...a.clients] }).updates).toEqual([]);                  // same content → nothing to send
  });
  it('ignores counter-only settings changes and tells rule errors from network errors', () => {
    const a = emptyDB(); const b = { ...a, settings: { ...a.settings, counters: { QT: 5 } } };
    expect(settingsChanged(a, b)).toBe(false);
    expect(settingsChanged(a, { ...a, settings: { ...a.settings, vat_rate: 10 } as never })).toBe(true);
    expect(isRuleError({ code: '23514' })).toBe(true); expect(isRuleError(new TypeError('Failed to fetch'))).toBe(false);
  });
  it('leaves out a column the database no longer has instead of refusing the save', async () => {
    const a = emptyDB(); const b = { ...a, jobs: [{ id: 'j1', number: 'JOB-1', photos: [] }] as never };
    await pushChanges(a, b, new Set());
    expect(sent.map((r) => 'photos' in r)).toEqual([true, false]);       // refused once, then sent without it
    await pushChanges(a, b, new Set());
    expect('photos' in sent[sent.length - 1]).toBe(false);                // remembered for next time
  });
  it('replays every step in order and sends only the columns that changed', async () => {
    updates.length = 0;
    const a = emptyDB(); a.discount_requests = [{ id: 'd1', status: 'Pending Admin Approval', note: 'n', verified_at: 'local' }] as never;
    const b = { ...a, discount_requests: [{ id: 'd1', status: 'Applied', note: 'n', verified_at: 'local' }] as never };
    const j = [
      { t: 'discount_requests', id: 'd1', kind: 'update' as const, before: a.discount_requests[0] as never, row: { id: 'd1', status: 'Approved', note: 'n', verified_at: 'local' } },
      { t: 'discount_requests', id: 'd1', kind: 'update' as const, before: { id: 'd1', status: 'Approved', note: 'n', verified_at: 'local' }, row: b.discount_requests[0] as never },
    ];
    await pushChanges(a, b, new Set(), j);
    expect(updates).toEqual([{ status: 'Approved' }, { status: 'Applied' }]);       // each transition is sent, nothing else is touched
  });
  it('puts changes made offline back on top of fresh server data without losing or repeating anything', () => {
    const server = emptyDB();
    server.clients = [{ id: 'c1', name: 'A', status: 'Active', notes: 'old' }, { id: 'c2', name: 'B', status: 'Active' }, { id: 'c9', name: 'saved already' }] as never;
    server.jobs = [{ id: 'j1', status: 'Confirmed', scope: 'x' }] as never;
    const entries = [
      { t: 'clients', id: 'c3', kind: 'insert' as const, row: { id: 'c3', name: 'New client' } },                                           // made offline, not sent
      { t: 'clients', id: 'c9', kind: 'insert' as const, row: { id: 'c9', name: 'saved already' } },                                         // was sent just before the app closed
      { t: 'clients', id: 'c1', kind: 'update' as const, before: { id: 'c1', name: 'A', status: 'Active', notes: 'old' }, row: { id: 'c1', name: 'A', status: 'Active', notes: 'called' } },
      { t: 'clients', id: 'c2', kind: 'update' as const, before: { id: 'c2', name: 'B', status: 'Active' }, row: { id: 'c2', name: 'B2' } },       // renamed, status cleared
      { t: 'jobs', id: 'j1', kind: 'update' as const, before: { id: 'j1', status: 'Confirmed', scope: 'x' }, row: { id: 'j1', status: 'Dispatched', scope: 'x' } },
      { t: 'clients', id: 'gone', kind: 'update' as const, before: { id: 'gone' }, row: { id: 'gone', name: 'z' } },                          // deleted on the server meanwhile
    ];
    const r = applyOutbox(server, entries);
    expect(r.db.clients.map((c) => c.id)).toEqual(['c1', 'c2', 'c9', 'c3']);
    expect(r.db.clients.find((c) => c.id === 'c1')).toEqual({ id: 'c1', name: 'A', status: 'Active', notes: 'called' });
    expect(r.db.clients.find((c) => c.id === 'c2')).toEqual({ id: 'c2', name: 'B2' });
    expect(r.db.jobs[0].status).toBe('Dispatched');
    expect(r.entries.map((e) => `${e.kind}:${e.id}`)).toEqual(['insert:c3', 'update:c1', 'update:c2', 'update:j1']);   // c9 already saved, "gone" dropped
    expect(server.clients.length).toBe(3);                                                                                // the server copy itself is untouched
  });
});

describe('busy database vs missing table', () => {
  it('retries a pool or schema-cache hiccup and never reads it as an empty table', async () => {
    const { isBusy, isMissingTable } = await import('./cloud');
    expect(isBusy({ message: 'Timed out acquiring connection from connection pool.', code: 'PGRST003' })).toBe(true);
    expect(isBusy({ message: 'Could not query the database for the schema cache. Retrying.', code: 'PGRST002' })).toBe(true);
    expect(isMissingTable({ message: 'Could not query the database for the schema cache. Retrying.', code: 'PGRST002' })).toBe(false);
    expect(isMissingTable({ message: "Could not find the table 'public.announcements' in the schema cache", code: 'PGRST205' })).toBe(true);
    expect(isMissingTable({ message: 'relation "public.x" does not exist', code: '42P01' })).toBe(true);
  });
});

describe('empty date-time values', () => {
  it('saves an empty date-time as nothing instead of an empty string the database rejects', () => {
    expect(toDb({ id: 'x', leave_at: '', hq_at: '2026-10-22T08:00', note: '', start_at: undefined })).toEqual({ id: 'x', leave_at: null, hq_at: '2026-10-22T08:00', note: '' });
  });
});

describe('isUnchanged (skip a table only when it is certainly not newer)', () => {
  it('skips equal or older, fetches newer or doubtful', async () => {
    const { isUnchanged } = await import('./cloud');
    const L = '2026-11-07T01:37:36.123456+00:00';
    expect(isUnchanged(L, L)).toBe(true);
    expect(isUnchanged('2026-11-07T01:37:36.1+00:00', L)).toBe(true);
    expect(isUnchanged('2026-11-07T01:37:36.123457+00:00', L)).toBe(false);
    expect(isUnchanged('2026-11-07T01:37:37+00:00', L)).toBe(false);
    expect(isUnchanged(null, L)).toBe(true);
    expect(isUnchanged(undefined, L)).toBe(false);
    expect(isUnchanged(L, undefined)).toBe(false);
    expect(isUnchanged('garbage', L)).toBe(false);
  });

  it('a database statement timeout is a busy database, never a reason to sign anyone out (Dec 2026: "Could not load quote_images: canceling statement due to statement timeout")', () => {
    const timeout = new CloudError('Could not load quote_images: canceling statement due to statement timeout', '57014');
    expect(isBusy(timeout)).toBe(true);                       // the loader retries it
    expect(isRuleError(timeout)).toBe(true);                  // it has a Postgres code ...
    expect(isNetworkError(timeout)).toBe(true);               // ... but it is transient: the app keeps the session and the saved copy
    expect(isBusy({ message: 'canceling statement due to statement timeout' })).toBe(true);
    // a real refusal still counts as a refusal (so a blocked or removed account is still signed out)
    expect(isNetworkError(new CloudError('permission denied for table clients', '42501'))).toBe(false);
    expect(isNetworkError(new CloudError('new row violates row-level security policy', '42501'))).toBe(false);
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true);
  });
  it('quote_images is read in small pages because each picture lives inside its row; other tables keep 1000', () => {
    expect(pageOf('quote_images')).toBeLessThanOrEqual(20);
    expect(pageOf('clients')).toBe(1000); expect(pageOf('jobs')).toBe(1000);
  });

  it('a failed periodic full reload must not stop the syncing of other people\'s changes (job order status not arriving)', () => {
    const now = 10_000_000; const loaded = now - 90 * 60000;       // the last full load was 90 minutes ago (the periodic reload is hourly): a full reload is due ...
    expect(needsFullReload(false, loaded, 0, now)).toBe(true);
    expect(needsFullReload(false, now - 20 * 60000, 0, now)).toBe(false);          // 20 minutes ago: not due yet (it used to be every 15 minutes)
    expect(needsFullReload(false, loaded, now + 4 * 60000, now)).toBe(false);   // ... but not for a few minutes after it failed: only the changes are fetched
    expect(needsFullReload(false, loaded, now - 1, now)).toBe(true);            // and it is tried again once that pause is over
    expect(needsFullReload(false, now - 60000, 0, now)).toBe(false);            // a recent full load: only the changes
    expect(needsFullReload(true, now - 1000, now + 999999, now)).toBe(true);   // an explicit refresh is always complete
    expect(needsFullReload(false, 0, now + 999999, now)).toBe(true);            // the very first load is always complete
  });

  it('a background check asks for the people list, settings and activity log only when needed (one request instead of four)', () => {
    const now = 5_000_000; const o = { profilesAt: '2026-12-01T00:00:00Z', settingsAt: '2026-12-02T00:00:00Z', slowAt: now - 60000, now };
    const same = { profiles: '2026-12-01T00:00:00Z', settings: '2026-12-02T00:00:00Z' };
    expect(smallStuffDue(same, o)).toBe(false);                                                     // nothing moved, asked a minute ago: skip
    expect(smallStuffDue({ ...same, profiles: '2026-12-03T00:00:00Z' }, o)).toBe(true);             // someone's account changed
    expect(smallStuffDue({ ...same, settings: '2026-12-04T00:00:00Z' }, o)).toBe(true);             // the company settings changed
    expect(smallStuffDue(same, { ...o, slowAt: now - 4 * 60000 })).toBe(true);                      // every few minutes anyway (the activity log has no change mark)
    expect(smallStuffDue(null, o)).toBe(true);                                                      // no change check available: as before
    expect(smallStuffDue(same, { ...o, slowAt: 0 })).toBe(true);                                    // never asked yet
  });

  it('the sync state travels with the saved copy, so opening the app asks only for what changed (it used to reload everything, pictures included, every time the app was opened)', () => {
    setSyncState({ marks: { jobs: '2026-12-06T01:00:00Z', clients: '2026-12-05T10:00:00Z' }, auditAt: '2026-12-06T00:30:00Z', settingsAt: '2026-12-01T00:00:00Z', profilesAt: '2026-12-02T00:00:00Z', fullAt: 1234 });
    const st = getSyncState();
    expect(st.marks).toEqual({ jobs: '2026-12-06T01:00:00Z', clients: '2026-12-05T10:00:00Z' }); expect(st.fullAt).toBe(1234); expect(st.settingsAt).toBe('2026-12-01T00:00:00Z');
    st.marks.jobs = 'changed after the copy was taken';                                            // the copy is a snapshot: later changes to it do not leak into the real state
    expect(getSyncState().marks.jobs).toBe('2026-12-06T01:00:00Z');
    setSyncState(undefined);                                                                       // a saved copy from before this existed (or another person): nothing is remembered ...
    expect(getSyncState()).toEqual({ marks: {}, auditAt: '', settingsAt: '', profilesAt: '', fullAt: 0 });
    expect(needsFullReload(false, getSyncState().fullAt, 0)).toBe(true);                           // ... so the next load is a complete one
  });
});
