import { describe, expect, it } from 'vitest';
import { stageOf } from './todaystage';
import type { Job, JobWorkflow } from './types';

const job = { start_at: '2026-12-19T08:00', end_at: '2026-12-19T17:00' } as Job;
const wf = (p: Partial<JobWorkflow>) => ({ disp_at: '2026-12-19T07:10', arr_at: '2026-12-19T09:43', start_at: '2026-12-19T11:23', ...p }) as JobWorkflow;
const NOW = '2026-12-19T15:49';

describe('Happening Today: the stage of a job', () => {
  it('work finished but the client has not signed: "finished"', () => {
    expect(stageOf(job, wf({ finish_at: '2026-12-19T11:23' }), NOW)).toBe('finished');
  });
  it('the client signed the handover but Close-Out was not pressed: "handover" (close-out pending), never "back at HQ"', () => {
    expect(stageOf(job, wf({ finish_at: '2026-12-19T11:23', rep_at: '2026-12-19T12:45' }), NOW)).toBe('handover');
  });
  it('Close-Out pressed: left site, then back at HQ', () => {
    expect(stageOf(job, wf({ finish_at: '2026-12-19T11:23', rep_at: '2026-12-19T12:45', leave_at: '2026-12-19T13:00' }), NOW)).toBe('left');
    expect(stageOf(job, wf({ finish_at: '2026-12-19T11:23', rep_at: '2026-12-19T12:45', leave_at: '2026-12-19T13:00', hqa_at: '2026-12-19T14:30' }), NOW)).toBe('back');
  });
});
