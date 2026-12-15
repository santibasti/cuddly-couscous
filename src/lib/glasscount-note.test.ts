import { describe, expect, it } from 'vitest';
import { GLASS_COUNT_RULES, GLASS_SIDE_LEAD, showsGlassCount } from './joborder-core';

describe('"How we count glass panels" on the client Job Order', () => {
  it('shows for window / glass cleaning, never on the crew copy or for other services', () => {
    expect(showsGlassCount({ service_types: ['Exterior Glass / Window Cleaning'] })).toBe(true);
    expect(showsGlassCount({ service_types: ['Wall Cleaning', 'Interior Glass'] })).toBe(true);
    expect(showsGlassCount({ service_types: ['Roof Cleaning'] })).toBe(false);
    expect(showsGlassCount({ service_types: ['Window Cleaning'], crew_copy: true })).toBe(false);
  });
  it('states the same rules as the panel counter', () => {
    expect(GLASS_COUNT_RULES.map((r) => r.result)).toEqual(['1 panel', '2 panels', 'Combined = 1 panel']);
    expect(GLASS_SIDE_LEAD).toBe('One panel each side.');
  });
});
