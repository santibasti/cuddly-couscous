import { describe, expect, it, vi } from 'vitest';
import { emptyDB, tablesBehind } from './cloud';

// the database says how many rows each table has; the screen holds fewer jobs
const serverCount: Record<string, number> = { jobs: 5, workflows: 2, variations: 0, quotations: 1, attendance: 0, job_orders: 0, invoices: 0 };
let failCounts = false;
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: null } }) },
    from: (t: string) => ({ select: () => Promise.resolve(failCounts ? { count: null, error: { message: 'timeout' } } : { count: serverCount[t] ?? 0, error: null }) }),
  }),
}));

describe('"did this screen miss any rows?" (counts only)', () => {
  it('names the tables that have more rows on the server than on the screen', async () => {
    failCounts = false;
    const db = emptyDB(); (db as unknown as Record<string, unknown[]>).jobs = Array.from({ length: 4 }, (_, i) => ({ id: `j${i}` })); (db as unknown as Record<string, unknown[]>).workflows = [{ id: 'w1' }, { id: 'w2' }];
    expect(await tablesBehind(db)).toEqual(['jobs', 'quotations']);
  });
  it('says nothing when everything is here, or when the count could not be read', async () => {
    const db = emptyDB(); (db as unknown as Record<string, unknown[]>).jobs = Array.from({ length: 5 }, (_, i) => ({ id: `j${i}` })); (db as unknown as Record<string, unknown[]>).workflows = [{ id: 'w1' }, { id: 'w2' }]; (db as unknown as Record<string, unknown[]>).quotations = [{ id: 'q1' }];
    failCounts = false; expect(await tablesBehind(db)).toEqual([]);
    failCounts = true; expect(await tablesBehind(emptyDB())).toEqual([]);
  });
});
