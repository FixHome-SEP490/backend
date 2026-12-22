import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import { TechnicianCooperationService } from './technician-cooperation.service';
import { COOPERATION_POLICY_VERSION } from './cooperation.types';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const TECH = '11111111-1111-4111-8111-111111111111';
const SM = { id: '22222222-2222-4222-8222-222222222222', role: Role.SERVICE_MANAGER };
const SM2 = { id: '33333333-3333-4333-8333-333333333333', role: Role.SERVICE_MANAGER };

/**
 * In-memory stand-in for the EntityManager: rows per entity name, `where` matched by equality (In() by its value list),
 * and the raw SQL the service runs answered by what it asks for (config, obligations, wallet, receipt sequence).
 */
function harness() {
  const tables: Record<string, Row[]> = {
    User: [{ id: TECH, role: Role.TECHNICIAN, fullName: 'Kỹ thuật viên A' }],
    Wallet: [], TechnicianCooperation: [], TechnicianExitPreview: [], TechnicianExitEpisode: [],
    TechnicianSecurityReserve: [], TechnicianReturnRequest: [], AuditLog: [],
  };
  const state = {
    config: { 'technician.cooperation_exit_enabled': 'on', 'wallet.technician_cooperation_security_reserve_vnd': '0', 'technician.cooperation_reserve_live': 'off' } as Record<string, string>,
    obligations: { activeOrders: 2, activeWarranties: 5, openClaims: 1 },
    obligationFails: false,
    /** V6: per technician and exit cutoff (params[3]); falls back to `obligations`. */
    obligationsFor: null as null | ((technicianId: string, cutoff: Date | null) => { activeOrders: number; activeWarranties: number; openClaims: number }),
    obligationCutoffs: [] as Array<Date | null>,
    pendingWithdrawal: 0, minimum: 200000, seq: 122,
    locks: [] as string[],
  };
  const name = (entity: any) => entity?.name ?? String(entity); // eslint-disable-line @typescript-eslint/no-explicit-any
  const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && '_type' in v) {
      if (v._type === 'in') return (v._value as unknown[]).includes(row[k]);
      if (v._type === 'isNull') return row[k] == null;
    }
    return row[k] === v;
  });
  const manager: Row = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM system_configs WHERE key = ANY')) {
        return Object.entries(state.config).map(([key, value]) => ({ key, value, updatedAt: new Date('2026-12-21T00:00:00Z') }));
      }
      if (sql.includes('"activeOrders"')) {
        if (state.obligationFails) throw new Error('timeout');
        state.obligationCutoffs.push((params[3] as Date | null) ?? null);
        return [{ ...(state.obligationsFor ? state.obligationsFor(params[0] as string, (params[3] as Date | null) ?? null) : state.obligations) }];
      }
      if (sql.includes('FROM technician_exit_episodes') && sql.includes('obligations_cleared_at IS NULL')) {
        const key = (r: Row) => [+new Date(r.confirmedAt), String(r.id)] as const;
        const after = params[0] ? [+new Date(params[0] as Date), String(params[1])] as const : null;
        return tables.TechnicianExitEpisode.filter((r) => r.obligationsClearedAt == null)
          .sort((a, b) => key(a)[0] - key(b)[0] || key(a)[1].localeCompare(key(b)[1]))
          .filter((r) => !after || key(r)[0] > after[0] || (key(r)[0] === after[0] && key(r)[1] > after[1]))
          .slice(0, params[2] as number).map((r) => ({ id: r.id, confirmedAt: r.confirmedAt }));
      }
      if (sql.includes('FROM withdrawal_requests')) return [{ total: state.pendingWithdrawal }];
      if (sql.includes("key = 'wallet.minimum_balance'")) return [{ value: String(state.minimum) }];
      if (sql.includes('technician_exit_receipt_seq')) return [{ seq: String(++state.seq) }];
      if (sql.startsWith('INSERT INTO technician_cooperations')) {
        if (!tables.TechnicianCooperation.some((r) => r.technicianId === params[0])) {
          tables.TechnicianCooperation.push({ technicianId: params[0], state: 'ACTIVE', currentEpisodeId: null, version: 0 });
        }
        return [];
      }
      throw new Error(`unexpected SQL ${sql.slice(0, 60)}`);
    }),
    findOne: vi.fn(async (entity: unknown, opts: Row) => {
      if (opts.lock) state.locks.push(name(entity));
      const rows = tables[name(entity)].filter((r) => matches(r, opts.where));
      if (opts.order?.createdAt === 'DESC') rows.sort((a, b) => +b.createdAt - +a.createdAt);
      return rows[0] ? { ...rows[0] } : null;
    }),
    findOneBy: vi.fn(async (entity: unknown, where: Row) => {
      const row = tables[name(entity)].find((r) => matches(r, where));
      return row ? { ...row } : null;
    }),
    find: vi.fn(async (entity: unknown, opts: Row = {}) => tables[name(entity)].filter((r) => matches(r, opts.where)).map((r) => ({ ...r }))),
    create: (_entity: unknown, data: Row) => ({ ...data }),
    save: vi.fn(async (entity: unknown, data: Row) => {
      const row = { id: data.id ?? randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
      tables[name(entity)].push(row);
      return { ...row };
    }),
    update: vi.fn(async (entity: unknown, where: Row, patch: Row) => {
      let affected = 0;
      for (const row of tables[name(entity)].filter((r) => matches(r, where))) { Object.assign(row, patch); affected += 1; }
      return { affected };
    }),
    insert: vi.fn(async (entity: unknown, data: Row) => { tables[name(entity)].push({ ...data }); }),
  };
  const dataSource: Row = { manager, transaction: vi.fn(async (fn: (m: Row) => unknown) => fn(manager)), query: manager.query };
  const audit = { logWithManagerStrict: vi.fn(async (_m: unknown, entry: Row) => { tables.AuditLog.push(entry); }) };
  const notifications = { createNotification: vi.fn(async () => ({})) };
  const service = new TechnicianCooperationService(dataSource as never, audit as never, notifications as never);
  return { service, tables, state, audit, notifications, manager };
}

