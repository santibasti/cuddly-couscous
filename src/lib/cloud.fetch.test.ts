import { describe, expect, it, vi } from 'vitest';
import { emptyDB, fetchLatest, getSyncState, setSyncState } from './cloud';

// a minimal stand-in for the database: every table answers with the rows below; "profiles" can be made to fail
const rows: Record<string, Record<string, unknown>[]> = { jobs: [{ id: 'j1', number: 'JOB-1', status: 'Closed', updated_at: '2026-12-06T02:00:00Z' }], profiles: [] };
let failProfiles = false;
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    rpc: async () => ({ data: { jobs: '2026-12-06T02:00:00Z' }, error: null }),   // "jobs changed"; nothing else did
    auth: { getSession: async () => ({ data: { session: null } }) },
    from: (t: string) => {
      const chain: Record<string, unknown> = {};
      const done = () => (t === 'profiles' && failProfiles ? { data: null, error: { message: 'permission denied for table profiles', code: '42501' } } : { data: rows[t] ?? [], error: null });
      for (const m of ['select', 'gte', 'gt', 'eq', 'order', 'range', 'limit']) chain[m] = () => chain;
      chain.maybeSingle = async () => ({ data: null, error: null });
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(done()).then(ok);
      return chain;
    },
  }),
}));

const startFrom = () => setSyncState({ marks: { jobs: '2026-12-01T00:00:00Z' }, fullAt: Date.now(), settingsAt: '', profilesAt: '', auditAt: '' });

describe('a background check moves its "received up to here" marks only when the whole check succeeded', () => {
  it('a failure in the last step discards the changes AND leaves the marks where they were (so they are asked for again)', async () => {
    startFrom(); failProfiles = true;
    await expect(fetchLatest(emptyDB())).rejects.toThrow();
    expect(getSyncState().marks.jobs).toBe('2026-12-01T00:00:00Z');
  });
  it('a successful check applies the change and then moves the marks', async () => {
    startFrom(); failProfiles = false;
    const db = await fetchLatest(emptyDB());
    expect(db.jobs.map((j) => j.id)).toEqual(['j1']);
    expect(getSyncState().marks.jobs).toBe('2026-12-06T02:00:00Z');
  });
});
