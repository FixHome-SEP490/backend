import { afterEach, describe, expect, it, vi } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { assertDeclaration, assertExperience, birthDate, experienceLevel, maxExperienceYears, TECHNICIAN_DECLARATION_VERSION } from './technician-declaration';
import { initialRating } from './initial-rating';
import { displayRating } from './technician-earnings';
import { SavePersonalInfoDto, SaveSkillsDto, TechnicianDeclarationDto } from './dto/onboarding.dto';

afterEach(() => vi.useRealTimers());
describe('CCCD experience limits', () => {
  it.each([['2008-06-15', 3], ['2004-06-15', 7], ['1996-06-15', 15]])('calculates the Vietnam birthday limit for %s', (dob, max) => {
    expect(maxExperienceYears(dob, new Date('2026-06-14T17:00:00Z'))).toBe(max);
    expect(maxExperienceYears(dob, new Date('2026-06-14T16:59:59Z'))).toBe(max === 3 ? null : max - 1);
  });
  it.each(['2004-02-30', '2003-02-29', '2004-13-01', '', undefined, null, '2030-01-01', '2004-01-01T12:00:00Z'])('rejects invalid/missing/future date %s', (dob) => {
    expect(maxExperienceYears(dob, new Date('2026-06-15T00:00:00Z'))).toBeNull();
  });
  it('accepts real leap dates and never normalizes impossible dates', () => {
    expect(birthDate('2004-02-29')).toBe('2004-02-29');
    expect(birthDate('2004-02-30')).toBeNull();
  });
  it.each([8, 40, -1, 0.5, NaN, Infinity])('rejects %s years for a 22-year-old', (years) => {
    vi.useFakeTimers().setSystemTime(new Date('2026-06-15T00:00:00Z'));
    expect(() => assertExperience(years, '2004-06-15')).toThrow();
  });
  it('allows zero and seven whole years at 22', () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-06-15T00:00:00Z'));
    expect(() => assertExperience(0, '2004-06-15')).not.toThrow();
    expect(() => assertExperience(7, '2004-06-15')).not.toThrow();
  });
  it.each([[0, 'Cơ bản'], [1, 'Có kinh nghiệm'], [2, 'Có kinh nghiệm'], [3, 'Giàu kinh nghiệm'], [6, 'Giàu kinh nghiệm'], [7, 'Kinh nghiệm lâu năm']])('derives %s years without a skill enum', (years, label) => {
    expect(experienceLevel(Number(years))).toBe(label);
  });
});

describe('declaration contract', () => {
  it.each([undefined, {}, { declarationAccepted: false, declarationVersion: TECHNICIAN_DECLARATION_VERSION }, { declarationAccepted: true, declarationVersion: 'old' }])('refuses missing/false/stale acceptance', (dto) => {
    expect(() => assertDeclaration(dto)).toThrow();
  });
  it('accepts only explicit current consent', () => expect(() => assertDeclaration({ declarationAccepted: true, declarationVersion: TECHNICIAN_DECLARATION_VERSION })).not.toThrow());
  it('HTTP DTO rejects omitted consent and does not allow a DOB on skills', async () => {
    expect((await validate(plainToInstance(TechnicianDeclarationDto, {}))).length).toBeGreaterThan(0);
    const errors = await validate(plainToInstance(SaveSkillsDto, {
      serviceIds: ['11111111-1111-4111-8111-111111111111'], yearsExperience: 7, dateOfBirth: '1980-01-01',
    }), { whitelist: true, forbidNonWhitelisted: true });
    expect(errors.some((e) => e.property === 'dateOfBirth')).toBe(true);
    expect((await validate(plainToInstance(SavePersonalInfoDto, {}))).some((e) => e.property === 'declarationAccepted')).toBe(true);
  });
});

describe('initial rating is presentation only', () => {
  const active = { isActive: true, status: 'active' };
  const approved = { ratingCount: 0, verificationStatus: 'verified', onboardingStatus: 'approved' };
  it('shows 5 only after final approval on an active account, with no reviews', () => {
    expect(initialRating(approved, active)).toBe(5);
    expect(initialRating({ ...approved, onboardingStatus: 'submitted' }, active)).toBeNull();
    expect(initialRating({ ...approved, verificationStatus: 'pending' }, active)).toBeNull();
    expect(initialRating(approved, { ...active, isActive: false })).toBeNull();
    expect(initialRating(approved)).toBeNull();
  });
  it('never contributes to ranking or real average; the first review replaces it', () => {
    expect(displayRating(0, 0)).toBeNull();
    expect(initialRating({ ...approved, ratingCount: 1 }, active)).toBeNull();
    expect(displayRating(4, 1)).toBe(4);
    expect(displayRating(4.5, 2)).toBe(4.5);
    expect(displayRating(4, 3)).toBe(4);
    expect(approved.ratingCount).toBe(0);
  });
});
