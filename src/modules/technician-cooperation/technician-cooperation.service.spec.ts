import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Role, WarrantyStatus } from '../../shared/enums';
import { heldReserveTotal, readObligations } from './cooperation-reads';
import { ServiceManagerTechnicianCooperationController } from './technician-cooperation.controllers';
import { TechnicianCooperationService } from './technician-cooperation.service';
import { COOPERATION_POLICY_VERSION } from './cooperation.types';
import { ReturnRequestDto } from './cooperation.dto';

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
    TechnicianSecurityHold: [], TechnicianSandboxLedgerEntry: [],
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
      if (sql.includes('FROM technician_security_holds h')) {
        // FINAL F11: HELD holds none of whose exits is still pending.
        return tables.TechnicianSecurityHold.filter((h) => h.state === 'HELD' && !tables.TechnicianSecurityReserve
          .some((r) => r.holdId === h.id && tables.TechnicianExitEpisode.some((e) => e.id === r.episodeId && e.obligationsClearedAt == null)))
          .slice(0, params[0] as number).map((h) => ({ id: h.id }));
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
      obligations: { activeOrders: 2, activeWarranties: 5, openClaims: 1 } });
    expect(preview.reserve).toEqual({ status: 'NOT_APPLIED', amountVnd: 0, live: false, sufficient: null, sandbox: false, sharedHold: null });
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

  it('L06 (b): an answer typed while a manager decided is refused (409, nothing written) when the app sends what it showed', async () => {
    await exit(h);
    const { request } = await ask();
    await h.service.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    const shown = await h.service.getMine(TECH);
    const episodeId = shown.currentReceipt!.episodeId;
    expect(shown.returnRequest).toMatchObject({ status: 'NEEDS_INFO', version: 1 });
    // Another manager rejects while the technician is typing the answer.
    await h.service.decide(request.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, SM2);
    const answer = { reason: 'Đã bổ sung giấy khám sức khỏe theo yêu cầu.', requestId: randomUUID(), episodeId, expectedVersion: 1 };
    await expect(h.service.requestReturn(TECH, answer)).rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    expect(h.tables.TechnicianReturnRequest).toHaveLength(1);
    expect(h.tables.TechnicianReturnRequest[0]).toMatchObject({ status: 'REJECTED', version: 2 });
    expect(h.tables.AuditLog.filter((e) => e.action === 'TECHNICIAN_RETURN_REQUESTED')).toHaveLength(1);
    // Another exit, or a version for a request that is not there: refused too.
    await expect(h.service.requestReturn(TECH, { ...answer, requestId: randomUUID(), episodeId: randomUUID(), expectedVersion: 2 }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    // After reloading, the technician asks again knowingly: a new request.
    const again = await h.service.requestReturn(TECH, { ...answer, requestId: randomUUID(), expectedVersion: 2 });
    expect(again.request).toMatchObject({ status: 'REQUESTED', version: 0 });
    expect(again.request.id).not.toBe(request.id);
  });

  it('L06 (b): the right version answers NEEDS_INFO as before; resends replay, and an older app without the fields is unchanged', async () => {
    await exit(h);
    const fresh = randomUUID();
    await expect(h.service.requestReturn(TECH, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: fresh, expectedVersion: 0 }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    const { request } = await ask();
    await h.service.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    const episodeId = (await h.service.getMine(TECH)).currentReceipt!.episodeId;
    const answer = { reason: 'Đã bổ sung giấy khám sức khỏe theo yêu cầu.', requestId: randomUUID(), episodeId, expectedVersion: 1 };
    const sent = await h.service.requestReturn(TECH, answer);
    expect(sent).toMatchObject({ replayed: false, request: { id: request.id, status: 'REQUESTED', version: 2 } });
    // The same command resent (version moved by itself) replays; the same requestId with another version is another command.
    await expect(h.service.requestReturn(TECH, answer)).resolves.toMatchObject({ replayed: true, request: { id: request.id } });
    await expect(h.service.requestReturn(TECH, { ...answer, expectedVersion: 2 })).rejects.toMatchObject({ response: { code: 'COOPERATION_COMMAND_REUSED' } });
    // An older app (no fields) gets the old answers: one open request at a time.
    await expect(ask()).rejects.toMatchObject({ response: { code: 'COOPERATION_RETURN_OPEN' } });
  });

  it('L06 (b) review: a version alone could match another request; the shown request id keeps the answer on it', async () => {
    await exit(h);
    const a = (await ask()).request;
    await h.service.decide(a.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    const episodeId = (await h.service.getMine(TECH)).currentReceipt!.episodeId;
    // The web shows A (NEEDS_INFO, v1). Meanwhile A is rejected, an older app sends B, and B gets NEEDS_INFO: also v1.
    await h.service.decide(a.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, SM2);
    // A was sent well before B (the in-memory store would otherwise tie both on the same millisecond).
    h.tables.TechnicianReturnRequest.find((r) => r.id === a.id)!.createdAt = new Date(Date.now() - 60_000);
    const b = (await ask('Tôi gửi lại yêu cầu từ ứng dụng cũ, đủ dài.')).request;
    await h.service.decide(b.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy tờ mới.', expectedVersion: 0, commandId: randomUUID() }, SM);
    const answerForA = { reason: 'Đã bổ sung giấy khám sức khỏe theo yêu cầu.', requestId: randomUUID(), episodeId, returnRequestId: a.id, expectedVersion: 1 };
    await expect(h.service.requestReturn(TECH, answerForA)).rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    expect(h.tables.TechnicianReturnRequest.find((r) => r.id === b.id)).toMatchObject({ status: 'NEEDS_INFO', version: 1 });
    expect(h.tables.AuditLog.filter((e) => e.action === 'TECHNICIAN_RETURN_REQUESTED')).toHaveLength(2);
    // The id with a version from the other request is refused as well; the request really shown is answered.
    await expect(h.service.requestReturn(TECH, { ...answerForA, requestId: randomUUID(), returnRequestId: b.id, expectedVersion: 2 }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    const answerForB = { ...answerForA, requestId: randomUUID(), returnRequestId: b.id, expectedVersion: 1 };
    await expect(h.service.requestReturn(TECH, answerForB)).resolves.toMatchObject({ replayed: false, request: { id: b.id, status: 'REQUESTED', version: 2 } });
    // The id is part of the command: resent, it replays; the same requestId naming another request is another command.
    await expect(h.service.requestReturn(TECH, answerForB)).resolves.toMatchObject({ replayed: true });
    await expect(h.service.requestReturn(TECH, { ...answerForB, returnRequestId: a.id })).rejects.toMatchObject({ response: { code: 'COOPERATION_COMMAND_REUSED' } });
  });

  it('L06 (b) review: an exit approved while the technician typed is a 409 for a guarded call; an older app keeps its answer', async () => {
    await exit(h);
    const { request } = await ask();
    await h.service.decide(request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    const episodeId = (await h.service.getMine(TECH)).currentReceipt!.episodeId;
    await h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 1, commandId: randomUUID() }, SM2);
    expect(h.tables.TechnicianCooperation[0]).toMatchObject({ state: 'ACTIVE', currentEpisodeId: null });
    const answer = { reason: 'Đã bổ sung giấy khám sức khỏe theo yêu cầu.', requestId: randomUUID(), episodeId, returnRequestId: request.id, expectedVersion: 1 };
    await expect(h.service.requestReturn(TECH, answer)).rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    for (const only of [{ episodeId }, { expectedVersion: 1 }, { returnRequestId: request.id }]) {
      await expect(h.service.requestReturn(TECH, { reason: answer.reason, requestId: randomUUID(), ...only }))
        .rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    }
    await expect(ask('Đã bổ sung giấy khám sức khỏe theo yêu cầu.')).rejects.toMatchObject({ response: { code: 'COOPERATION_RETURN_OPEN' } });
    expect(h.tables.TechnicianReturnRequest).toHaveLength(1);
    expect(h.tables.TechnicianReturnRequest[0]).toMatchObject({ status: 'APPROVED', version: 2 });
  });

  it('review L06-1: episodeId alone means no request was shown, so an open request is never reopened or overwritten', async () => {
    await exit(h);
    const episodeId = (await h.service.getMine(TECH)).currentReceipt!.episodeId;
    // Nothing yet: the first request of the exit goes through with episodeId only.
    const first = await h.service.requestReturn(TECH, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID(), episodeId });
    expect(first).toMatchObject({ replayed: false, request: { status: 'REQUESTED', version: 0 } });
    // Another screen still showing "no request": refused while it is REQUESTED and while it is NEEDS_INFO.
    const stale = () => h.service.requestReturn(TECH, { reason: 'Gửi từ màn hình cũ chưa thấy yêu cầu nào.', requestId: randomUUID(), episodeId });
    await expect(stale()).rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    await h.service.decide(first.request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    await expect(stale()).rejects.toMatchObject({ response: { code: 'COOPERATION_VERSION_CHANGED' } });
    expect(h.tables.TechnicianReturnRequest.find((r) => r.id === first.request.id)).toMatchObject({ status: 'NEEDS_INFO', version: 1 });
    expect(h.tables.AuditLog.filter((e) => e.action === 'TECHNICIAN_RETURN_REQUESTED')).toHaveLength(1);
    // Once it is rejected nothing is open: a new request with episodeId only is fine.
    await h.service.decide(first.request.id, { decision: 'REJECT', publicNote: 'Chưa đạt yêu cầu.', expectedVersion: 1, commandId: randomUUID() }, SM2);
    await expect(h.service.requestReturn(TECH, { reason: 'Tôi gửi lại yêu cầu mới sau khi bị từ chối.', requestId: randomUUID(), episodeId }))
      .resolves.toMatchObject({ replayed: false, request: { status: 'REQUESTED', version: 0 } });
  });

  it('L06 (b) review: null guards count as not sent, so they never turn into a permanent 409', async () => {
    await exit(h);
    const requestId = randomUUID();
    const reason = 'Tôi đã sắp xếp được thời gian, muốn quay lại.';
    const sent = await h.service.requestReturn(TECH, { reason, requestId, episodeId: null, expectedVersion: null, returnRequestId: null });
    expect(sent).toMatchObject({ replayed: false, request: { status: 'REQUESTED', version: 0 } });
    // Same command as an older app without the fields: it replays.
    await expect(h.service.requestReturn(TECH, { reason, requestId })).resolves.toMatchObject({ replayed: true, request: { id: sent.request.id } });
    await h.service.decide(sent.request.id, { decision: 'NEEDS_INFO', publicNote: 'Cần bổ sung giấy khám sức khỏe.', expectedVersion: 0, commandId: randomUUID() }, SM);
    await expect(h.service.requestReturn(TECH, { reason: 'Đã bổ sung giấy khám sức khỏe theo yêu cầu.', requestId: randomUUID(), episodeId: null, expectedVersion: null, returnRequestId: null }))
      .resolves.toMatchObject({ replayed: false, request: { id: sent.request.id, status: 'REQUESTED', version: 2 } });
  });

  it('L06 (b) review: the body lets null guards through (handled as not sent) and refuses a malformed request id', async () => {
    const options = { whitelist: true, forbidNonWhitelisted: true };
    const base = { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() };
    expect(await validate(plainToInstance(ReturnRequestDto, { ...base, episodeId: null, expectedVersion: null, returnRequestId: null }), options)).toHaveLength(0);
    expect(await validate(plainToInstance(ReturnRequestDto, { ...base, returnRequestId: randomUUID(), expectedVersion: 1 }), options)).toHaveLength(0);
    expect(await validate(plainToInstance(ReturnRequestDto, { ...base, returnRequestId: 'not-a-uuid' }), options)).not.toHaveLength(0);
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

  it('FH-10: the cards use the list\'s own source; a group leaves out only its own filter', async () => {
    const h = harness();
    h.manager.query.mockImplementationOnce(async () => [{ all: 3, EXITED: 2, RETURNED: 1 }]).mockImplementationOnce(async () => [{ all: 2, NONE: 1, REQUESTED: 1 }]);
    expect(await h.service.counts({ state: 'EXITED', returnStatus: 'REQUESTED' })).toEqual({ data: { state: { all: 3, EXITED: 2, RETURNED: 1 },
      returnStatus: { all: 2, NONE: 1, REQUESTED: 1, NEEDS_INFO: 0, APPROVED: 0, REJECTED: 0 } } });
    const [states, returns] = h.manager.query.mock.calls;
    expect(states[0]).toMatch(/WHERE r\.status = \$1$/);
    expect(states[1]).toEqual(['REQUESTED']);
    expect(returns[0]).toMatch(/WHERE e\.ended_at IS NULL$/);
  });

  it('D4: the search matches the name only; phone and email are for an admin', async () => {
    const sqlFor = async (options?: { contactSearch?: boolean }) => {
      const h = harness();
      h.manager.query.mockImplementationOnce(async () => [{ total: 0 }]).mockImplementationOnce(async () => []);
      await h.service.list({ search: '0901112233' }, options);
      return h.manager.query.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    };
    for (const sql of [await sqlFor(), await sqlFor({ contactSearch: false })]) {
      expect(sql).toContain('u.full_name ILIKE');
      expect(sql).not.toMatch(/u\.(email|phone_number)/);
    }
    expect(await sqlFor({ contactSearch: true })).toMatch(/u\.full_name ILIKE \$1 OR u\.email ILIKE \$1 OR u\.phone_number ILIKE \$1/);
    const list = vi.fn(async () => ({ data: [] }));
    const controller = new ServiceManagerTechnicianCooperationController({ list } as never);
    await controller.list({}, { user: { id: 'sm', role: 'service_manager' } });
    await controller.list({}, { user: { id: 'admin', role: 'admin' } });
    expect(list.mock.calls.map((call: unknown[]) => call[1])).toEqual([{ contactSearch: false }, { contactSearch: true }]);
  });
});

describe('FINAL F11 one security hold per technician on the sandbox ledger (fake money)', () => {
  const FAKE_AMOUNT = '300000'; // test-only fake amount, not a policy value
  const sandbox = (h: ReturnType<typeof harness>, balance = '900000') => {
    h.state.config['technician.cooperation_reserve_sandbox'] = 'on';
    h.state.config['wallet.technician_cooperation_security_reserve_vnd'] = FAKE_AMOUNT;
    h.tables.Wallet.push({ id: 'wallet-1', technicianId: TECH, balance });
  };
  const returnNow = async (h: ReturnType<typeof harness>) => {
    const { request } = await h.service.requestReturn(TECH, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    await h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 0, commandId: randomUUID() }, SM);
  };
  beforeEach(() => { process.env.COOPERATION_RESERVE_SANDBOX = '1'; });
  afterEach(() => { delete process.env.COOPERATION_RESERVE_SANDBOX; });

  it('L06: the preview tells the client the quote is sandbox (fake money) and still hides the balance breakdown', async () => {
    const h = harness();
    sandbox(h);
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(preview.reserve).toEqual({ status: 'QUOTED', amountVnd: 300000, live: false, sufficient: true, sandbox: true, sharedHold: null });
    expect(preview.reserve).not.toHaveProperty('balanceVnd');
    expect(h.tables.TechnicianSecurityHold).toHaveLength(0);
    const { receipt } = await h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() });
    expect(receipt.reserve).toMatchObject({ state: 'HELD', sandbox: true });
  });

  it('holds once on the sandbox ledger, never locks or writes the wallet, and replays the same requestId', async () => {
    const h = harness();
    sandbox(h);
    const requestId = randomUUID();
    const { receipt } = await exit(h, requestId);
    expect(receipt.reserve).toMatchObject({ state: 'HELD', amountVnd: 300000, live: false, sandbox: true, holdId: expect.any(String) });
    expect(h.tables.TechnicianSecurityHold).toHaveLength(1);
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ ledger: 'SANDBOX', state: 'HELD', amountVnd: 300000, holdKey: requestId });
    expect(h.tables.TechnicianSandboxLedgerEntry).toEqual([expect.objectContaining({ kind: 'HOLD', amountVnd: 300000, idempotencyKey: `${requestId}:hold` })]);
    expect(h.tables.TechnicianSecurityReserve[0]).toMatchObject({ walletId: null, holdId: h.tables.TechnicianSecurityHold[0].id });
    expect(h.state.locks).not.toContain('Wallet');
    expect(h.manager.update.mock.calls.some(([entity]: [{ name: string }]) => entity?.name === 'Wallet')).toBe(false);
    await h.service.confirm(TECH, { previewId: h.tables.TechnicianExitPreview[0].id, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId });
    expect(h.tables.TechnicianSandboxLedgerEntry).toHaveLength(1);
  });

  it('needs the server env flag as well as the key; without it the reserve stays display only', async () => {
    delete process.env.COOPERATION_RESERVE_SANDBOX;
    const h = harness();
    sandbox(h);
    const { receipt } = await exit(h);
    expect(receipt.reserve).toMatchObject({ state: 'NONE', quoteStatus: 'NOT_APPLIED', holdId: null });
    expect(h.tables.TechnicianSecurityHold).toHaveLength(0);
  });

  it('short of the amount: OWNER_REVIEW, the exit goes through, nothing is held or collected (U40)', async () => {
    const h = harness();
    sandbox(h, '250000');
    const { receipt } = await exit(h);
    expect(receipt.reserve).toMatchObject({ state: 'OWNER_REVIEW', holdId: null });
    expect(h.tables.TechnicianCooperation[0].state).toBe('EXITED');
    expect(h.tables.TechnicianSecurityHold).toHaveLength(0);
    expect(h.tables.TechnicianSandboxLedgerEntry).toHaveLength(0);
  });

  it('return then exit again shares the same hold; a policy above the hold flags review, never tops it up (U39/U40)', async () => {
    const h = harness();
    sandbox(h);
    const first = await exit(h);
    await returnNow(h);
    expect(h.tables.TechnicianSecurityHold[0].state).toBe('HELD'); // returning never releases it
    h.state.config['wallet.technician_cooperation_security_reserve_vnd'] = '400000';
    const second = await exit(h);
    expect(second.receipt.reserve).toMatchObject({ state: 'HELD', holdId: first.receipt.reserve!.holdId, amountVnd: 300000 });
    expect(h.tables.TechnicianSecurityHold).toHaveLength(1);
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ amountVnd: 300000, reviewRequired: true, reviewReason: 'AMOUNT_BELOW_POLICY' });
    expect(h.tables.TechnicianSandboxLedgerEntry.filter((e) => e.kind === 'HOLD')).toHaveLength(1);
  });

  it('L06: the preview shows the hold the exit would share; a hold released before the confirmation makes the preview stale', async () => {
    const h = harness();
    sandbox(h);
    const first = await exit(h);
    await returnNow(h);
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(preview.reserve).toMatchObject({ sandbox: true, sharedHold: { id: first.receipt.reserve!.holdId, amountVnd: 300000 } });
    h.tables.TechnicianSecurityHold[0].state = 'RELEASED';
    await expect(h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE' } });
    expect(h.tables.TechnicianExitEpisode).toHaveLength(1);
    const again = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(again.reserve.sharedHold).toBeNull();
    const { receipt } = await h.service.confirm(TECH, { previewId: again.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() });
    expect(receipt.reserve!.holdId).not.toBe(first.receipt.reserve!.holdId);
    expect(h.state.locks).toContain('TechnicianSecurityHold');
  });

  it('releases only when the union of the exits is clear, records why not and when, and releases exactly once (U30)', async () => {
    const h = harness();
    sandbox(h);
    const first = await exit(h);
    await returnNow(h);
    await exit(h);
    const [e1, e2] = h.tables.TechnicianExitEpisode;
    e1.confirmedAt = new Date('2026-12-01T00:00:00Z');
    e2.confirmedAt = new Date('2026-12-10T00:00:00Z');
    // The first exit's own orders are done; an open (overdue or handed-over) claim remains on an order of the second.
    h.state.obligationsFor = (_t, cutoff) => cutoff && cutoff > e1.confirmedAt
      ? { activeOrders: 0, activeWarranties: 0, openClaims: 1 } : { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    const at = new Date('2026-12-20T00:00:00Z');
    expect(await h.service.reconcile(50, at)).toEqual({ cleared: 1, released: 0 });
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ state: 'HELD', pendingReason: 'OPEN_CLAIMS', lastCheckedAt: at });
    expect(h.state.obligationCutoffs).toContainEqual(e2.confirmedAt); // the hold reads up to the latest exit
    await expect(h.service.detail(TECH)).resolves.toMatchObject({ securityHolds: [{ state: 'HELD', pendingReason: 'OPEN_CLAIMS',
      lastCheckedAt: at.toISOString(), episodeIds: [e1.id, e2.id] }] });

    h.state.obligationsFor = null;
    h.state.obligations = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    expect(await h.service.reconcile(50, at)).toEqual({ cleared: 1, released: 1 });
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ state: 'RELEASED', releaseKey: `${first.receipt.reserve!.holdId}:release`,
      releaseReason: 'OBLIGATIONS_CLEARED', pendingReason: null });
    expect(h.tables.TechnicianSecurityReserve.map((r) => r.state)).toEqual(['RELEASED', 'RELEASED']);
    expect(h.tables.TechnicianSandboxLedgerEntry.map((e) => e.kind)).toEqual(['HOLD', 'RELEASE']);
    expect(await h.service.reconcile(50, at)).toEqual({ cleared: 0, released: 0 });
    expect(h.tables.TechnicianSandboxLedgerEntry).toHaveLength(2);
  });

  it('a failed read is recorded on the hold and never releases it; a hold left with every exit clear is swept', async () => {
    const h = harness();
    sandbox(h);
    await exit(h);
    h.state.obligationFails = true;
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ state: 'HELD', pendingReason: 'READ_FAILED' });
    expect(h.tables.TechnicianSecurityHold[0].lastCheckedAt).toBeInstanceOf(Date);
    // The exit got marked clear but the hold check failed: the next run sweeps it.
    h.state.obligationFails = false;
    h.state.obligations = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };
    h.tables.TechnicianExitEpisode[0].obligationsClearedAt = new Date();
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 1 });
    expect(h.tables.TechnicianSecurityHold[0].state).toBe('RELEASED');
  });

  it('the technician sees the job threshold and the security hold apart; an admin reads the ledger', async () => {
    const h = harness();
    sandbox(h);
    await exit(h);
    await expect(h.service.getMine(TECH)).resolves.toMatchObject({ jobMinimumBalanceVnd: 200000,
      securityHold: { ledger: 'SANDBOX', state: 'HELD', amountVnd: 300000, pendingReason: null, lastCheckedAt: null } });
    const holdId = h.tables.TechnicianSecurityHold[0].id;
    await expect(h.service.holdLedger(holdId)).resolves.toMatchObject({ holdId, ledger: 'SANDBOX', entries: [{ kind: 'HOLD', amountVnd: 300000 }] });
    await expect(h.service.holdLedger(randomUUID())).rejects.toThrow('Không tìm thấy khoản bảo đảm');
  });
});

