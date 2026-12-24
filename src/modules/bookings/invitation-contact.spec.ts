import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { BookingStatus, InvitationStatus, Role } from '../../shared/enums';
import { ErrorCodes } from '../../shared/constants';
import { RISK_RATE_LIMITS } from '../../common/rate-limit/risk-rate-limit';
import { InvitationContactController } from './invitation-contact.controller';
import { InvitationContactService } from './invitation-contact.service';

const PHONE = '0901112233';
const TECHNICIAN = { id: 'tech-1', role: Role.TECHNICIAN };

function setup(options: { flag?: string; bookingStatus?: BookingStatus; status?: InvitationStatus; expiresAt?: Date | null; phone?: string | null; auditFails?: boolean } = {}) {
  const booking = { id: 'b-1', customerId: 'c-1', status: options.bookingStatus ?? BookingStatus.MATCHING };
  const invitation = { id: 'i-1', bookingId: 'b-1', technicianId: TECHNICIAN.id, status: options.status ?? InvitationStatus.PENDING,
    expiresAt: options.expiresAt === undefined ? new Date(Date.now() + 60_000) : options.expiresAt };
  const manager = {
    findOneBy: vi.fn(async (_entity: unknown, where: { id: string; technicianId: string }) =>
      where.id === invitation.id && where.technicianId === invitation.technicianId ? invitation : null),
    findOne: vi.fn(async (entity: { name: string }, _query: unknown) =>
      entity.name === 'Booking' ? booking : { id: 'c-1', fullName: 'Khách A', phoneNumber: options.phone === undefined ? PHONE : options.phone }),
  };
  const dataSource = { transaction: vi.fn(async (work: (tx: typeof manager) => unknown) => work(manager)) };
  const audit = { logWithManagerStrict: vi.fn(async (_manager: unknown, _entry: Record<string, unknown>) => { if (options.auditFails) throw new Error(`row ${PHONE}`); }) };
  const messaging = { ensureConversation: vi.fn(async () => ({ id: 'conv-1' })) };
  const config = { getString: async (_key: string, fallback: string) => options.flag ?? fallback };
  const service = new InvitationContactService(dataSource as never, config as never, audit as never, messaging as never);
  return { service, manager, dataSource, audit, messaging };
}
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: { getStatus(): number; getResponse(): { code?: string } }) =>
  ({ status: error.getStatus(), code: error.getResponse().code }));

// PO 24/12/2026 (S5), contract 09B section 6.
describe('contact before accepting an invitation', () => {
  it('returns exactly the name and phone, under the booking lock, and audits without the phone', async () => {
    const { service, manager, audit } = setup({ flag: 'true' });
    expect(await new InvitationContactController(service).contact('i-1', TECHNICIAN)).toEqual({ data: { customerName: 'Khách A', phone: PHONE } });
    expect(manager.findOne.mock.calls[0][1]).toMatchObject({ where: { id: 'b-1' }, lock: { mode: 'pessimistic_write' } });
    // Read before the lock to find the booking, and again under it.
    expect(manager.findOneBy).toHaveBeenCalledTimes(2);
    expect(audit.logWithManagerStrict).toHaveBeenCalledOnce();
    expect(audit.logWithManagerStrict.mock.calls[0][1]).toMatchObject({ actorUserId: 'tech-1', action: 'INVITATION_CONTACT_VIEW', resourceId: 'i-1', after: { hasPhone: true } });
    expect(JSON.stringify(audit.logWithManagerStrict.mock.calls[0][1])).not.toContain(PHONE);
    expect(await setup({ flag: 'true', phone: null }).service.contact('i-1', TECHNICIAN)).toEqual({ customerName: 'Khách A', phone: null });
  });

  it('opens the booking thread with this technician and audits it', async () => {
    const { service, messaging, audit } = setup({ flag: 'true' });
    expect(await new InvitationContactController(service).conversation('i-1', TECHNICIAN)).toEqual({ data: { conversationId: 'conv-1' } });
    expect(messaging.ensureConversation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'b-1' }), 'tech-1');
    expect(audit.logWithManagerStrict.mock.calls[0][1]).toMatchObject({ action: 'INVITATION_CONVERSATION_OPEN', after: { conversationId: 'conv-1' } });
  });

  it('refuses with the flag missing or off, before reading anything', async () => {
    for (const flag of [undefined, 'false', '1', 'TRUE']) {
      const { service, dataSource } = setup({ flag });
      expect(await codeOf(service.contact('i-1', TECHNICIAN))).toEqual({ status: 403, code: ErrorCodes.RBAC_FORBIDDEN });
      expect(await codeOf(service.conversation('i-1', TECHNICIAN))).toMatchObject({ status: 403 });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    }
  });

  it('refuses anyone but the invited technician', async () => {
    for (const actor of [{ id: 'tech-2', role: Role.TECHNICIAN }, { id: 'tech-1', role: Role.CUSTOMER }, { id: 'sm', role: Role.SERVICE_MANAGER }, { id: 'ad', role: Role.ADMIN }]) {
      const { service, audit, messaging } = setup({ flag: 'true' });
      expect(await codeOf(service.contact('i-1', actor))).toMatchObject({ status: 403 });
      expect(await codeOf(service.conversation('i-1', actor))).toMatchObject({ status: 403 });
      expect(audit.logWithManagerStrict).not.toHaveBeenCalled();
      expect(messaging.ensureConversation).not.toHaveBeenCalled();
    }
  });

  it('refuses an invitation that is no longer live', async () => {
    const taken = { status: 409, code: ErrorCodes.INVITATION_ALREADY_TAKEN }, expired = { status: 409, code: ErrorCodes.INVITATION_EXPIRED };
    const cases: [Parameters<typeof setup>[0], object][] = [
      ...[InvitationStatus.STANDBY, InvitationStatus.DECLINED, InvitationStatus.EXPIRED, InvitationStatus.CANCELLED, InvitationStatus.ACCEPTED].map((status) => [{ status }, taken] as [object, object]),
      [{ bookingStatus: BookingStatus.MATCHED }, taken], [{ expiresAt: new Date(Date.now() - 1) }, expired], [{ expiresAt: null }, expired],
    ];
    for (const [options, answer] of cases) {
      expect(await codeOf(setup({ flag: 'true', ...options }).service.contact('i-1', TECHNICIAN))).toEqual(answer);
      expect(await codeOf(setup({ flag: 'true', ...options }).service.conversation('i-1', TECHNICIAN))).toEqual(answer);
    }
  });

  it('gives nothing back when the audit cannot be written', async () => {
    const failure = await setup({ flag: 'true', auditFails: true }).service.contact('i-1', TECHNICIAN).catch((error: { getStatus(): number; getResponse(): unknown }) => error);
    expect((failure as { getStatus(): number }).getStatus()).toBe(503);
    expect(JSON.stringify((failure as { getResponse(): unknown }).getResponse())).not.toContain(PHONE);
  });

  it('is uncached and rate limited on both routes', () => {
    expect(RISK_RATE_LIMITS['invitation-contact']).toEqual({ limit: 20, windowMs: 600_000 });
    for (const route of ['contact', 'conversation'] as const) {
      const handler = InvitationContactController.prototype[route];
      expect(Reflect.getMetadata('__headers__', handler)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
      expect(Reflect.getMetadata('fixhome:risk-limit-bucket', handler)).toBe('invitation-contact');
    }
  });
});
