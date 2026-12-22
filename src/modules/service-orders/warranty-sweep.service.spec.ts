import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { WarrantyClaimStatus, WarrantyCustomerPrompt, WarrantyStatus, WarrantyVisitStatus } from '../../shared/enums';
import { WarrantySweepService } from './warranty-sweep.service';

const NOW = new Date('2026-11-04T12:00:00.000Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

const claim = (overrides: Record<string, unknown> = {}) => ({
  id: 'claim-1', serviceOrderId: 'order-1', customerId: 'customer-1', technicianId: 'tech-1',
  status: WarrantyClaimStatus.SUBMITTED, customerResponse: null, awaitingPrompt: null, resolutionNotes: null,
  noShowFlaggedAt: null, declineReview: null, lastReminderAt: null, updatedAt: ago(72),
  ...overrides,
});

/** `found` is what the candidate query returns; `locked` is what the row looks like once locked (it may have changed). */
const make = (options: { found?: unknown[]; locked?: unknown; visits?: unknown[]; requests?: unknown[]; items?: unknown[]; config?: Record<string, number> } = {}) => {
  const tx = {
    find: vi.fn(async () => options.items ?? [{ quantity: 1, faultyReceivedQty: 0, faultyStatus: 'awaiting' }]),
    findOne: vi.fn(async () => ('locked' in options ? options.locked : claim())),
    update: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const builder: Record<string, unknown> = {};
  for (const name of ['where', 'andWhere', 'orderBy', 'take']) builder[name] = vi.fn(() => builder);
  builder.getMany = vi.fn(async () => options.found ?? [claim()]);
  const claimRepo = { find: vi.fn(async () => options.found ?? [claim()]), createQueryBuilder: vi.fn(() => builder) };
  const visitRepo = { find: vi.fn(async () => options.visits ?? []) };
  const requestRepo = { find: vi.fn(async () => options.requests ?? []) };
  const dataSource = {
    getRepository: (entity: { name: string }) => (entity.name === 'WarrantyVisit' ? visitRepo : entity.name === 'PartRequest' ? requestRepo : claimRepo),
    transaction: vi.fn(async (cb: any) => cb(tx)),
    query: vi.fn().mockResolvedValue(undefined),
  };
  const config = { getInt: vi.fn(async (key: string, fallback: number) => options.config?.[key] ?? fallback) };
  const notifier = { toUser: vi.fn().mockResolvedValue(undefined), toManagers: vi.fn().mockResolvedValue(undefined) };
  const service = new WarrantySweepService(dataSource as any, config as any, notifier as any);
  return { service, tx, claimRepo, visitRepo, requestRepo, dataSource, config, notifier };
};

describe('technician who never answers', () => {
  it('keeps the technician on the claim, flags the silence for a manager and nudges the technician', async () => {
    const { service, tx, notifier } = make();

    await service.sweepUnresponded(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', {
      declinedByTechnicianId: 'tech-1', declineReasonCode: 'no_response', declineReview: 'pending', declinedAt: NOW,
    });
    expect(notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_REASSIGN_NEEDED', 'order-1', expect.anything());
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_CLAIM_SUBMITTED', 'order-1', expect.anything());
  });

  it('uses the configured window, counting from the reminder when there was one', async () => {
    const { service, claimRepo } = make({ config: { 'warranty.tech_response_hours': 36, 'warranty.tech_remind_hours': 12 } });
    await service.sweepUnresponded(NOW);
    // every window is searched twice: never flagged, and flagged but already judged
    const where = (claimRepo.find.mock.calls as any)[0][0].where;
    const [reminded, never] = [where[0], where[2]];
    expect(reminded.techRemindedAt.value.getTime()).toBe(ago(24).getTime());
    expect(never.updatedAt.value.getTime()).toBe(ago(36).getTime());
  });

  it('waits the rest of the window after the reminder before flagging', async () => {
    const { service, tx } = make({ locked: claim({ techRemindedAt: ago(5) }) });
    await service.sweepUnresponded(NOW);
    expect(tx.update).not.toHaveBeenCalled();
    const due = make({ locked: claim({ techRemindedAt: ago(13) }) });
    await due.service.sweepUnresponded(NOW);
    expect(due.tx.update).toHaveBeenCalled();
  });

  it('leaves a claim that was accepted, reassigned or touched while it waited for the lock', async () => {
    for (const locked of [
      claim({ status: WarrantyClaimStatus.ACCEPTED }),
      claim({ technicianId: null }),
      claim({ declineReview: 'pending' }),
      claim({ updatedAt: ago(1) }),
      claim({ customerSlotRequired: true }),
      null,
    ]) {
      const { service, tx, notifier } = make({ locked });
      await service.sweepUnresponded(NOW);
      expect(tx.update).not.toHaveBeenCalled();
      expect(notifier.toManagers).not.toHaveBeenCalled();
    }
  });
});

describe('technician reminder', () => {
  it('reminds the technician once and records it', async () => {
    const { service, tx, notifier } = make({ locked: claim({ updatedAt: ago(13) }) });
    await service.sweepRemind(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { techRemindedAt: NOW });
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_CLAIM_SUBMITTED', 'order-1', expect.anything());
    expect(notifier.toManagers).not.toHaveBeenCalled();
  });

  it('skips a claim already reminded, being judged, waiting for the customer, moved on or touched meanwhile', async () => {
    for (const locked of [
      claim({ techRemindedAt: ago(1) }), claim({ declineReview: 'pending' }), claim({ customerSlotRequired: true }),
      claim({ status: WarrantyClaimStatus.ACCEPTED }), claim({ updatedAt: ago(1) }), null,
    ]) {
      const { service, tx, notifier } = make({ locked });
      await service.sweepRemind(NOW);
      expect(tx.update).not.toHaveBeenCalled();
      expect(notifier.toUser).not.toHaveBeenCalled();
    }
  });
});

describe('report waiting too long for a manager', () => {
  const pending = (overrides: Record<string, unknown> = {}) => claim({ declineReview: 'pending', declinedAt: ago(20), ...overrides });

  it('reminds the managers once', async () => {
    const { service, tx, notifier } = make({ found: [pending()], locked: pending() });
    await service.sweepReviewOverdue(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
    expect(notifier.toManagers).toHaveBeenCalledTimes(1);
  });

  it('skips one already reminded or judged while it waited for the lock', async () => {
    for (const locked of [pending({ lastReminderAt: ago(1) }), claim({ declineReview: 'valid' }), null]) {
      const { service, tx, notifier } = make({ locked });
      await service.sweepReviewOverdue(NOW);
      expect(tx.update).not.toHaveBeenCalled();
      expect(notifier.toManagers).not.toHaveBeenCalled();
    }
  });
});

describe('claim stuck in re-service', () => {
  const working = (overrides: Record<string, unknown> = {}) => claim({ status: WarrantyClaimStatus.IN_PROGRESS, updatedAt: ago(200), ...overrides });

  it('reminds the managers once', async () => {
    const { service, tx, notifier } = make({ found: [working()], locked: working() });

    await service.sweepStalled(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
    expect(notifier.toManagers).toHaveBeenCalledTimes(1);
  });

  it('skips a claim already reminded, moved on or touched while it waited for the lock', async () => {
    for (const locked of [working({ lastReminderAt: ago(1) }), claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER }), working({ updatedAt: ago(1) }), null]) {
      const { service, tx, notifier } = make({ locked });
      await service.sweepStalled(NOW);
      expect(tx.update).not.toHaveBeenCalled();
      expect(notifier.toManagers).not.toHaveBeenCalled();
    }
  });
});

describe('claim waiting for a technician', () => {
  it('reminds the managers once', async () => {
    const { service, tx, notifier } = make({ found: [claim({ technicianId: null })], locked: claim({ technicianId: null }) });

    await service.sweepUnassigned(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
    expect(notifier.toManagers).toHaveBeenCalledTimes(1);
  });

  it('does not remind again, or for a claim somebody just took', async () => {
    for (const locked of [claim({ technicianId: null, lastReminderAt: ago(1) }), claim({ technicianId: 'tech-3' })]) {
      const { service, tx, notifier } = make({ locked });
      await service.sweepUnassigned(NOW);
      expect(tx.update).not.toHaveBeenCalled();
      expect(notifier.toManagers).not.toHaveBeenCalled();
    }
  });
});

describe('technician who accepted but never showed', () => {
  const visit = (overrides: Record<string, unknown> = {}) => ({
    id: 'visit-1', warrantyClaimId: 'claim-1', technicianId: 'tech-1', status: WarrantyVisitStatus.SCHEDULED,
    createdAt: ago(100), scheduledAt: null, ...overrides,
  });
  const accepted = () => claim({ status: WarrantyClaimStatus.ACCEPTED });

  it('flags the claim for a manager, who decides whether it costs reputation', async () => {
    const { service, tx, notifier } = make({ visits: [visit()], locked: accepted() });

    await service.sweepNoShow(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', {
      noShowFlaggedAt: NOW, declineReview: 'pending', declinedByTechnicianId: 'tech-1', declineReasonCode: 'no_show', declinedAt: NOW,
    });
    expect(notifier.toManagers).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'WARRANTY_NO_SHOW', 'order-1', expect.anything());
  });

  it('waits for the agreed visit time when it is later than the deadline', async () => {
    const { service, tx } = make({ visits: [visit({ scheduledAt: new Date(NOW.getTime() + 3_600_000) })], locked: accepted() });
    await service.sweepNoShow(NOW);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('skips a claim already flagged, already waiting for review, handed to someone else or no longer accepted', async () => {
    for (const locked of [
      claim({ status: WarrantyClaimStatus.ACCEPTED, noShowFlaggedAt: ago(1) }),
      claim({ status: WarrantyClaimStatus.ACCEPTED, declineReview: 'pending' }),
      claim({ status: WarrantyClaimStatus.ACCEPTED, technicianId: 'tech-7' }),
      claim({ status: WarrantyClaimStatus.INSPECTED }),
    ]) {
      const { service, tx } = make({ visits: [visit()], locked });
      await service.sweepNoShow(NOW);
      expect(tx.update).not.toHaveBeenCalled();
    }
  });
});

describe('customer who stays silent', () => {
  const waiting = (prompt: WarrantyCustomerPrompt) => claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, awaitingPrompt: prompt });

  it('accepts the finished work when asked to confirm it, and settles the part request', async () => {
    const { service, tx, notifier } = make({ found: [waiting(WarrantyCustomerPrompt.COMPLETION)], locked: waiting(WarrantyCustomerPrompt.COMPLETION) });

    await service.sweepCustomerSilent(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({
      status: WarrantyClaimStatus.RESOLVED, outcomeCode: 'fixed', awaitingPrompt: null, awaitingSince: null, resolvedAt: NOW,
    }));
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());
  });

  it('accepts a not-covered conclusion by closing the claim as rejected', async () => {
    const { service, tx } = make({ found: [waiting(WarrantyCustomerPrompt.CONCLUSION)], locked: waiting(WarrantyCustomerPrompt.CONCLUSION) });

    await service.sweepCustomerSilent(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({
      status: WarrantyClaimStatus.REJECTED, outcomeCode: 'rejected',
    }));
  });

  it('keeps the manager note and also finds claims from before awaiting_since existed', async () => {
    const { service, tx, claimRepo } = make({
      found: [waiting(WarrantyCustomerPrompt.CONCLUSION)],
      locked: { ...waiting(WarrantyCustomerPrompt.CONCLUSION), resolutionNotes: 'Linh kiện hao mòn tự nhiên.' },
    });

    await service.sweepCustomerSilent(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({ resolutionNotes: 'Linh kiện hao mòn tự nhiên.' }));
    const where = (claimRepo.find.mock.calls as any)[0][0].where;
    expect(where).toHaveLength(3);
  });

  it('closes a claim the customer agreed to but no manager closed, with a neutral message', async () => {
    const agreed = { ...waiting(WarrantyCustomerPrompt.COMPLETION), customerResponse: 'agreed' };
    const { service, tx, notifier } = make({ found: [agreed], locked: agreed });

    await service.sweepCustomerSilent(NOW);

    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({
      status: WarrantyClaimStatus.RESOLVED, outcomeCode: 'fixed', resolutionNotes: 'Tự đóng sau khi khách hàng đồng ý.',
    }));
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), 'Yêu cầu bảo hành đã được đóng.', 'WARRANTY_DECISION_MADE', 'order-1', expect.anything());
  });

  it('does not close a claim the customer disputed while it waited for the lock', async () => {
    const { service, tx, notifier } = make({
      found: [waiting(WarrantyCustomerPrompt.COMPLETION)],
      locked: { ...waiting(WarrantyCustomerPrompt.COMPLETION), customerResponse: 'disputed' },
    });

    await service.sweepCustomerSilent(NOW);

    expect(tx.update).not.toHaveBeenCalled();
    expect(notifier.toUser).not.toHaveBeenCalled();
  });
});

