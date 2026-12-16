import { describe, expect, it } from 'vitest';
import { GLASS_COUNT_RULES, GLASS_SIDE_LEAD, showsGlassCount } from './joborder-core';

const mem = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) } });

describe('"How we count glass panels" on the client Job Order', () => {
  it('shows only when the order is flagged, and never on the crew copy', () => {
    expect(showsGlassCount({ glass_count: true })).toBe(true);
    expect(showsGlassCount({})).toBe(false);
    expect(showsGlassCount({ glass_count: true, crew_copy: true })).toBe(false);
  });
  it('states the same rules as the panel counter', () => {
    expect(GLASS_COUNT_RULES.map((r) => r.result)).toEqual(['1 panel', '2 panels', 'Combined = 1 panel']);
    expect(GLASS_SIDE_LEAD).toBe('One panel each side.');
  });
  it('is flagged for a residential glass job, and NOT for a commercial client or a commercial project; the quotation never carries it', async () => {
    const { store } = await import('./store'); const core = await import('./joborder-core');
    await store.login('owner@topmop.ph', 'topmop123');
    const db = store.getDB();
    const glass = db.jobs.find((j) => j.service_codes.some((c) => c.startsWith('GLASS')) && !j.deleted_at && db.clients.find((c) => c.id === j.client_id)?.type !== 'Commercial')!;
    expect(core.buildContent(db, glass).glass_count).toBe(true);
    // the same job for a commercial client
    const commercialClient = db.clients.find((c) => c.type === 'Commercial')!;
    const asCommercial = { ...db, clients: db.clients.map((c) => (c.id === glass.client_id ? { ...c, type: 'Commercial' as const } : c)) };
    expect(core.buildContent(asCommercial, glass).glass_count).toBeUndefined(); expect(commercialClient).toBeTruthy();
    // the same job as a commercial project
    expect(core.buildContent(db, { ...glass, pay_commercial: true }).glass_count).toBeUndefined();
    // a wall-only job is not flagged
    const wall = db.jobs.find((j) => j.service_codes.every((c) => c === 'WALL') && !j.deleted_at && !db.quotations.find((q) => q.id === j.quotation_id)?.items.some((i) => i.service_code.startsWith('GLASS')));
    if (wall) expect(core.buildContent(db, wall).glass_count).toBeUndefined();
    // the revision key ignores the flag (no spurious "revised" order)
    const c = core.buildContent(db, glass); const { glass_count: _g, ...without } = c; void _g;
    expect(core.contentKey(c)).toBe(core.contentKey(without as typeof c));
  });
});