describe('FH-13 one live hold per technician (real money, PO 25/12/2026)', () => {
  const live = (balance = '900000') => {
    const h = harness();
    h.state.config['technician.cooperation_reserve_live'] = 'on';
    h.state.config['wallet.technician_cooperation_security_reserve_vnd'] = '100000';
    h.tables.Wallet.push({ id: 'wallet-1', technicianId: TECH, balance });
    return h;
  };
  const returnNow = async (h: ReturnType<typeof harness>) => {
    const { request } = await h.service.requestReturn(TECH, { reason: 'Tôi đã sắp xếp được thời gian, muốn quay lại.', requestId: randomUUID() });
    await h.service.decide(request.id, { decision: 'APPROVE', expectedVersion: 0, commandId: randomUUID() }, SM);
  };
  const clearAll = { activeOrders: 0, activeWarranties: 0, openClaims: 0 };

  it('holds once across exit, return and exit; locks User, cooperation, Wallet, hold in that order; writes no wallet or ledger row', async () => {
    const h = live();
    const requestId = randomUUID();
    const first = await exit(h, requestId);
    expect(first.receipt.reserve).toMatchObject({ state: 'HELD', live: true, sandbox: false, amountVnd: 100000, holdId: expect.any(String) });
    expect(h.state.locks.slice(0, 4)).toEqual(['User', 'TechnicianCooperation', 'Wallet', 'TechnicianSecurityHold']);
    // Sent again with the same requestId: the same receipt, still one hold.
    const again = await h.service.confirm(TECH, { previewId: h.tables.TechnicianExitPreview[0].id, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId });
    expect(again).toEqual({ replayed: true, receipt: first.receipt });
    await returnNow(h);
    expect(h.tables.TechnicianSecurityHold[0].state).toBe('HELD');
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(preview.reserve).toEqual({ status: 'QUOTED', amountVnd: 100000, live: true, sufficient: true, sandbox: false,
      sharedHold: { id: first.receipt.reserve!.holdId, amountVnd: 100000, ledger: 'LIVE' } });
    const second = await h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() });
    expect(second.receipt.reserve).toMatchObject({ state: 'HELD', holdId: first.receipt.reserve!.holdId });
    expect(h.tables.TechnicianSecurityHold).toEqual([expect.objectContaining({ ledger: 'LIVE', state: 'HELD', amountVnd: 100000, holdKey: requestId })]);
    expect(h.tables.TechnicianSandboxLedgerEntry).toHaveLength(0);
    expect(h.tables.Wallet).toEqual([{ id: 'wallet-1', technicianId: TECH, balance: '900000' }]);
  });

  it('short of money, a pending withdrawal included: OWNER_REVIEW, the exit goes through, nothing is held', async () => {
    const short = live('299999'); // 200000 is the job minimum
    expect((await exit(short)).receipt.reserve).toMatchObject({ state: 'OWNER_REVIEW', live: true, holdId: null });
    const pending = live('400000');
    pending.state.pendingWithdrawal = 100001;
    expect((await exit(pending)).receipt.reserve).toMatchObject({ state: 'OWNER_REVIEW', holdId: null });
    for (const h of [short, pending]) {
      expect(h.tables.TechnicianSecurityHold).toHaveLength(0);
      expect(h.tables.TechnicianCooperation[0].state).toBe('EXITED');
    }
  });

  it('a withdrawal between the preview and the confirmation makes the preview stale; nothing is held', async () => {
    const h = live('300000');
    const preview = await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' });
    expect(preview.reserve.sufficient).toBe(true);
    h.tables.Wallet[0].balance = '250000';
    await expect(h.service.confirm(TECH, { previewId: preview.previewId, acceptedPolicyVersion: COOPERATION_POLICY_VERSION, requestId: randomUUID() }))
      .rejects.toMatchObject({ response: { code: 'COOPERATION_PREVIEW_STALE' } });
    expect(h.tables.TechnicianSecurityHold).toHaveLength(0);
  });

  it('a sandbox hold never stands in for a live one: a live exit opens its own, and the technician sees the real one', async () => {
    const h = live();
    h.tables.TechnicianSecurityHold.push({ id: 'fake', technicianId: TECH, ledger: 'SANDBOX', state: 'HELD', amountVnd: 100000, holdKey: randomUUID(),
      releaseKey: null, heldAt: new Date(), releasedAt: null, reviewRequired: false, version: 0 });
    expect((await h.service.preview(TECH, { reasonCode: 'TEMPORARY_BREAK' })).reserve.sharedHold).toBeNull();
    const { receipt } = await exit(h);
    expect(receipt.reserve).toMatchObject({ state: 'HELD', live: true, sandbox: false });
    expect(receipt.reserve!.holdId).not.toBe('fake');
    expect(h.tables.TechnicianSecurityHold.map((x) => x.ledger)).toEqual(['SANDBOX', 'LIVE']);
    await expect(h.service.getMine(TECH)).resolves.toMatchObject({ securityHold: { id: receipt.reserve!.holdId, ledger: 'LIVE' } });
  });

  it('live turned off while a live hold is open: still shared, still counted, released once after the obligations end', async () => {
    const h = live();
    const first = await exit(h);
    await returnNow(h);
    h.state.config['technician.cooperation_reserve_live'] = 'off';
    const second = await exit(h);
    expect(second.receipt.reserve).toMatchObject({ state: 'HELD', live: true, sandbox: false, holdId: first.receipt.reserve!.holdId });
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
    expect(h.tables.TechnicianSecurityHold[0]).toMatchObject({ state: 'HELD', pendingReason: 'ACTIVE_ORDERS' });
    h.state.obligations = clearAll;
    expect(await h.service.reconcile()).toEqual({ cleared: 2, released: 1 });
    expect(await h.service.reconcile()).toEqual({ cleared: 0, released: 0 });
    expect(h.tables.TechnicianSecurityHold).toEqual([expect.objectContaining({ state: 'RELEASED', releaseKey: `${first.receipt.reserve!.holdId}:release` })]);
    expect(h.tables.TechnicianSandboxLedgerEntry).toHaveLength(0);
    expect(h.tables.AuditLog.filter((e) => e.action === 'TECHNICIAN_SECURITY_HOLD_RELEASED'))
      .toEqual([expect.objectContaining({ resourceId: first.receipt.reserve!.holdId, after: { technicianId: TECH, ledger: 'LIVE', amountVnd: 100000 } })]);
    await expect(h.service.holdLedger(first.receipt.reserve!.holdId!)).resolves.toMatchObject({ ledger: 'LIVE', state: 'RELEASED',
      entries: [{ kind: 'HOLD', amountVnd: 100000 }, { kind: 'RELEASE', amountVnd: 100000 }] });
  });
});

