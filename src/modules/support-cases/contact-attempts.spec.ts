import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { ContactAttemptsService, nextCallback } from './contact-attempts.service';

const OWNER = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const NOW = new Date('2026-12-18T10:00:00Z');
const COMMAND = '4f0d9c7b-7b99-4b7d-9b7d-4d4e3e4fb055';
const hours = (h: number) => new Date(NOW.getTime() + h * 3600_000);

type Row = Record<string, unknown>;
function setup(caseOverrides: Row = {}, permitted = true) {
  const supportCase: Row = { id: 'case-1', status: SupportCaseStatus.IN_REVIEW, assignedManagerId: OWNER.id,
    technicianId: 'tech-1', workflowVersion: 3, ...caseOverrides };
  const rows: Row[] = [];
  const writes: string[] = [];
  const manager = {
    findOne: vi.fn(async () => supportCase),
    findOneBy: vi.fn(async (_entity: unknown, where: Row) => rows.find(row => row.commandId === where.commandId) ?? null),
    create: vi.fn((_entity: unknown, values: Row) => values),
    save: vi.fn(async (_entity: unknown, values: Row) => { const row = { id: `attempt-${rows.length + 1}`, ...values }; rows.push(row); writes.push('save'); return row; }),
    update: vi.fn(async () => { writes.push('update'); }),
  };
  const audit = { logWithManagerStrict: vi.fn(async () => { writes.push('audit'); }) };
  const rbac = { hasPermission: vi.fn(async () => permitted) };
  const service = new ContactAttemptsService({ transaction: (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
    audit as never, { get: () => rbac } as never);
  return { service, rows, writes, supportCase, manager };
}

const call = (overrides: Row = {}) => ({ commandId: COMMAND, party: 'customer', outcome: 'NO_ANSWER', ...overrides }) as never;

describe('recording a call (SM R2 C05)', () => {
  it('adds one row and an audit, changes nothing on the case, and replays without writing', async () => {
    const h = setup();
    const first = await h.service.record('case-1', call(), OWNER, NOW);
    expect(first).toMatchObject({ replayed: false, receipt: { kind: 'CONTACT_RECORDED', attemptId: 'attempt-1', caseVersion: 3,
      outcome: 'NO_ANSWER', recordedAt: NOW.toISOString() } });
    expect(h.writes).toEqual(['save', 'audit']);
    expect(h.manager.update).not.toHaveBeenCalled();
    const again = await h.service.record('case-1', call(), OWNER, hours(1));
    expect(again).toEqual({ ...first, replayed: true });
    expect(h.writes).toEqual(['save', 'audit']);
    await expect(h.service.record('case-1', call({ outcome: 'BUSY' }), OWNER, NOW))
      .rejects.toMatchObject({ response: { code: 'SUPPORT_COMMAND_REUSED' } });
  });

  it('takes a callback time only with CALLBACK_REQUESTED, in the future and at most 14 days ahead', async () => {
    for (const [overrides, ok] of [
      [{ outcome: 'CALLBACK_REQUESTED', callbackAt: hours(2).toISOString() }, true],
      [{ outcome: 'CALLBACK_REQUESTED', callbackAt: hours(14 * 24).toISOString() }, true],
      [{ outcome: 'CALLBACK_REQUESTED' }, false],
      [{ outcome: 'CALLBACK_REQUESTED', callbackAt: hours(-1).toISOString() }, false],
      [{ outcome: 'CALLBACK_REQUESTED', callbackAt: hours(14 * 24 + 1).toISOString() }, false],
      [{ outcome: 'REACHED', callbackAt: hours(2).toISOString() }, false],
    ] as const) {
      const h = setup();
      const result = h.service.record('case-1', call(overrides), OWNER, NOW);
      if (ok) await expect(result).resolves.toMatchObject({ replayed: false });
      else { await expect(result).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } }); expect(h.writes).toEqual([]); }
    }
  });

  it('refuses anyone but the owner of an open case, and the technician party without a technician', async () => {
    for (const [h, code] of [
      [setup({ assignedManagerId: 'manager-2' }), 'SUPPORT_CASE_NOT_OWNER'],
      [setup({ status: SupportCaseStatus.RESOLVED }), 'SUPPORT_ACTION_UNAVAILABLE'],
      [setup({ technicianId: null }), 'SUPPORT_ACTION_UNAVAILABLE'],
    ] as const) {
      await expect(h.service.record('case-1', call({ party: 'technician' }), OWNER, NOW)).rejects.toMatchObject({ response: { code } });
      expect(h.writes).toEqual([]);
    }
    await expect(setup({}, false).service.record('case-1', call(), OWNER, NOW)).rejects.toThrow('Service manager case read and write required');
  });
});

describe('the callback reminder', () => {
  const attempt = (party: string, outcome: string, recordedHours: number, callbackHours?: number) =>
    ({ party, outcome, recordedAt: hours(recordedHours), callbackAt: callbackHours == null ? null : hours(callbackHours) }) as never;

  it('follows the latest call of each party and flags it once due, only while the case is open', () => {
    expect(nextCallback([attempt('customer', 'CALLBACK_REQUESTED', -3, 2)], true, NOW))
      .toEqual({ nextCallbackAt: hours(2), callbackOverdue: false });
    expect(nextCallback([attempt('customer', 'CALLBACK_REQUESTED', -3, -1)], true, NOW))
      .toEqual({ nextCallbackAt: hours(-1), callbackOverdue: true });
    // A later call to the same party settles the request; a call to the other party does not.
    expect(nextCallback([attempt('customer', 'CALLBACK_REQUESTED', -3, -1), attempt('customer', 'REACHED', -2)], true, NOW).nextCallbackAt).toBeNull();
    expect(nextCallback([attempt('customer', 'CALLBACK_REQUESTED', -3, 5), attempt('technician', 'CALLBACK_REQUESTED', -2, 3)], true, NOW).nextCallbackAt)
      .toEqual(hours(3));
    expect(nextCallback([attempt('customer', 'CALLBACK_REQUESTED', -3, -1)], false, NOW))
      .toEqual({ nextCallbackAt: null, callbackOverdue: false });
  });
});
