import { describe, expect, it } from 'vitest';
import { mergeJobEdit } from './actions';

// the job as the form was opened (Dispatched), as it is now (closed out and Closed), and what the form holds when Save is pressed
const opened = { id: 'j1', status: 'Dispatched', crew_ids: ['a', 'b'], materials: [{ item_id: 'm1', used_qty: 0 }], vehicle_id: 'v1', scope: 'Glass' };
const now = { ...opened, status: 'Closed', materials: [{ item_id: 'm1', used_qty: 3 }] };

describe('saving an edited job', () => {
  it('a stale form never puts the old status or the old materials back (a closed job showed as Dispatched again)', () => {
    const out = mergeJobEdit(now, opened, { ...opened, crew_ids: ['a', 'c'] });   // the person only changed the crew
    expect(out.status).toBe('Closed');
    expect(out.materials).toEqual([{ item_id: 'm1', used_qty: 3 }]);
    expect(out.crew_ids).toEqual(['a', 'c']);                                         // their own change is kept
  });
  it('a status the person really changed on the form is honoured', () => {
    const conf = { ...opened, status: 'Confirmed' };
    expect(mergeJobEdit({ ...conf }, conf, { ...conf, status: 'Cancelled' }).status).toBe('Cancelled');
  });
  it('nothing changed on the form: the job stays exactly as it is now', () => {
    expect(mergeJobEdit(now, opened, { ...opened })).toEqual(now);
  });
  it('changing a field cleared on the form (undefined) still counts as a change', () => {
    const out = mergeJobEdit(now, opened, { ...opened, vehicle_id: undefined } as never);
    expect((out as { vehicle_id?: string }).vehicle_id).toBeUndefined();
  });
});