describe('FINAL F11 obligation reads (decision 2)', () => {
  it('counts pending and active warranties, and open claims by the original order whoever holds them now', async () => {
    const query = vi.fn(async () => [{ activeOrders: 0, activeWarranties: 0, openClaims: 0 }]);
    const cutoff = new Date('2026-12-01T00:00:00Z');
    await readObligations({ query } as never, TECH, new Date(), cutoff);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(params[4]).toEqual([WarrantyStatus.PENDING, WarrantyStatus.ACTIVE]);
    expect(sql).toContain('c.status::text = ANY($5::text[])');
    expect(sql).not.toContain("c.status::text = 'active'");
    expect(sql).toMatch(/warranty_claims w WHERE w\.status::text = ANY\(\$3::text\[\]\)\s+AND \(EXISTS/);
    expect(params[3]).toBe(cutoff);
  });

  it('sandbox holds are fake money: they never lower what can be withdrawn; a LIVE hold counts from its own row, once', async () => {
    const query = vi.fn(async () => [{ total: '0' }]);
    await heldReserveTotal({ query } as never, TECH);
    expect((query.mock.calls[0] as unknown as [string])[0]).toContain("state = 'HELD' AND hold_id IS NULL");
    expect((query.mock.calls[0] as unknown as [string])[0]).toMatch(/FROM technician_security_holds WHERE technician_id = \$1 AND state = 'HELD' AND ledger = 'LIVE'/);
  });
});
