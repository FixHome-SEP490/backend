import { describe, expect, it, vi } from 'vitest';
import { ReputationService } from './reputation.service';
import { DEFAULT_PENALTY_RULES, violationOutcome } from './reputation-rules';
import { ReputationEvent } from './entities/reputation-event.entity';
import { Role } from '../../shared/enums';

// L02 (SM UAT closure 23/12/2026): the cancel preview shows the deduction `penalize` will make, from the same terms.
function harness(points: number | null, replacementReported = false) {
  const saved: Array<Record<string, unknown>> = [];
  const manager = {
    findOne: vi.fn(async () => ({ id: 'u1', reputationPoints: points, bookingSuspendedUntil: null })),
    query: vi.fn(async () => (replacementReported ? [{ '?column?': 1 }] : [])),
    update: vi.fn(async () => undefined),
    insert: vi.fn(async () => undefined),
    create: vi.fn((_entity: unknown, row: Record<string, unknown>) => row),
    save: vi.fn(async (entity: unknown, row: Record<string, unknown>) => { if (entity === ReputationEvent) saved.push(row); return row; }),
  };
  const config = { getInt: vi.fn(async (_key: string, fallback: number) => fallback) };
  const service = new ReputationService({} as never, {} as never, {} as never, config as never);
  return { service, manager, saved, config };
}

describe('violationOutcome', () => {
  it('clamps at zero and names the penalty of the new score', () => {
    expect(violationOutcome(5, 10)).toEqual({ pointsBefore: 5, cost: 10, pointsAfter: 0, delta: -5, penalty: { kind: 'lock' } });
    expect(violationOutcome(75, 10, DEFAULT_PENALTY_RULES)).toMatchObject({ pointsAfter: 65, delta: -10, penalty: { kind: 'suspend', hours: 72 } });
    expect(violationOutcome(100, 10).penalty).toEqual({ kind: 'none' });
  });
});

describe('ReputationService.previewViolation', () => {
  it.each([[100], [75], [41], [12], [5], [null]])('shows exactly what penalize then writes (points %s)', async (points) => {
    const h = harness(points);
    const terms = await h.service.violationTerms();
    const preview = await h.service.previewViolation(h.manager as never, { userId: 'u1', role: Role.CUSTOMER, serviceOrderId: 'o1' }, terms);
    expect(h.manager.update).not.toHaveBeenCalled();
    expect(h.manager.save).not.toHaveBeenCalled();
    expect(h.manager.insert).not.toHaveBeenCalled();
    await h.service.penalize(h.manager as never, { userId: 'u1', role: Role.CUSTOMER, reason: 'x', serviceOrderId: 'o1' }, terms);
    expect(preview?.applies).toBe(true);
    expect(h.saved[0]).toMatchObject({ delta: preview!.outcome!.delta, pointsAfter: preview!.outcome!.pointsAfter });
  });

  it('uses the terms it is given, not a later config read', async () => {
    const h = harness(80);
    const preview = await h.service.previewViolation(h.manager as never, { userId: 'u1', role: Role.CUSTOMER }, { cost: 25, rules: DEFAULT_PENALTY_RULES });
    expect(preview?.outcome).toMatchObject({ cost: 25, pointsBefore: 80, pointsAfter: 55, delta: -25 });
    expect(h.config.getInt).not.toHaveBeenCalled();
    await h.service.penalize(h.manager as never, { userId: 'u1', role: Role.CUSTOMER, reason: 'x' }, { cost: 25, rules: DEFAULT_PENALTY_RULES });
    expect(h.saved[0]).toMatchObject({ delta: -25, pointsAfter: 55 });
    expect(h.config.getInt).not.toHaveBeenCalled();
  });

  it('reports the replacement exemption for a technician, and penalize writes nothing then', async () => {
    const h = harness(90, true);
    const terms = await h.service.violationTerms();
    expect(await h.service.previewViolation(h.manager as never, { userId: 'u1', role: Role.TECHNICIAN, serviceOrderId: 'o1' }, terms))
      .toEqual({ applies: false, exemption: 'TECHNICIAN_REPLACEMENT_REPORTED', outcome: null });
    expect(await h.service.penalize(h.manager as never, { userId: 'u1', role: Role.TECHNICIAN, reason: 'x', serviceOrderId: 'o1' }, terms)).toBeNull();
    expect(h.saved).toEqual([]);
  });

  it('has nothing to show for staff', async () => {
    const h = harness(90);
    expect(await h.service.previewViolation(h.manager as never, { userId: 'u1', role: Role.SERVICE_MANAGER }, await h.service.violationTerms())).toBeNull();
    expect(h.manager.findOne).not.toHaveBeenCalled();
  });
});

describe('ReputationService.penalize notice (L02 review)', () => {
  const notified = (h: ReturnType<typeof harness>) => h.manager.insert.mock.calls
    .map((call) => (call as unknown[])[1] as { message?: string })
    .find((row) => typeof row?.message === 'string')?.message ?? '';

  it('keeps the default wording when the caller names no situation', async () => {
    const h = harness(100);
    await h.service.penalize(h.manager as never, { userId: 'u1', role: Role.CUSTOMER, reason: 'x', serviceOrderId: 'o1' }, { cost: 10, rules: DEFAULT_PENALTY_RULES });
    expect(notified(h)).toBe('Huỷ đơn đã có thợ nhận: trừ 10 điểm, còn 90/100.');
    const t = harness(100);
    await t.service.penalize(t.manager as never, { userId: 'u1', role: Role.TECHNICIAN, reason: 'x', serviceOrderId: 'o1' }, { cost: 10, rules: DEFAULT_PENALTY_RULES });
    expect(notified(t)).toBe('Huỷ đơn đã có khách đặt: trừ 10 điểm, còn 90/100.');
  });

  it('uses the situation the caller names, and the deduction is unchanged', async () => {
    const h = harness(100);
    await h.service.penalize(h.manager as never, { userId: 'u1', role: Role.CUSTOMER, reason: 'x', serviceOrderId: 'o1', notice: 'Huỷ đơn đang chờ thợ thay thế' }, { cost: 10, rules: DEFAULT_PENALTY_RULES });
    expect(notified(h)).toBe('Huỷ đơn đang chờ thợ thay thế: trừ 10 điểm, còn 90/100.');
    expect(h.saved[0]).toMatchObject({ delta: -10, pointsAfter: 90 });
  });
});
