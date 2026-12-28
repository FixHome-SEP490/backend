import { describe, expect, it } from 'vitest';
import { ageInYearsOnVnToday, formatVnDate, isVnDayKey, vnDayRange, vnParts } from './vn-time';

describe('vn-time', () => {
  it('reads the Vietnam clock from a UTC instant', () => {
    expect(vnParts('2026-09-30T17:30:00Z')).toEqual({
      year: 2026,
      month: 10,
      day: 1,
      hour: 0,
      minute: 30,
      second: 0,
      weekday: 4,
    });
  });

  it('formats the Vietnam date, not the server date, near midnight', () => {
    // 23:59 UTC on 30/09 is already 06:59 on 01/10 in Vietnam.
    expect(formatVnDate('2026-09-30T23:59:00Z')).toBe('01/10/2026');
    // 16:59 UTC is still 23:59 on the same day in Vietnam.
    expect(formatVnDate('2026-09-30T16:59:00Z')).toBe('30/09/2026');
  });

  it('counts age by the birthday in Vietnam', () => {
    // 17:00 UTC on 14/06 is 00:00 on 15/06 in Vietnam: the birthday has come.
    expect(ageInYearsOnVnToday('2008-06-15', new Date('2026-06-14T17:00:00Z'))).toBe(18);
    expect(ageInYearsOnVnToday('2008-06-15', new Date('2026-06-14T16:59:00Z'))).toBe(17);
    expect(ageInYearsOnVnToday('2008-06-15T00:00:00.000Z', new Date('2026-07-01T00:00:00Z'))).toBe(18);
  });

  it('refuses a birth date it cannot read', () => {
    expect(ageInYearsOnVnToday('15/06/2008')).toBeNaN();
  });
});

describe('Vietnam day range for admin lists (PO 23/12/2026)', () => {
  it('turns days into instants: 00:00 in Vietnam, the end day included', () => {
    expect(vnDayRange('2026-12-01', '2026-12-23')).toEqual({
      from: new Date('2026-11-30T17:00:00.000Z'),
      toExclusive: new Date('2026-12-23T17:00:00.000Z'),
    });
    expect(vnDayRange(undefined, '2026-12-23')).toEqual({ toExclusive: new Date('2026-12-23T17:00:00.000Z') });
    expect(vnDayRange()).toEqual({});
  });

  it('refuses a day that does not exist, a wrong format or a reversed range', () => {
    expect(isVnDayKey('2026-02-30')).toBe(false);
    expect(isVnDayKey('2026-2-3')).toBe(false);
    expect(vnDayRange('2026-12-10', '2026-12-01')).toBeNull();
    expect(vnDayRange('2026-02-30')).toBeNull();
    expect(vnDayRange("2026-12-01' OR 1=1")).toBeNull();
  });
});