async function exit(h: ReturnType<typeof harness>, requestId = randomUUID()) {
  const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
  return h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId });
}

describe('V3 C technician cooperation: exit', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('is closed while technician.cooperation_exit_enabled is off, but reading still works', async () => {
    h.state.config['technician.cooperation_exit_enabled'] = 'off';
    await expect(h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' })).rejects.toMatchObject({ response: { code: 'COOPERATION_EXIT_DISABLED' } });
    await expect(h.service.getMine(TECH)).resolves.toMatchObject({ state: 'ACTIVE', exitEnabled: false, canStartExit: false, currentReceipt: null });
  });

  it('previews without any effect, then confirms with a receipt; the reserve is display only (off, amount 0)', async () => {
    const preview = await h.service.preview(TECH, { reasonCode: 'OTHER', reasonText: '  Về quê chăm con  ' });
    expect(preview).toMatchObject({ policyVersion: COOPERATION_POLICY_VERSION, reasonText: 'Về quê chăm con',
      obligations: { activeOrders: 2, activeWarranties: 5, openClaims: 1 }, reserve: { status: 'NOT_APPLIED', amountVnd: 0, live: false } });
    expect(h.tables.TechnicianCooperation).toHaveLength(0);
    const { receipt, replayed } = await h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() });
    expect(replayed).toBe(false);
    expect(receipt).toMatchObject({ receiptNo: `EXIT-${new Date().getUTCFullYear()}-000123`, reasonCode: 'OTHER',
      obligationsAtConfirm: { activeOrders: 2 }, reserve: { state: 'NONE', amountVnd: 0, live: false, quoteStatus: 'NOT_APPLIED' } });
    expect(h.tables.TechnicianCooperation[0]).toMatchObject({ state: 'EXITED', currentEpisodeId: receipt.episodeId, version: 1 });
    expect(h.state.locks.slice(0, 2)).toEqual(['User', 'TechnicianCooperation']);
    expect(h.audit.logWithManagerStrict).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'TECHNICIAN_COOPERATION_EXITED' }));
    await expect(h.service.getMine(TECH)).resolves.toMatchObject({ state: 'EXITED', canStartExit: false, canRequestReturn: true,
      currentReceipt: { episodeId: receipt.episodeId }, currentObligations: { activeOrders: 2 } });
  });

  it('V5: the terms text and its version come from the server; an old version must be read again', async () => {
    expect(COOPERATION_POLICY_VERSION).toBe('cooperation-exit-dev-v1');
    const mine = await h.service.getMine(TECH);
    expect(mine.terms).toMatchObject({ version: 'cooperation-exit-dev-v1', environmentLabel: 'Môi trường kiểm thử' });
    expect(mine.terms.sections.map((s) => s.title)).toEqual(['Ngừng nhận đơn mới', 'Giữ các đơn đã nhận', 'Khoản bảo đảm', 'Xin quay lại']);
    expect(mine.terms.confirmStatement).toBe('Tôi đã đọc điều khoản và hiểu rằng tôi sẽ ngừng nhận đơn mới. Các đơn đã nhận vẫn cần hoàn thành.');
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(preview.terms.version).toBe(preview.policyVersion);
    await expect(h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: '2026-12', requestId: randomUUID() }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE', message: 'Điều khoản đã được cập nhật. Vui lòng đọc lại trước khi xác nhận.' } });
    expect(h.tables.TechnicianExitEpisode).toHaveLength(0);
    const { receipt } = await h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: preview.policyVersion, requestId: randomUUID() });
    expect(receipt.policyVersion).toBe('cooperation-exit-dev-v1');
  });

  it('one requestId is one receipt; reused for something else is refused', async () => {
    const requestId = randomUUID();
    const first = await exit(h, requestId);
    const again = await h.service.confirm(TECH, { previewId: h.tables.TechnicianExitPreview[0].id, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId });
    expect(again).toEqual({ replayed: true, receipt: first.receipt });
    expect(h.tables.TechnicianExitEpisode).toHaveLength(1);
    await expect(h.service.confirm(TECH, { previewId: randomUUID(), acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_COMMAND_REUSED' } });
  });

  it('refuses a stale preview: expired, another policy, or obligations that changed (a job accepted in between)', async () => {
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    const confirm = (over: Row = {}) => h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID(), ...over });
    await expect(confirm({ acceptedPolicyVersion: '2020-01' })).rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE' } });
    h.state.obligations.activeOrders = 3;
    await expect(confirm()).rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE' } });
    h.state.obligations.activeOrders = 2;
    h.tables.TechnicianExitPreview[0].expiresAt = new Date(Date.now() - 1);
    await expect(confirm()).rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE' } });
    expect(h.tables.TechnicianExitEpisode).toHaveLength(0);
    expect(h.tables.TechnicianCooperation[0]?.state ?? 'ACTIVE').toBe('ACTIVE');
  });

  it('never treats an obligation read failure as clear, and a second exit is refused', async () => {
    h.state.obligationFails = true;
    await expect(h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' })).rejects.toThrow('timeout');
    h.state.obligationFails = false;
    await exit(h);
    await expect(h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' })).rejects.toMatchObject({ response: { code: 'COOPERATION_ALREADY_EXITED' } });
  });

  it('live reserve (code behind the flag): enough to spare is HELD, short goes to OWNER_REVIEW and never blocks the exit', async () => {
    h.state.config['technician.cooperation_reserve_live'] = 'on';
    h.state.config['wallet.technician_cooperation_security_reserve_vnd'] = '500000';
    h.tables.Wallet.push({ id: 'wallet-1', technicianId: TECH, balance: '1200000' });
    const held = await exit(h);
    expect(held.receipt.reserve).toMatchObject({ state: 'HELD', amountVnd: 500000, live: true, quoteStatus: 'QUOTED' });
    expect(h.state.locks).toEqual(expect.arrayContaining(['User', 'TechnicianCooperation', 'Wallet']));

    const short = harness();
    Object.assign(short.state.config, h.state.config);
    short.tables.Wallet.push({ id: 'wallet-2', technicianId: TECH, balance: '600000' });
    const review = await exit(short);
    expect(review.receipt.reserve).toMatchObject({ state: 'OWNER_REVIEW', amountVnd: 500000 });
    expect(short.tables.TechnicianCooperation[0].state).toBe('EXITED');
  });

  it('only the owner reads a receipt', async () => {
    const { receipt } = await exit(h);
    await expect(h.service.receipt(TECH, receipt.episodeId)).resolves.toMatchObject({ receiptNo: receipt.receiptNo });
    await expect(h.service.receipt(SM.id, receipt.episodeId)).rejects.toThrow('Không tìm thấy biên nhận');
  });
});

describe('V3 C technician cooperation: return', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });
  const ask = (reason = 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId = randomUUID()) =>
    h.service.requestReturn(TECH, { reason, requestId });

  it('needs an exit, allows one open request, and replays the same requestId', async () => {
    await expect(ask()).rejects.toMatchObject({ response: { code: 'COOPERATION_RETURN_OPEN' } });
    await exit(h);
    const requestId = randomUUID();
    const first = await ask(undefined, requestId);
    expect(first).toMatchObject({ replayed: false, request: { status: 'REQUESTED', version: 0 } });
    await expect(ask(undefined, requestId)).resolves.toMatchObject({ replayed: true, request: { id: first.request.id } });
    await expect(ask('Một lý do khác hẳn, đủ dài.', requestId)).rejects.toMatchObject({ response: { code: 'COOPERATION_COMMAND_REUSED' } });
    await expect(ask()).rejects.toMatchObject({ response: { code: 'COOPERATION_RETURN_OPEN' } });
  });

  it('approve ends the exit and makes the technician ACTIVE; the reserve keeps its state; the technician is told', async () => {
    await exit(h);
    const { request } = await ask();
    const decided = await h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 0, commandId: randomUUID() }, SM);
    expect(decided.request).toMatchObject({ status: 'APPROVED', version: 1 });
    expect(h.tables.TechnicianCooperation[0]).toMatchObject({ state: 'ACTIVE', currentEpisodeId: null, version: 2 });
    expect(h.tables.TechnicianExitEpisode[0]).toMatchObject({ endedByReturnRequestId: request.id });
    expect(h.tables.TechnicianExitEpisode[0].endedAt).toBeInstanceOf(Date);
    expect(h.tables.TechnicianSecurityReserve[0].state).toBe('NONE');
    expect(h.notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: TECH, type: 'TECHNICIAN_RETURN_DECIDED' }));
  });

  it('NEEDS_INFO is answered by sending again; a stale version or a decided request is refused; a command replays', async () => {
    await exit(h);
    const { request } = await ask();
    const commandId = randomUUID();
    const needs = await h.service.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId }, SM);
    expect(needs.request.status).toBe('NEEDS_INFO');
    await expect(h.service.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId }, SM))
      .resolves.toMatchObject({ replayed: true });
    await expect(h.service.getMine(TECH)).resolves.toMatchObject({ canRequestReturn: true, returnRequest: { status: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.' } });
    const resent = await ask('Đã bổ sung giấy khám sức khỏe theo yêu cầu.');
    expect(resent.request).toMatchObject({ id: request.id, status: 'REQUESTED', version: 2 });
    await expect(h.service.decide(request.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, SM2))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    await h.service.decide(request.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 2, commandId: randomUUID() }, SM2);
    expect(h.tables.TechnicianCooperation[0].state).toBe('EXITED');
    await expect(h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 3, commandId: randomUUID() }, SM))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    // After a rejection a new request may be sent.
    await expect(ask()).resolves.toMatchObject({ request: { status: 'REQUESTED', version: 0 } });
  });

  it('only a service manager decides', async () => {
    await exit(h);
    const { request } = await ask();
    await expect(h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 0, commandId: randomUUID() }, { id: 'admin', role: Role.ADMIN }))
      .rejects.toThrow('Service manager required');
  });
});