describe('expired coverage and the whole sweep', () => {
  it('marks only coverage with no open claim as expired', async () => {
    const { service, dataSource } = make();

    await service.sweepExpiredCoverage(NOW);

    const [sql, params] = dataSource.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('NOT EXISTS');
    expect(params).toEqual([WarrantyStatus.EXPIRED, WarrantyStatus.ACTIVE, NOW, expect.arrayContaining(['submitted', 'in_progress', 'disputed'])]);
  });

  it('keeps going when one step fails', async () => {
    const { service, claimRepo, dataSource } = make();
    claimRepo.find.mockRejectedValueOnce(new Error('boom'));

    await service.sweep(NOW);

    expect(dataSource.query).toHaveBeenCalled();
    expect(claimRepo.find.mock.calls.length).toBeGreaterThan(1);
  });
});


describe('customer who has to pick a new session', () => {
  const waiting = (overrides: Record<string, unknown> = {}) => claim({ customerSlotRequired: true, awaitingSince: ago(30), lastReminderAt: null, ...overrides });

  it('is reminded once after a day', async () => {
    const { service, tx, notifier } = make({ found: [waiting()], locked: waiting() });
    await service.sweepCustomerSlot(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_SLOT_REQUIRED', 'order-1', 'claim-1');
  });

  it('is not reminded again before the 72 hour mark', async () => {
    const reminded = waiting({ lastReminderAt: ago(5) });
    const { service, tx, notifier } = make({ found: [reminded], locked: reminded });
    await service.sweepCustomerSlot(NOW);
    expect(tx.update).not.toHaveBeenCalled();
    expect(notifier.toUser).not.toHaveBeenCalled();
  });

  it('is reminded a second time after 72 hours', async () => {
    const late = waiting({ awaitingSince: ago(80), lastReminderAt: ago(50) });
    const { service, tx } = make({ found: [late], locked: late });
    await service.sweepCustomerSlot(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
  });

  it('closes the claim after the configured days and tells both sides', async () => {
    const old = waiting({ awaitingSince: ago(24 * 8) });
    const { service, tx, notifier } = make({ found: [old], locked: old });
    await service.sweepCustomerSlot(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({ status: WarrantyClaimStatus.REJECTED, outcomeCode: 'rejected', customerSlotRequired: false, declineReview: null }));
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', 'claim-1');
    expect(notifier.toUser).toHaveBeenCalledWith('tech-1', expect.any(String), expect.any(String), 'WARRANTY_DECISION_MADE', 'order-1', 'claim-1');
  });

  it('uses the configured number of days', async () => {
    const week = waiting({ awaitingSince: ago(24 * 4) });
    const { service, tx } = make({ found: [week], locked: week, config: { 'warranty.customer_slot_expire_days': 3 } });
    await service.sweepCustomerSlot(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', expect.objectContaining({ status: WarrantyClaimStatus.REJECTED }));
  });
});

describe('customer who has not answered yet', () => {
  it('is warned a day before the claim closes itself, once', async () => {
    const asked = claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, awaitingPrompt: WarrantyCustomerPrompt.COMPLETION, awaitingSince: ago(50), lastReminderAt: null });
    const { service, tx, notifier } = make({ found: [asked], locked: asked });
    await service.sweepCustomerAnswerReminder(NOW);
    expect(tx.update).toHaveBeenCalledWith(expect.anything(), 'claim-1', { lastReminderAt: NOW });
    expect(notifier.toUser).toHaveBeenCalledWith('customer-1', expect.any(String), expect.any(String), 'WARRANTY_CUSTOMER_RESPONSE_NEEDED', 'order-1', 'claim-1');

    const already = { ...asked, lastReminderAt: ago(2) };
    const again = make({ found: [already], locked: already });
    await again.service.sweepCustomerAnswerReminder(NOW);
    expect(again.tx.update).not.toHaveBeenCalled();
  });
});
