import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { loginAttempts } from '../security/login-attempts';
import { securityMonitor } from '../security/security-monitor';
import { freshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import { ACCOUNT_HELP_CODES, AccountHelpService, personOfCase } from './account-help.service';
import { AccountHelpProfileDto } from './dto/account-help.dto';

vi.mock('../rbac/fresh-account-permissions', () => ({ freshServiceManagerPermissions: vi.fn() }));

const OWNER = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const R1 = '4f0d9c7b-7b99-4b7d-9b7d-4d4e3e4fb055';
const R2 = '4f0d9c7b-7b99-4b7d-9b7d-4d4e3e4fb056';
const REASON = 'Khách báo gõ sai tên khi đăng ký';
type Row = Record<string, any>;

function setup(options: { person?: Row; supportCase?: Row; codes?: string[] | null } = {}) {
  const supportCase = { id: 'case-1', status: SupportCaseStatus.IN_REVIEW, assignedManagerId: OWNER.id, customerId: 'customer-1', technicianId: null,
    createdByUserId: 'customer-1', contactSource: null, ...options.supportCase };
  const person: Row = { id: 'customer-1', role: 'customer', status: 'active', isActive: true, fullName: 'Nguyễn Văn A', email: 'khach@example.com',
    phone: '0901234567', emailVerified: true, phoneVerified: false, hasPassword: true, hasGoogle: false, identity: null, identityVerified: false, ...options.person };
  const audits: Row[] = [];
  const notifications: Row[] = [];
  const tx = {
    findOne: vi.fn(async () => supportCase),
    update: vi.fn(async (_entity: unknown, _where: Row, patch: Row) => { Object.assign(person, patch); }),
    insert: vi.fn(async (_entity: unknown, row: Row) => { notifications.push(row); }),
    query: vi.fn(async (sql: string, params: any[]) => {
      if (sql.includes('FROM audit_logs')) {
        const rows = sql.includes("'requestId'")
          ? audits.filter((row) => (row.actorUserId === params[1] || row.resourceId === params[2]) && row.after.requestId === params[3])
          : audits.filter((row) => row.resourceId === params[1]);
        return [...rows].reverse();
      }
      if (sql.includes('FOR UPDATE')) return [];
      return params[0] === person.id ? [{ ...person }] : [];
    }),
  };
  const audit = { logWithManagerStrict: vi.fn(async (_tx: unknown, entry: Row) => { audits.push({ ...entry, at: new Date(), byName: 'Quản lý Một' }); }) };
  // Like PostgreSQL: a throw takes the audit rows of this transaction back.
  const dataSource = { transaction: async (work: (m: typeof tx) => Promise<unknown>) => {
    const before = audits.length;
    try { return await work(tx); } catch (error) { audits.length = before; throw error; }
  } };
  const auth = { forgotPassword: vi.fn(async () => ({ message: 'ok', otp: '123456' })) };
  const granted = options.codes === undefined ? [...ACCOUNT_HELP_CODES, 'technician:verify'] : options.codes;
  vi.mocked(freshServiceManagerPermissions).mockResolvedValue(granted && new Set(granted));
  return { service: new AccountHelpService(dataSource as never, auth as never, audit as never), tx, auth, audits, notifications, person, supportCase };
}
const code = (value: string) => ({ response: { code: value } });

describe('FH-12 account help on a support case', () => {
  beforeEach(() => { loginAttempts.reset(); });

  it('shows the person masked, how they sign in and what can be done', async () => {
    const h = setup({ person: { hasPassword: false, hasGoogle: true } });
    const view = await h.service.read('case-1', OWNER);
    expect(view).toEqual({
      person: { userId: 'customer-1', role: 'customer', fullName: 'Nguyễn Văn A', emailMasked: 'k***@example.com', phoneMasked: '090••••567', emailVerified: true,
        phoneVerified: false, status: 'active', signInMethods: ['google'], identityStatus: 'none' },
      actions: { passwordReset: { available: true, reason: null, lastRequestedAt: null }, profileUpdate: { available: true, reason: null, fields: ['fullName'] } },
      history: [],
    });
    expect((await setup({ codes: [...ACCOUNT_HELP_CODES] }).service.read('case-1', OWNER)).person.identityStatus).toBeNull();
  });

  it('starts the forgot-password flow for that person once per requestId and never returns a code', async () => {
    const h = setup();
    const first = await h.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, '10.0.0.1');
    expect(first).toEqual({ sentTo: 'k***@example.com', requestedAt: expect.any(String) });
    expect(await h.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, '10.0.0.1')).toEqual(first);
    expect(h.auth.forgotPassword.mock.calls).toEqual([[{ email: 'khach@example.com' }]]);
    expect(JSON.stringify(h.audits)).not.toMatch(/123456|khach@example|0901234567/);
    const view = await h.service.read('case-1', OWNER);
    expect(view.actions.passwordReset.lastRequestedAt).toBe(first.requestedAt);
    expect(view.history).toMatchObject([{ action: 'PASSWORD_RESET_SENT', byName: 'Quản lý Một', summary: 'Đã gửi mã đặt lại mật khẩu tới k***@example.com.' }]);
    await expect(h.service.updateProfile('case-1', { requestId: R1, fullName: 'Tên Khác', reason: REASON }, OWNER)).rejects.toMatchObject(code('SUPPORT_COMMAND_REUSED'));
  });

  it('keeps no trace when the code could not be sent, so the same requestId can be tried again', async () => {
    const h = setup();
    h.auth.forgotPassword.mockRejectedValueOnce(new Error('mail down'));
    await expect(h.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, '10.0.0.2')).rejects.toThrow('mail down');
    expect(h.audits).toEqual([]);
    await h.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, '10.0.0.2');
    expect(h.auth.forgotPassword).toHaveBeenCalledTimes(2);
  });

  it('counts with the public forgot-password limit', async () => {
    const h = setup();
    const locked = vi.spyOn(securityMonitor, 'activeBlock').mockReturnValue({ until: Date.now() + 60_000 } as never);
    try {
      await expect(h.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, '10.0.0.3')).rejects.toMatchObject({ status: 429 });
    } finally { locked.mockRestore(); }
    expect(h.auth.forgotPassword).not.toHaveBeenCalled();
  });

  it('corrects the name once, audits it and tells the person', async () => {
    const h = setup();
    const dto = { requestId: R1, fullName: 'Nguyễn Văn An', reason: REASON };
    const view = await h.service.updateProfile('case-1', dto, OWNER);
    expect(view.person.fullName).toBe('Nguyễn Văn An');
    expect(view.history).toMatchObject([{ action: 'PROFILE_UPDATED', summary: `Đã đổi họ tên từ Nguyễn Văn A thành Nguyễn Văn An. Lý do: ${REASON}` }]);
    expect(await h.service.updateProfile('case-1', dto, OWNER)).toEqual(view);
    expect(h.tx.update).toHaveBeenCalledTimes(1);
    expect(h.tx.update.mock.calls[0][2]).toEqual({ fullName: 'Nguyễn Văn An' });
    expect(h.notifications).toMatchObject([{ userId: 'customer-1', referenceType: 'SUPPORT_CASE', referenceId: 'case-1' }]);
    expect(JSON.stringify(h.notifications)).not.toContain(REASON);
    await expect(h.service.updateProfile('case-1', { ...dto, fullName: 'Tên Khác' }, OWNER)).rejects.toMatchObject(code('SUPPORT_COMMAND_REUSED'));
    await expect(h.service.updateProfile('case-1', { ...dto, requestId: R2 }, OWNER)).rejects.toMatchObject(code('VALIDATION_FAILED'));
  });

  it('refuses a name checked against papers, a locked account and a closed case, each with a sentence to show', async () => {
    for (const options of [
      { person: { id: 'tech-1', role: 'technician', identity: 'verified', identityVerified: true }, supportCase: { customerId: null, technicianId: 'tech-1', createdByUserId: 'tech-1' } },
      { person: { status: 'locked' } },
      { supportCase: { status: SupportCaseStatus.RESOLVED } },
    ]) {
      const h = setup(options);
      const { profileUpdate, passwordReset } = (await h.service.read('case-1', OWNER)).actions;
      expect(profileUpdate).toEqual({ available: false, reason: expect.stringMatching(/\p{L}+.*\.$/u), fields: [] });
      expect(passwordReset.available).toBe(options.person?.role === 'technician');
      await expect(h.service.updateProfile('case-1', { requestId: R1, fullName: 'Tên Mới', reason: REASON }, OWNER)).rejects.toMatchObject(code('SUPPORT_ACTION_UNAVAILABLE'));
      expect(h.tx.update).not.toHaveBeenCalled();
    }
  });

  it('is only for the manager in charge with every permission', async () => {
    const other = setup({ supportCase: { assignedManagerId: 'manager-2' } });
    await expect(other.service.read('case-1', OWNER)).rejects.toMatchObject(code('SUPPORT_CASE_NOT_OWNER'));
    await expect(other.service.sendPasswordReset('case-1', { requestId: R1 }, OWNER, 'ip')).rejects.toMatchObject(code('SUPPORT_CASE_NOT_OWNER'));
    expect(other.auth.forgotPassword).not.toHaveBeenCalled();
    for (const missing of ACCOUNT_HELP_CODES) {
      const h = setup({ codes: ACCOUNT_HELP_CODES.filter((item) => item !== missing) });
      await expect(h.service.read('case-1', OWNER)).rejects.toMatchObject(code('RBAC_FORBIDDEN'));
    }
    await expect(setup().service.read('case-1', { ...OWNER, role: Role.ADMIN })).rejects.toMatchObject(code('RBAC_FORBIDDEN'));
  });

  it('helps whoever asked: the opener or caller, else the customer', () => {
    const parties = { customerId: 'c', technicianId: 't', createdByUserId: null, contactSource: null };
    expect(personOfCase(parties)).toBe('c');
    expect(personOfCase({ ...parties, createdByUserId: 't' })).toBe('t');
    expect(personOfCase({ ...parties, createdByUserId: 'm', contactSource: 'technician_call' })).toBe('t');
    expect(personOfCase({ ...parties, customerId: null })).toBe('t');
  });

  it('accepts only a name of 2 to 200 letters and a reason of 10 to 300', async () => {
    const errors = async (body: object) => (await validate(plainToInstance(AccountHelpProfileDto, { requestId: R1, fullName: 'An', reason: REASON, ...body }),
      { whitelist: true, forbidNonWhitelisted: true })).map((error) => error.property);
    expect(await errors({})).toEqual([]);
    expect(await errors({ fullName: 'A' })).toEqual(['fullName']);
    expect(await errors({ fullName: 'a'.repeat(201) })).toEqual(['fullName']);
    expect(await errors({ reason: '  ngắn quá ' })).toEqual(['reason']);
    expect(await errors({ reason: 'x'.repeat(301) })).toEqual(['reason']);
    expect(await errors({ email: 'moi@example.com', role: 'admin' })).toEqual(expect.arrayContaining(['email', 'role']));
  });
});