describe('V3 C04 reconcile', () => {
  it('marks an exit clear only when every obligation reads 0, releases a HELD reserve once, and is idempotent', async () => {
    const h = harness();
    h.state.config['technician.cooperation_reserve_live'] = 'on';
    h.state.config['wallet.technician_cooperation_security_reserve_vnd'] = '500000';
    h.tables.Wallet.push({ id: 'wallet-1', technicianId: TECH, balance: '1200000' });
    await exit(h);
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
    h.state.obligations = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    h.state.obligationFails = true;
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
    h.state.obligationFails = false;
    expect(await h.service.reconcile()).toEqual({ cleared: 1, released: 1 });
    expect(h.tables.TechnicianSecurityReserve[0]).toMatchObject({ state: 'RELEASED', releaseReason: 'OBLIGATIONS_CLEARED', version: 1 });
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
  });
});

describe('V6 COOP-02/03 reconcile queue and scope', () => {
  const episode = (h: ReturnType<typeof harness>, i: number, technicianId = `t-${i}`) => {
    const row = { id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, technicianId,
      confirmedAt: new Date(Date.UTC(2026, 11, 1, 0, i)), obligationsClearedAt: null };
    h.tables.TechnicianExitEpisode.push(row);
    return row;
  };

  it('60 exits, the 50 oldest still busy: the newer ready ones are cleared on a later run, each exactly once', async () => {
    const h = harness();
    for (let i = 1; i <= 60; i += 1) episode(h, i);
    // Only exits 51..60 have nothing left.
    h.state.obligationsFor = (technicianId) => Number(technicianId.slice(2)) > 50
      ? { activeOrders: 0, activeWarranties: 0, openClaims: 0 } : { activeOrders: 1, activeWarranties: 0, openClaims: 0 };
    expect(await h.service.reconcile(50)).toEqual({ cleared: 0, released: 0 }); // 1..50, all busy
    expect(await h.service.reconcile(50)).toEqual({ cleared: 10, released: 0 }); // 51..60, then wraps to the oldest
    const cleared = h.tables.TechnicianExitEpisode.filter((r) => r.obligationsClearedAt);
    expect(cleared.map((r) => r.technicianId).sort()).toEqual(Array.from({ length: 10 }, (_, k) => `t-${51 + k}`).sort());
    expect(await h.service.reconcile(50)).toEqual({ cleared: 0, released: 0 });
    expect(h.audit.logWithManagerStrict.mock.calls.filter(([, e]) => e.action === 'TECHNICIAN_EXIT_OBLIGATIONS_CLEARED')).toHaveLength(10);
  });

  it('a failed read keeps the exit pending and the queue moves on', async () => {
    const h = harness();
    for (let i = 1; i <= 3; i += 1) episode(h, i);
    h.state.obligations = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    h.state.obligationFails = true;
    expect(await h.service.reconcile(2)).toEqual({ cleared: 0, released: 0 });
    expect(await h.service.reconcile(2)).toEqual({ cleared: 0, released: 0 });
    expect(h.tables.TechnicianExitEpisode.every((r) => r.obligationsClearedAt == null)).toBe(true);
    h.state.obligationFails = false;
    expect(await h.service.reconcile(2)).toEqual({ cleared: 2, released: 0 });
    expect(await h.service.reconcile(2)).toEqual({ cleared: 1, released: 0 });
  });

  it('each exit is read with its own confirmation as the cutoff; the preview reads everything up to now', async () => {
    const h = harness();
    const e = episode(h, 7, TECH);
    h.state.obligations = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    await h.service.reconcile(50);
    expect(h.state.obligationCutoffs.at(-1)).toEqual(e.confirmedAt);
    await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' }).catch(() => undefined);
    expect(h.state.obligationCutoffs.at(-1)).toBeNull();
  });
});

describe('V3 C manager list', () => {
  it('puts paging in meta (the response envelope keeps only data and meta) and filters safely', async () => {
    const h = harness();
    h.manager.query.mockImplementationOnce(async () => [{ total: 21 }])
      .mockImplementationOnce(async () => [{ technicianId: TECH, reserveAmountVnd: '0', returnVersion: 2, returnStatus: 'REQUESTED' }]);
    const result = await h.service.list({ state: 'EXITED', returnStatus: 'REQUESTED', search: '50%_a', page: 2, limit: 20 });
    expect(result).toEqual({ data: [{ technicianId: TECH, reserveAmountVnd: 0, returnVersion: 2, returnStatus: 'REQUESTED' }],
      meta: { total: 21, page: 2, limit: 20, totalPages: 2 } });
    const [sql, params] = h.manager.query.mock.calls[1];
    expect(sql).toContain('e.ended_at IS NULL');
    expect(params).toEqual(['REQUESTED', '%50\\%\\_a%', 20, 20]);
  });
});
