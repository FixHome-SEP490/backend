import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DataSource, EntityManager, FindOperator } from 'typeorm';
import { Role } from '../../shared/enums';
import { VouchersService } from './vouchers.service';
import { VoucherEvidence, UnavailableVoucherEvidence } from './voucher.ports';
import {
  VoucherAudit,
  VoucherCampaign,
  VoucherClaim,
  VoucherReservation,
} from './entities/voucher.entity';
import { VoucherFundingEntry, VoucherPaymentLink } from './entities/voucher-funding.entity';
import {
  APPLY_TTL_MS,
  CheckoutFacts,
  FailureFacts,
  ReservationState,
  SettlementFacts,
  VoucherDiscount,
  VoucherKind,
} from './voucher.types';
import { CreateVoucherCampaignDto } from './dto/voucher.dto';
import { User } from '../users/entities/user.entity';
import { AccountStatus } from '../../shared/enums';

// Behavioral transaction double only. Does NOT simulate PostgreSQL locks/indexes or prove concurrency.
function fixtureStore() {
  const tables = new Map<unknown, Record<string, any>[]>();
  const rows = (type: unknown) => {
    if (!tables.has(type)) tables.set(type, []);
    return tables.get(type)!;
  };
  const matches = (row: Record<string, any>, where: Record<string, any>) =>
    Object.entries(where).every(([key, value]) =>
      value instanceof FindOperator && value.type === 'isNull'
        ? row[key] === null || row[key] === undefined
        : value instanceof FindOperator && value.type === 'in'
        ? value.value.includes(row[key])
        : value instanceof FindOperator && value.type === 'jsonContains'
          ? Object.entries(value.value).every(([field, entry]) => row[key]?.[field] === entry)
          : row[key] === value,
    );
  const manager = {
    async findOne(type: unknown, options: { where: Record<string, any> }) {
      return rows(type).find((row) => matches(row, options.where)) ?? null;
    },
    async find(type: unknown, options: { where: Record<string, any> }) {
      return rows(type).filter((row) => matches(row, options.where));
    },
    async count(type: unknown, options: { where: Record<string, any> }) {
      return rows(type).filter((row) => matches(row, options.where)).length;
    },
    create(_type: unknown, data: Record<string, any>) {
      return { id: randomUUID(), ...data };
    },
    async save(type: unknown, value: Record<string, any>) {
      const table = rows(type),
        existing = table.findIndex((row) => row.id === value.id);
      if (existing < 0) table.push(value);
      else table[existing] = value;
      return value;
    },
    async query() {
      return [{ now: new Date() }];
    },
  } as unknown as EntityManager;
  const dataSource = {
    async transaction(work: (m: EntityManager) => Promise<unknown>) {
      const before = new Map(
        [...tables].map(([key, value]) => [key, structuredClone(value)]),
      );
      try {
        return await work(manager);
      } catch (error) {
        tables.clear();
        for (const [key, value] of before) tables.set(key, value);
        throw error;
      }
    },
  } as unknown as DataSource;
  return { rows, manager, dataSource };
}

describe('standalone voucher lifecycle (no database concurrency claim)', () => {
  const admin = { id: randomUUID(), role: Role.ADMIN };
  const customer = { id: randomUUID(), role: Role.CUSTOMER };
  const stranger = { id: randomUUID(), role: Role.CUSTOMER };
  let store: ReturnType<typeof fixtureStore>;
  let service: VouchersService;
  let facts: CheckoutFacts;
  let failure: FailureFacts;
  let settlement: SettlementFacts;
  let releasable: boolean;
  let evidence: VoucherEvidence;
  const policy = (kind = VoucherKind.GENERAL): CreateVoucherCampaignDto => ({
    name: 'Ưu đãi thử nghiệm',
    code: 'TEST100',
    kind,
    discount: VoucherDiscount.PERCENT,
    value: 10,
    minimumVnd: 10000,
    capVnd: 50000,
    quota: 100,
    categoryIds: [],
    serviceIds: [],
    startsAt: '2026-10-26T00:00:00Z',
    endsAt: '2026-10-27T00:00:00Z',
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-26T03:00:00Z'));
    store = fixtureStore();
    releasable = true;
    facts = {
      scopeId: randomUUID(),
      customerId: customer.id,
      snapshotId: randomUUID(),
      finalized: true,
      paymentState: 'NOT_STARTED',
      eligibleSubtotalVnd: 100000,
      items: [{ categoryId: randomUUID(), serviceId: randomUUID() }],
    };
    failure = {
      sourceKind: 'VISIT_GROUP',
      sourceId: randomUUID(),
      customerId: customer.id,
      eligible: true,
      reason: 'REPAIR_FAILED',
    };
    evidence = {
      checkout: async () => facts,
      failure: async () => failure,
      settlement: async () => settlement,
      canRelease: async () => releasable,
    };
    service = new VouchersService(store.dataSource, evidence);
  });
  afterEach(() => vi.useRealTimers());
  const command = (version = 1) => ({ version, commandId: randomUUID() });
  it('creates a true unpublished draft with configurable quota and no customer visibility', async () => {
    const draft = await service.createCampaign(admin, { ...policy(), quota: 7 });
    expect(draft).toMatchObject({ status: 'DRAFT', active: false, publishedAt: null, version: 1, quota: 7, redeemed: 0 });
    expect(await service.browseGeneral(customer)).toEqual([]);
    await expect(service.claim(customer, draft.code)).rejects.toMatchObject({ status: 404 });
    await expect(service.setCampaignActive(admin, draft.id, true)).rejects.toMatchObject({ status: 409 });
  });
  it('deduplicates draft creation by command ID and rejects changed or cross-campaign reuse', async () => {
    const dto = { ...policy(), commandId: randomUUID() };
    const draft = await service.createCampaign(admin, dto);
    expect((await service.createCampaign(admin, dto)).id).toBe(draft.id);
    expect((await service.createCampaign(admin, { ...dto, commandId: dto.commandId.toUpperCase() })).id).toBe(draft.id);
    expect(store.rows(VoucherCampaign)).toHaveLength(1);
    expect(store.rows(VoucherAudit)).toHaveLength(1);
    await expect(service.createCampaign(admin, { ...dto, quota: 8 })).rejects.toMatchObject({ status: 409 });
    await expect(service.createCampaign(admin, { ...dto, code: 'OTHER' })).rejects.toMatchObject({ status: 409 });
  });
  it('edits only a true draft, versions it, and deduplicates an identical command', async () => {
    const draft = await service.createCampaign(admin, policy());
    const dto = { ...policy(), quota: 7, name: 'Draft revised', ...command() };
    const edited = await service.updateCampaign(admin, draft.id, dto);
    expect(edited).toMatchObject({ name: 'Draft revised', quota: 7, version: 2, status: 'DRAFT' });
    await service.updateCampaign(admin, draft.id, dto);
    expect(store.rows(VoucherAudit).filter(row => row.action === 'EDIT_CAMPAIGN')).toHaveLength(1);
    await expect(service.updateCampaign(admin, draft.id, { ...dto, quota: 8 })).rejects.toMatchObject({ status: 409 });
    await expect(service.updateCampaign(admin, draft.id, { ...dto, commandId: randomUUID() })).rejects.toMatchObject({ status: 409 });
  });
  it('publishes once, freezes unused published terms forever and rejects stale edits', async () => {
    const draft = await service.createCampaign(admin, policy());
    const publish = { status: 'PUBLISHED' as const, ...command() };
    const published = await service.transitionCampaign(admin, draft.id, publish);
    expect(published).toMatchObject({ status: 'PUBLISHED', active: true, version: 2 });
    expect(published.publishedAt).toBeInstanceOf(Date);
    await service.transitionCampaign(admin, draft.id, publish);
    expect(store.rows(VoucherAudit).filter(row => row.action === 'CAMPAIGN_LIFECYCLE')).toHaveLength(1);
    await expect(service.updateCampaign(admin, draft.id, { ...policy(), ...command(2) })).rejects.toMatchObject({ status: 409 });
    await service.transitionCampaign(admin, draft.id, { status: 'PAUSED', ...command(2) });
    await expect(service.updateCampaign(admin, draft.id, { ...policy(), ...command(3) })).rejects.toMatchObject({ status: 409 });
    await service.transitionCampaign(admin, draft.id, { status: 'PUBLISHED', ...command(3) });
    await service.transitionCampaign(admin, draft.id, { status: 'ARCHIVED', ...command(4) });
    await expect(service.setCampaignActive(admin, draft.id, true)).rejects.toMatchObject({ status: 409 });
    await expect(service.transitionCampaign(admin, draft.id, { status: 'PUBLISHED', ...command(5) })).rejects.toMatchObject({ status: 409 });
    await expect(service.claim(customer, draft.code)).rejects.toMatchObject({ status: 404 });
    expect(store.rows(VoucherClaim)).toHaveLength(0);
  });
  it.each([true, false])('never treats an existing active=%s campaign without draft provenance as editable', async active => {
    const legacy = { id: randomUUID(), active, ...policy(), policy: {}, redeemed: 0 };
    store.rows(VoucherCampaign).push(legacy);
    await expect(service.updateCampaign(admin, legacy.id, { ...policy(), ...command() })).rejects.toMatchObject({ status: 409 });
  });
  it.each([
    { entity: VoucherClaim, label: 'claim' },
    { entity: VoucherReservation, label: 'booking reservation' },
  ])('rejects draft edits/publication with $label history', async ({ entity }) => {
    const draft = await service.createCampaign(admin, policy());
    store.rows(entity).push({ id: randomUUID(), campaignId: draft.id, state: ReservationState.RELEASED });
    await expect(service.updateCampaign(admin, draft.id, { ...policy(), ...command() })).rejects.toMatchObject({ status: 409 });
    await expect(service.transitionCampaign(admin, draft.id, { status: 'PUBLISHED', ...command() })).rejects.toMatchObject({ status: 409 });
  });
  it('rejects publication after a competing edit and keeps audit atomic on failure', async () => {
    const draft = await service.createCampaign(admin, policy());
    await service.updateCampaign(admin, draft.id, { ...policy(), ...command() });
    await expect(service.transitionCampaign(admin, draft.id, { status: 'PUBLISHED', ...command() })).rejects.toMatchObject({ status: 409 });
    expect(store.rows(VoucherCampaign)[0].status).toBe('DRAFT');
    expect(store.rows(VoucherAudit)).toHaveLength(2);
  });
  it('protects lifecycle commands and read detail from non-admin actors', async () => {
    const draft = await service.createCampaign(admin, policy());
    await expect(service.updateCampaign(customer, draft.id, { ...policy(), ...command() })).rejects.toMatchObject({ status: 403 });
    await expect(service.transitionCampaign(customer, draft.id, { status: 'PUBLISHED', ...command() })).rejects.toMatchObject({ status: 403 });
    await expect(service.getCampaign(customer, draft.id)).rejects.toMatchObject({ status: 403 });
    expect((await service.getCampaign(admin, draft.id)).id).toBe(draft.id);
  });
  it('allows more than 100 saved codes while quota counts only successfully settled redemptions', async () => {
    const draft = await service.createCampaign(admin, policy());
    const published = await service.transitionCampaign(admin, draft.id, { status: 'PUBLISHED', ...command() });
    for (let n = 0; n < 101; n++) await service.claim({ id: randomUUID(), role: Role.CUSTOMER }, published.code);
    expect(store.rows(VoucherClaim)).toHaveLength(101);
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(0);
    expect(store.rows(VoucherReservation)).toHaveLength(0);
  });
  it('archives without cancelling existing holds and still reconciles their verified paid settlement once', async () => {
    const { campaign, reservation } = await reserve();
    await service.transitionCampaign(admin, campaign.id, { status: 'ARCHIVED', ...command(2) });
    await expect(service.claim(stranger, campaign.code)).rejects.toMatchObject({ status: 404 });
    await service.redeemSettled(settlement.settlementId);
    await service.redeemSettled(settlement.settlementId);
    expect(store.rows(VoucherCampaign)[0]).toMatchObject({ status: 'ARCHIVED', active: false, redeemed: 1, version: 3 });
    expect(store.rows(VoucherReservation).find(row => row.id === reservation.id)?.state).toBe(ReservationState.REDEEMED);
  });
  it('rolls back draft edits when the audit cannot be persisted', async () => {
    const draft = await service.createCampaign(admin, policy());
    const save = store.manager.save.bind(store.manager);
    vi.spyOn(store.manager, 'save').mockImplementation(async (entity: any, value: any) => {
      if (entity === VoucherAudit) throw new Error('Synthetic audit failure');
      return save(entity, value);
    });
    await expect(service.updateCampaign(admin, draft.id, { ...policy(), quota: 7, ...command() })).rejects.toThrow('Synthetic audit failure');
    expect(store.rows(VoucherCampaign)[0]).toMatchObject({ quota: 100, version: 1, status: 'DRAFT' });
    expect(store.rows(VoucherAudit)).toHaveLength(1);
  });
  async function createPublished(actor: { id: string; role: Role }, dto: CreateVoucherCampaignDto) {
    const draft = await service.createCampaign(actor, dto);
    return service.transitionCampaign(actor, draft.id, { status: 'PUBLISHED', ...command() });
  }
  async function setup(kind = VoucherKind.GENERAL) {
    const campaign = await createPublished(admin, policy(kind));
    const claim =
      kind === VoucherKind.GENERAL
        ? await service.claim(customer, campaign.code)
        : await service.issueCompensation(campaign.id, randomUUID());
    return { campaign, claim };
  }
  async function reserve() {
    const { campaign, claim } = await setup();
    const dto = {
      claimId: claim.id,
      scopeId: facts.scopeId,
      attemptId: randomUUID(),
    };
    const reservation = await service.apply(customer, dto);
    settlement = {
      settlementId: randomUUID(),
      reservationId: reservation.id,
      customerId: customer.id,
      scopeId: facts.scopeId,
      snapshotId: facts.snapshotId,
      status: 'SETTLED',
      settledAt: new Date(),
    };
    return { campaign, claim, dto, reservation };
  }
  it('accepts seeded Admin and Customer UUID-v0 identities without weakening role isolation', async () => {
    const adminV0 = { id: '00000000-0000-0000-0000-000000000001', role: Role.ADMIN };
    const customerV0 = { id: '00000000-0000-0000-0000-000000000002', role: Role.CUSTOMER };
    const offer = await createPublished(adminV0, policy());
    expect((await service.listCampaigns(adminV0)).map(row => row.id)).toContain(offer.id);
    expect((await service.browseGeneral(customerV0)).map(row => row.id)).toContain(offer.id);
    const owned = await service.claim(customerV0, offer.code);
    expect((await service.wallet(customerV0)).map(row => row.id)).toContain(owned.id);
    expect(store.rows(VoucherClaim)[0].customerId).toBe(customerV0.id);
    await expect(service.listCampaigns(customerV0)).rejects.toThrow();
    await expect(service.wallet(adminV0)).rejects.toThrow();
    await expect(service.listCampaigns({ id: 'invalid', role: Role.ADMIN })).rejects.toThrow();
  });
  it('lets an Admin grant a PERSONAL voucher to an existing seeded UUID-v0 customer', async () => {
    const adminV0 = { id: '00000000-0000-0000-0000-000000000001', role: Role.ADMIN };
    const customerV0 = { id: '00000000-0000-0000-0000-000000000002', role: Role.CUSTOMER };
    const campaign = await createPublished(adminV0, policy(VoucherKind.PERSONAL));
    store.rows(User).push({ id: customerV0.id, role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true });
    const granted = await service.grantPersonal(adminV0, campaign.id, { customerId: customerV0.id, grantId: randomUUID() });
    expect(granted.campaignId).toBe(campaign.id);
    expect((await service.wallet(customerV0)).map(row => row.id)).toContain(granted.id);
  });
  it('lists only claimable GENERAL campaigns for the signed-in customer', async () => {
    const open = await createPublished(admin, policy());
    const claimed = await createPublished(admin, { ...policy(), code: 'CLAIMED' });
    await service.claim(customer, claimed.code);
    await createPublished(admin, { ...policy(VoucherKind.PERSONAL), code: 'PRIVATE' });
    const paused = await createPublished(admin, { ...policy(), code: 'PAUSED' });
    await service.setCampaignActive(admin, paused.id, false);
    await createPublished(admin, { ...policy(), code: 'ENDED', endsAt: '2026-10-26T02:00:00Z' });
    expect(await service.browseGeneral(customer)).toEqual([expect.objectContaining({ id: open.id, code: open.code })]);
    expect((await service.browseGeneral(customer))[0]).not.toHaveProperty('quota');
    expect((await service.browseGeneral(customer))[0]).not.toHaveProperty('sourceKey');
    expect((await service.browseGeneral(stranger)).map(row => row.code)).toContain('CLAIMED');
    await expect(service.browseGeneral(admin)).rejects.toThrow();
  });
  it('grants PERSONAL to a real customer once per admin grant ID without incident evidence', async () => {
    const campaign = await createPublished(admin, policy(VoucherKind.PERSONAL));
    store.rows(User).push({ id: customer.id, role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true });
    const grantId = randomUUID();
    const first = await service.grantPersonal(admin, campaign.id, { customerId: customer.id, grantId });
    expect((await service.grantPersonal(admin, campaign.id, { customerId: customer.id, grantId })).id).toBe(first.id);
    expect(store.rows(VoucherClaim)).toHaveLength(1);
    expect(store.rows(VoucherClaim)[0].sourceKind).toBe('ADMIN_GRANT');
    expect((await service.wallet(customer))[0].campaign.kind).toBe(VoucherKind.PERSONAL);
    expect(first).not.toHaveProperty('sourceKey');
    expect(first).not.toHaveProperty('customerId');
    await expect(service.grantPersonal(admin, campaign.id, { customerId: stranger.id, grantId })).rejects.toThrow();
    await expect(service.grantPersonal(customer, campaign.id, { customerId: customer.id, grantId: randomUUID() })).rejects.toThrow();
    const other = await createPublished(admin, { ...policy(VoucherKind.PERSONAL), code: 'OTHER' });
    await expect(service.grantPersonal(admin, other.id, { customerId: customer.id, grantId })).rejects.toThrow();
    await expect(service.grantPersonal(admin, campaign.id, { customerId: stranger.id, grantId: randomUUID() })).rejects.toThrow();
  });
  it('grants one PERSONAL campaign to a chosen list, skipping non-customers and customers still holding one (PO 08/12/2026)', async () => {
    const campaign = await createPublished(admin, { ...policy(VoucherKind.PERSONAL), quota: 3 });
    const second = { id: randomUUID(), role: Role.CUSTOMER };
    for (const actor of [customer, second]) store.rows(User).push({ id: actor.id, role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true });
    store.rows(User).push({ id: admin.id, role: Role.ADMIN, status: AccountStatus.ACTIVE, isActive: true });
    const grants = [customer.id, second.id, admin.id].map(customerId => ({ customerId, grantId: randomUUID() }));
    const result = await service.grantPersonalBatch(admin, campaign.id, { grants });
    expect(result.granted.map(row => row.customerId).sort()).toEqual([customer.id, second.id].sort());
    expect(result.skipped).toEqual([{ customerId: admin.id, reason: 'NOT_ELIGIBLE' }]);
    // Retrying the same request reads back the same vouchers, no second copy.
    const replay = await service.grantPersonalBatch(admin, campaign.id, { grants });
    expect(replay.granted.map(row => row.claimId).sort()).toEqual(result.granted.map(row => row.claimId).sort());
    expect(store.rows(VoucherClaim)).toHaveLength(2);
    // A fresh grant for someone who still holds an unused voucher of this campaign is skipped.
    const again = await service.grantPersonalBatch(admin, campaign.id, { grants: [{ customerId: customer.id, grantId: randomUUID() }] });
    expect(again).toEqual({ granted: [], skipped: [{ customerId: customer.id, reason: 'ALREADY_GRANTED' }] });
    await expect(service.grantPersonal(admin, campaign.id, { customerId: customer.id, grantId: randomUUID() })).rejects.toThrow('chưa dùng');
    await expect(service.grantPersonalBatch(customer, campaign.id, { grants })).rejects.toThrow();
    await expect(service.grantPersonalBatch(admin, campaign.id, { grants: [] })).rejects.toThrow();
    await expect(service.grantPersonalBatch(admin, campaign.id, { grants: [grants[0], { ...grants[0], grantId: randomUUID() }] })).rejects.toThrow();
    const general = await createPublished(admin, { ...policy(), code: 'GENERALX' });
    await expect(service.grantPersonalBatch(admin, general.id, { grants: [{ customerId: customer.id, grantId: randomUUID() }] })).rejects.toThrow();
  });
  it('grants nothing when the campaign cannot cover every new voucher', async () => {
    const campaign = await createPublished(admin, { ...policy(VoucherKind.PERSONAL), quota: 2 });
    const actors = [customer, stranger, { id: randomUUID(), role: Role.CUSTOMER }];
    for (const actor of actors) store.rows(User).push({ id: actor.id, role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true });
    await expect(service.grantPersonalBatch(admin, campaign.id, { grants: actors.map(a => ({ customerId: a.id, grantId: randomUUID() })) }))
      .rejects.toThrow('còn 2 lượt');
    expect(store.rows(VoucherClaim)).toHaveLength(0);
    const two = await service.grantPersonalBatch(admin, campaign.id, { grants: actors.slice(0, 2).map(a => ({ customerId: a.id, grantId: randomUUID() })) });
    expect(two.granted).toHaveLength(2);
    await expect(service.grantPersonal(admin, campaign.id, { customerId: actors[2].id, grantId: randomUUID() })).rejects.toThrow('hết lượt');
    // Deleting an unused voucher frees its place.
    await service.revokeGrant(admin, two.granted[0].claimId);
    expect((await service.grantPersonalBatch(admin, campaign.id, { grants: [{ customerId: actors[2].id, grantId: randomUUID() }] })).granted).toHaveLength(1);
  });
  it('deletes an unused granted voucher: gone from the wallet, cannot be applied, used or held ones stay', async () => {
    const campaign = await createPublished(admin, policy(VoucherKind.PERSONAL));
    store.rows(User).push({ id: customer.id, role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true });
    const granted = await service.grantPersonal(admin, campaign.id, { customerId: customer.id, grantId: randomUUID() });
    expect((await service.wallet(customer)).map(row => row.id)).toEqual([granted.id]);
    await expect(service.revokeGrant(customer, granted.id)).rejects.toThrow();
    await expect(service.revokeGrant(admin, randomUUID())).rejects.toThrow('Không tìm thấy');
    expect(await service.revokeGrant(admin, granted.id)).toEqual({ id: granted.id, revoked: true });
    expect(await service.revokeGrant(admin, granted.id)).toEqual({ id: granted.id, revoked: true });
    expect(await service.wallet(customer)).toEqual([]);
    await expect(service.apply(customer, { claimId: granted.id, scopeId: facts.scopeId, attemptId: randomUUID() })).rejects.toThrow('Không tìm thấy');
    await expect(service.checkoutPreview(customer, granted.id, facts.scopeId)).rejects.toThrow();
    // The customer may be granted again after a deletion.
    const next = await service.grantPersonal(admin, campaign.id, { customerId: customer.id, grantId: randomUUID() });
    const held = await service.apply(customer, { claimId: next.id, scopeId: facts.scopeId, attemptId: randomUUID() });
    await expect(service.revokeGrant(admin, next.id)).rejects.toThrow('đang dùng');
    settlement = { settlementId: randomUUID(), reservationId: held.id, customerId: customer.id, scopeId: facts.scopeId,
      snapshotId: facts.snapshotId, status: 'SETTLED', settledAt: new Date() };
    await service.redeemSettled(settlement.settlementId);
    // Single use: once paid with, it leaves the wallet and cannot be deleted.
    expect(await service.wallet(customer)).toEqual([]);
    await expect(service.revokeGrant(admin, next.id)).rejects.toThrow('đã dùng');
    await expect(service.listGrants(customer, {} as never)).rejects.toThrow();
  });
  it('deletes a campaign from Admin list without touching paid vouchers (PO 08/12/2026)', async () => {
    const draft = await service.createCampaign(admin, { ...policy(), code: 'DRAFTDEL' });
    const live = await createPublished(admin, policy());
    const saved = await service.claim(stranger, live.code);
    const used = await service.claim(customer, live.code);
    const held = await service.apply(customer, { claimId: used.id, scopeId: facts.scopeId, attemptId: randomUUID() });
    // Someone is paying with it: refused, nothing changes.
    await expect(service.deleteCampaign(admin, live.id)).rejects.toThrow('thanh toán');
    expect((await service.listCampaigns(admin)).map(c => c.id)).toContain(live.id);
    settlement = { settlementId: randomUUID(), reservationId: held.id, customerId: customer.id, scopeId: facts.scopeId,
      snapshotId: facts.snapshotId, status: 'SETTLED', settledAt: new Date() };
    await service.redeemSettled(settlement.settlementId);
    await expect(service.deleteCampaign(customer, live.id)).rejects.toThrow();
    expect(await service.deleteCampaign(admin, live.id)).toEqual({ id: live.id, deleted: true });
    expect(await service.deleteCampaign(admin, live.id)).toEqual({ id: live.id, deleted: true });
    expect(await service.deleteCampaign(admin, draft.id)).toEqual({ id: draft.id, deleted: true });
    expect(await service.listCampaigns(admin)).toEqual([]);
    expect(store.rows(VoucherCampaign).map(c => c.status)).toEqual(['ARCHIVED', 'ARCHIVED']);
    // The paid voucher stays as history and the count of uses is kept; the unused one leaves the wallet.
    expect((await service.wallet(customer)).map(row => [row.id, row.status])).toEqual([[used.id, 'REDEEMED']]);
    expect(await service.wallet(stranger)).toEqual([]);
    expect(store.rows(VoucherCampaign).find(c => c.id === live.id)!.redeemed).toBe(1);
    await expect(service.apply(stranger, { claimId: saved.id, scopeId: randomUUID(), attemptId: randomUUID() })).rejects.toThrow();
    await expect(service.claim(stranger, live.code)).rejects.toThrow();
    await expect(service.createCampaign(admin, policy())).rejects.toThrow('đã xoá');
    await expect(service.deleteCampaign(admin, randomUUID())).rejects.toThrow('Không tìm thấy');
  });
  it('keeps a used GENERAL voucher in the wallet as before', async () => {
    const campaign = await createPublished(admin, policy());
    const claim = await service.claim(customer, campaign.code);
    const held = await service.apply(customer, { claimId: claim.id, scopeId: facts.scopeId, attemptId: randomUUID() });
    settlement = { settlementId: randomUUID(), reservationId: held.id, customerId: customer.id, scopeId: facts.scopeId,
      snapshotId: facts.snapshotId, status: 'SETTLED', settledAt: new Date() };
    await service.redeemSettled(settlement.settlementId);
    expect((await service.wallet(customer)).map(row => [row.id, row.status])).toEqual([[claim.id, 'REDEEMED']]);
  });
  it('issues automatically only from the configured PERSONAL campaign and deduplicates a failed scope', async () => {
    await expect(service.issueAutoCompensation(randomUUID())).rejects.toThrow();
    const configured = await createPublished(admin, { ...policy(VoucherKind.PERSONAL), autoCompensation: true });
    expect(configured.autoCompensation).toBe(true);
    const first = await service.issueAutoCompensation(randomUUID());
    expect((await service.issueAutoCompensation(randomUUID())).id).toBe(first.id);
    await expect(createPublished(admin, { ...policy(VoucherKind.PERSONAL), code: 'SECOND', autoCompensation: true })).rejects.toThrow();
    await service.setCampaignActive(admin, configured.id, false);
    await expect(service.issueAutoCompensation(randomUUID())).rejects.toThrow();
    expect(store.rows(VoucherClaim)).toHaveLength(1);
  });
  it('retries persisted failed incidents from the audit receipt sweep', async () => {
    await createPublished(admin, { ...policy(VoucherKind.PERSONAL), autoCompensation: true });
    const incidentId = randomUUID();
    (store.dataSource as any).manager = store.manager;
    (store.dataSource as any).query = async () => [{ incidentId }];
    const issue = vi.spyOn(service, 'issueAutoCompensation');
    await service.sweepRepairCompensation();
    expect(issue).toHaveBeenCalledWith(incidentId);
    expect(store.rows(VoucherClaim)).toHaveLength(1);
  });
  it('claim is owned, idempotent and uses no redemption quota', async () => {
    const { campaign, claim } = await setup();
    expect((await service.claim(customer, campaign.code)).id).toBe(claim.id);
    expect(store.rows(VoucherClaim)).toHaveLength(1);
    expect(store.rows(VoucherReservation)).toHaveLength(0);
    expect(campaign.redeemed).toBe(0);
    expect(store.rows(VoucherClaim)[0].customerId).toBe(customer.id);
  });
  it('BUG 62: once by default; a used voucher is saved again only up to the campaign limit', async () => {
    const { campaign, claim } = await setup();
    const stored = store.rows(VoucherClaim).find((row) => row.id === claim.id)!;
    stored.redeemedAt = new Date();
    await expect(service.claim(customer, campaign.code)).rejects.toThrow('một lần');
    store.rows(VoucherCampaign).find((row) => row.id === campaign.id)!.perCustomerLimit = 3;
    const second = await service.claim(customer, campaign.code);
    expect(second.id).not.toBe(claim.id);
    expect((await service.claim(customer, campaign.code)).id).toBe(second.id);
    store.rows(VoucherClaim).find((row) => row.id === second.id)!.redeemedAt = new Date();
    const third = await service.claim(customer, campaign.code);
    store.rows(VoucherClaim).find((row) => row.id === third.id)!.redeemedAt = new Date();
    await expect(service.claim(customer, campaign.code)).rejects.toThrow('hết 3 lần');
  });
  it('reserves exactly 15 minutes; attempt replay never extends TTL', async () => {
    const { reservation, dto, campaign } = await reserve();
    expect(+reservation.expiresAt - +reservation.reservedAt).toBe(APPLY_TTL_MS);
    vi.advanceTimersByTime(60000);
    expect((await service.apply(customer, dto)).id).toBe(reservation.id);
    expect(campaign.redeemed).toBe(0);
  });
  it('rejects attempt reuse with changed checkout', async () => {
    const { dto } = await reserve();
    await expect(
      service.apply(customer, { ...dto, scopeId: randomUUID() }),
    ).rejects.toThrow();
  });
  it('rejects another owner applying or releasing a wallet voucher', async () => {
    const { dto, reservation } = await reserve();
    await expect(
      service.apply(stranger, { ...dto, attemptId: randomUUID() }),
    ).rejects.toThrow();
    await expect(service.release(stranger, reservation.id)).rejects.toThrow();
  });
  it('requires release before changing checkout; release/retry are idempotent', async () => {
    const { dto, reservation } = await reserve();
    facts = { ...facts, scopeId: randomUUID(), snapshotId: randomUUID() };
    const next = { ...dto, scopeId: facts.scopeId, attemptId: randomUUID() };
    await expect(service.apply(customer, next)).rejects.toThrow();
    await service.release(customer, reservation.id);
    await service.release(customer, reservation.id);
    expect((await service.apply(customer, next)).state).toBe(
      ReservationState.RESERVED,
    );
  });
  it('at the 15-minute boundary expires safely without permanent consumption', async () => {
    const { dto, reservation } = await reserve();
    vi.advanceTimersByTime(APPLY_TTL_MS);
    await service.expireCampaign(reservation.campaignId);
    expect(store.rows(VoucherReservation)[0].state).toBe(
      ReservationState.EXPIRED,
    );
    // Same attempt remains terminal, it never creates a fresh hold.
    expect((await service.apply(customer, dto)).state).toBe(
      ReservationState.EXPIRED,
    );
    expect(
      (await service.apply(customer, { ...dto, attemptId: randomUUID() }))
        .state,
    ).toBe(ReservationState.RESERVED);
  });
  it('does not release overdue or cancelled holds while payment safety is unknown', async () => {
    const { reservation } = await reserve();
    releasable = false;
    vi.advanceTimersByTime(APPLY_TTL_MS);
    await service.expireCampaign(reservation.campaignId);
    expect(store.rows(VoucherReservation)[0].state).toBe(
      ReservationState.RESERVED,
    );
    await expect(service.release(customer, reservation.id)).rejects.toThrow();
    await expect(
      service.redeemSettled(settlement.settlementId),
    ).rejects.toThrow();
  });
  it('retains the 100th pending provider slot after expiry and rejects a 101st reservation', async () => {
    const { campaign } = await reserve();
    campaign.redeemed = 99;
    releasable = false;
    vi.advanceTimersByTime(APPLY_TTL_MS);
    await service.expireCampaign(campaign.id);
    const claim = await service.claim(stranger, campaign.code);
    facts = { ...facts, customerId: stranger.id, scopeId: randomUUID() };
    await expect(service.apply(stranger, { claimId: claim.id, scopeId: facts.scopeId,
      attemptId: randomUUID() })).rejects.toThrow();
    expect(store.rows(VoucherReservation)[0].state).toBe(ReservationState.RESERVED);
  });
  it('redeems the 100th late provider-paid hold once and still rejects the 101st', async () => {
    const campaign = await createPublished(admin, policy());
    for (let index = 0; index < 99; index++) {
      const actor = { id: randomUUID(), role: Role.CUSTOMER };
      facts = { ...facts, customerId: actor.id, scopeId: randomUUID() };
      const claim = await service.claim(actor, campaign.code);
      const held = await service.apply(actor, { claimId: claim.id, scopeId: facts.scopeId,
        attemptId: randomUUID() });
      settlement = { settlementId: randomUUID(), reservationId: held.id,
        customerId: actor.id, scopeId: facts.scopeId, snapshotId: facts.snapshotId,
        status: 'SETTLED', settledAt: new Date() };
      await service.redeemSettled(settlement.settlementId);
    }
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(99);
    const actor100 = { id: randomUUID(), role: Role.CUSTOMER };
    facts = { ...facts, customerId: actor100.id, scopeId: randomUUID() };
    const claim100 = await service.claim(actor100, campaign.code);
    const held100 = await service.apply(actor100, { claimId: claim100.id,
      scopeId: facts.scopeId, attemptId: randomUUID() });
    const row100 = store.rows(VoucherReservation).find(row => row.id === held100.id);
    const paymentId = randomUUID();
    const linkId = randomUUID();
    store.rows(VoucherPaymentLink).push({ id: linkId, reservationId: held100.id,
      attemptId: row100.attemptId, rail: 'VNPAY', paymentId,
      visitGroupPaymentId: null, customerId: actor100.id, scopeId: facts.scopeId,
      customerDueVnd: 100, allocationSha256: 'a'.repeat(64),
      providerInitiatedAt: new Date(+row100.reservedAt + 1000) });
    store.rows(VoucherFundingEntry).push(
      { linkId, kind: 'PROVIDER_PENDING', amountVnd: 0, evidenceSha256: 'a'.repeat(64) },
      { linkId, kind: 'PROVIDER_PAID', amountVnd: 0,
        evidenceSha256: 'b'.repeat(64), providerReference: 'VN-100',
        providerPaidAt: new Date(+row100.expiresAt - 1000) },
    );
    releasable = false;
    vi.advanceTimersByTime(APPLY_TTL_MS + 1000);
    const actor101 = { id: randomUUID(), role: Role.CUSTOMER };
    facts = { ...facts, customerId: actor101.id, scopeId: randomUUID() };
    const claim101 = await service.claim(actor101, campaign.code);
    const attempt101 = { claimId: claim101.id, scopeId: facts.scopeId, attemptId: randomUUID() };
    await expect(service.apply(actor101, attempt101)).rejects.toThrow();
    settlement = { settlementId: paymentId, reservationId: held100.id,
      customerId: actor100.id, scopeId: row100.scopeId,
      snapshotId: row100.checkoutSnapshot.snapshotId,
      status: 'SETTLED', settledAt: new Date() };
    await service.redeemSettled(paymentId);
    await service.redeemSettled(paymentId);
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(100);
    await expect(service.apply(actor101, attempt101)).rejects.toThrow();
  });
  it('redeems a late signed-provider success only from its immutable paid link', async () => {
    const { reservation } = await reserve();
    const paidAt = new Date(+reservation.expiresAt - 1000);
    const link = { id: randomUUID(), reservationId: reservation.id, attemptId: randomUUID(),
      rail: 'VNPAY', paymentId: settlement.settlementId, visitGroupPaymentId: null,
      providerTxnRef: 'provider-attempt', customerId: customer.id, scopeId: facts.scopeId,
      customerDueVnd: 100, allocationSha256: 'a'.repeat(64),
      providerInitiatedAt: new Date(+reservation.reservedAt + 1000) };
    link.attemptId = store.rows(VoucherReservation)[0].attemptId;
    store.rows(VoucherPaymentLink).push(link);
    store.rows(VoucherFundingEntry).push(
      { linkId: link.id, kind: 'PROVIDER_PENDING', amountVnd: 0, evidenceSha256: link.allocationSha256 },
      { linkId: link.id, kind: 'PROVIDER_PAID', amountVnd: 0, evidenceSha256: 'b'.repeat(64),
        providerReference: 'VN-123', providerPaidAt: paidAt },
    );
    vi.advanceTimersByTime(APPLY_TTL_MS + 1000);
    settlement.settledAt = new Date();
    await service.redeemSettled(settlement.settlementId);
    expect(store.rows(VoucherClaim)[0].redeemedAt).toEqual(paidAt);
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(1);
    await service.redeemSettled(settlement.settlementId);
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(1);
  });
  it('refuses late success without paid proof, with quarantine, or for another payment', async () => {
    const { reservation } = await reserve();
    const link = { id: randomUUID(), reservationId: reservation.id,
      attemptId: store.rows(VoucherReservation)[0].attemptId, rail: 'VNPAY',
      paymentId: randomUUID() as string, visitGroupPaymentId: null, customerId: customer.id,
      scopeId: facts.scopeId, customerDueVnd: 100, allocationSha256: 'a'.repeat(64),
      providerInitiatedAt: new Date(+reservation.reservedAt + 1000) };
    store.rows(VoucherPaymentLink).push(link);
    store.rows(VoucherFundingEntry).push({ linkId: link.id, kind: 'PROVIDER_PENDING',
      amountVnd: 0, evidenceSha256: link.allocationSha256 });
    vi.advanceTimersByTime(APPLY_TTL_MS + 1000);
    settlement.settledAt = new Date();
    await expect(service.redeemSettled(settlement.settlementId)).rejects.toThrow();
    link.paymentId = settlement.settlementId;
    await expect(service.redeemSettled(settlement.settlementId)).rejects.toThrow();
    store.rows(VoucherFundingEntry).push({ linkId: link.id, kind: 'PROVIDER_PAID',
      amountVnd: 0, evidenceSha256: 'b'.repeat(64), providerReference: 'VN-123',
      providerPaidAt: new Date(+reservation.expiresAt - 1000) });
    store.rows(VoucherFundingEntry).push({ linkId: link.id, kind: 'QUARANTINED',
      amountVnd: 0, evidenceSha256: 'c'.repeat(64) });
    await expect(service.redeemSettled(settlement.settlementId)).rejects.toThrow();
  });
  it('only verified settlement consumes quota once, including callback replay', async () => {
    const { reservation } = await reserve();
    await service.redeemSettled(settlement.settlementId);
    await service.redeemSettled(settlement.settlementId);
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(1);
    expect(store.rows(VoucherClaim)[0].redeemedAt).toEqual(
      settlement.settledAt,
    );
    expect(store.rows(VoucherReservation)[0].state).toBe(
      ReservationState.REDEEMED,
    );
    expect(
      store.rows(VoucherAudit).filter((x) => x.action === 'REDEEM'),
    ).toHaveLength(1);
    await expect(service.release(customer, reservation.id)).rejects.toThrow();
  });
  it('redeems with the caller transaction so funding journal and quota can commit atomically', async () => {
    await reserve();
    (store.manager as EntityManager & { queryRunner: { isTransactionActive: boolean } }).queryRunner =
      { isTransactionActive: true } as never;
    const outer = vi.spyOn(store.dataSource, 'transaction');
    await service.redeemSettled(settlement.settlementId, store.manager);
    expect(outer).not.toHaveBeenCalled();
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(1);
  });
  it.each(['customerId', 'scopeId', 'snapshotId', 'reservationId'] as const)(
    'rejects mismatched settlement %s',
    async (field) => {
      await reserve();
      settlement[field] = randomUUID();
      await expect(
        service.redeemSettled(settlement.settlementId),
      ).rejects.toThrow();
      expect(store.rows(VoucherCampaign)[0].redeemed).toBe(0);
    },
  );
  it('rejects pending, future or late settlements and released reservations', async () => {
    const { reservation } = await reserve();
    settlement.status = 'PENDING' as 'SETTLED';
    await expect(
      service.redeemSettled(settlement.settlementId),
    ).rejects.toThrow();
    settlement.status = 'SETTLED';
    settlement.settledAt = new Date(Date.now() + 1);
    await expect(
      service.redeemSettled(settlement.settlementId),
    ).rejects.toThrow();
    settlement.settledAt = new Date();
    await service.release(customer, reservation.id);
    await expect(
      service.redeemSettled(settlement.settlementId),
    ).rejects.toThrow();
  });
  it('quota capacity includes active holds (sequential policy check, not SQL concurrency)', async () => {
    const { campaign } = await reserve();
    campaign.quota = 1;
    const claim = await service.claim(stranger, campaign.code);
    facts = { ...facts, customerId: stranger.id, scopeId: randomUUID() };
    await expect(
      service.apply(stranger, {
        claimId: claim.id,
        scopeId: facts.scopeId,
        attemptId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(0);
  });
  it('issues exactly one PERSONAL per canonical failed group even via different child incident IDs', async () => {
    const { campaign, claim } = await setup(VoucherKind.PERSONAL);
    expect(
      (await service.issueCompensation(campaign.id, randomUUID())).id,
    ).toBe(claim.id);
    expect(store.rows(VoucherClaim)).toHaveLength(1);
    await expect(service.claim(stranger, campaign.code)).rejects.toThrow();
    await expect(
      service.apply(stranger, {
        claimId: claim.id,
        scopeId: facts.scopeId,
        attemptId: randomUUID(),
      }),
    ).rejects.toThrow();
  });
  it('supports solo failure but rejects ineligible cancellation and forged source', async () => {
    const campaign = await createPublished(
      admin,
      policy(VoucherKind.PERSONAL),
    );
    failure = { ...failure, sourceKind: 'SOLO' };
    expect(
      (await service.issueCompensation(campaign.id, randomUUID())).sourceKey,
    ).toBe(`SOLO:${failure.sourceId}`);
    failure = { ...failure, sourceId: randomUUID(), eligible: false as true };
    await expect(
      service.issueCompensation(campaign.id, randomUUID()),
    ).rejects.toThrow();
    failure = undefined;
    await expect(
      service.issueCompensation(campaign.id, randomUUID()),
    ).rejects.toThrow();
  });
  it('rejects forged checkout owner, unfinished invoice, pending payment, minimum and category mismatch', async () => {
    const dto = policy();
    dto.categoryIds = [randomUUID()];
    const campaign = await createPublished(admin, dto),
      claim = await service.claim(customer, campaign.code);
    const apply = () =>
      service.apply(customer, {
        claimId: claim.id,
        scopeId: facts.scopeId,
        attemptId: randomUUID(),
      });
    await expect(apply()).rejects.toThrow();
    facts.items[0].categoryId = dto.categoryIds[0];
    facts.eligibleSubtotalVnd = 1;
    await expect(apply()).rejects.toThrow();
    facts.eligibleSubtotalVnd = 100000;
    facts.customerId = stranger.id;
    await expect(apply()).rejects.toThrow();
    facts.customerId = customer.id;
    facts.finalized = false as true;
    await expect(apply()).rejects.toThrow();
    facts.finalized = true;
    facts.paymentState = 'PENDING' as 'NOT_STARTED';
    await expect(apply()).rejects.toThrow();
  });
  it('validates campaign policy in service and enforces Admin/Customer roles', async () => {
    await expect(createPublished(customer, policy())).rejects.toThrow();
    await expect(
      createPublished(admin, { ...policy(), value: 101 }),
    ).rejects.toThrow();
    await expect(
      createPublished(admin, { ...policy(), endsAt: policy().startsAt }),
    ).rejects.toThrow();
    await expect(
      createPublished(admin, { ...policy(), quota: 0 }),
    ).rejects.toThrow();
    await expect(service.claim(admin, 'TEST100')).rejects.toThrow();
  });
  it('unknown and PERSONAL codes have the same public failure', async () => {
    await setup(VoucherKind.PERSONAL);
    const message = async (code: string) => {
      try {
        await service.claim(stranger, code);
      } catch (e) {
        return e.message;
      }
    };
    expect(await message('MISSING')).toBe(await message('TEST100'));
  });
  it('rejects expired or paused campaigns for fresh claim/apply', async () => {
    const { campaign, claim } = await setup();
    await service.setCampaignActive(admin, campaign.id, false);
    await expect(service.claim(stranger, campaign.code)).rejects.toThrow();
    await expect(
      service.apply(customer, {
        claimId: claim.id,
        scopeId: facts.scopeId,
        attemptId: randomUUID(),
      }),
    ).rejects.toThrow();
    await service.setCampaignActive(admin, campaign.id, true);
    vi.setSystemTime(new Date(policy().endsAt));
    await expect(service.claim(stranger, campaign.code)).rejects.toThrow();
  });
  it('wallet never lists another owner and contains the immutable policy', async () => {
    await setup();
    expect(await service.wallet(stranger)).toEqual([]);
    const wallet = await service.wallet(customer);
    expect(wallet).toHaveLength(1);
    expect(wallet[0].policySnapshot.components).toEqual(['LABOR', 'PARTS']);
    expect(wallet[0].campaign.endsAt).toEqual(new Date(policy().endsAt));
    expect(wallet[0].campaign.kind).toBe(VoucherKind.GENERAL);
  });
  it('default adapters fail closed', async () => {
    const adapter = new UnavailableVoucherEvidence();
    await expect(adapter.checkout(store.manager, customer.id, facts.scopeId)).rejects.toThrow();
    await expect(adapter.failure(store.manager, randomUUID())).rejects.toThrow();
    await expect(adapter.settlement(store.manager, randomUUID())).rejects.toThrow();
    await expect(adapter.canRelease(store.manager, randomUUID())).rejects.toThrow();
  });
  it('persists a composite canonical compensation source from the server adapter', async () => {
    await setup(VoucherKind.PERSONAL);
    const claim = store.rows(VoucherClaim)[0];
    expect(claim.sourceKind).toBe('VISIT_GROUP');
    expect(claim.sourceId).toBe(failure.sourceId);
    expect(claim.campaignKind).toBe(VoucherKind.PERSONAL);
  });
  it('normalizes verified source UUID casing before persisting the canonical source tuple', async () => {
    const campaign = await createPublished(
      admin,
      policy(VoucherKind.PERSONAL),
    );
    failure = {
      ...failure,
      sourceId: failure.sourceId.toUpperCase(),
      customerId: customer.id.toUpperCase(),
    };
    const issued = await service.issueCompensation(campaign.id, randomUUID());
    expect(issued.sourceId).toBe(failure.sourceId.toLowerCase());
    expect(issued.sourceKey).toBe(
      `VISIT_GROUP:${failure.sourceId.toLowerCase()}`,
    );
    expect(issued.customerId).toBe(customer.id);
  });
  it('handles internal failed incident events through authoritative evidence without trusting event source data', async () => {
    const campaign = await createPublished(
      admin,
      policy(VoucherKind.PERSONAL),
    );
    const event = {
      type: 'REPAIR_FAILURE_ELIGIBLE_V1' as const,
      incidentId: randomUUID(),
    };
    const first = await service.handleRepairFailure(campaign.id, event);
    const retry = await service.handleRepairFailure(campaign.id, {
      ...event,
      incidentId: randomUUID(),
    });
    expect(first.id).toBe(retry.id);
    expect(first.sourceId).toBe(failure.sourceId);
    await expect(
      service.handleRepairFailure(campaign.id, {
        ...event,
        type: 'CANCELLED' as any,
      }),
    ).rejects.toThrow();
    await expect(
      createPublished(
        { id: randomUUID(), role: Role.SERVICE_MANAGER },
        policy(),
      ),
    ).rejects.toThrow();
  });
  it('serializes only safe customer fields for wallet, claim, apply, release and retries', async () => {
    const { campaign, claim } = await setup();
    const storedClaim = store.rows(VoucherClaim)[0];
    storedClaim.sourceKey = 'VISIT_GROUP:private-source';
    storedClaim.providerId = 'private-provider';
    storedClaim.policySnapshot.internalFunding = 'private-funding';
    store.rows(VoucherCampaign)[0].providerId = 'private-provider';
    const assertSafe = (value: unknown) => {
      const json = JSON.stringify(value);
      for (const field of [
        'sourceKey',
        'customerId',
        'settlementId',
        'checkoutSnapshot',
        'providerId',
        'internalFunding',
        'createdAt',
        'updatedAt',
        'quota',
        'redeemed',
      ]) {
        expect(json).not.toContain(`"${field}":`);
      }
      expect(json).not.toContain('private-');
    };
    assertSafe(claim);
    const claimedAgain = await service.claim(customer, campaign.code);
    const wallet = await service.wallet(customer);
    assertSafe(claimedAgain);
    assertSafe(wallet);
    expect(claimedAgain.id).toBe(claim.id);
    expect(wallet[0].campaign.endsAt).toEqual(campaign.endsAt);
    const dto = {
      claimId: claim.id,
      scopeId: facts.scopeId,
      attemptId: randomUUID(),
    };
    const applied = await service.apply(customer, dto);
    assertSafe(applied);
    expect(applied.expiresAt).toEqual(new Date(Date.now() + APPLY_TTL_MS));
    const storedReservation = store.rows(VoucherReservation)[0];
    storedReservation.settlementId = 'private-settlement';
    storedReservation.providerId = 'private-provider';
    storedReservation.checkoutSnapshot.providerId = 'private-provider';
    assertSafe(await service.apply(customer, dto));
    const released = await service.release(customer, applied.id);
    expect(released.state).toBe(ReservationState.RELEASED);
    assertSafe(released);
    assertSafe(await service.release(customer, applied.id));
    // Projection must not delete the entity data needed by internal adapters.
    expect(store.rows(VoucherClaim)[0].sourceKey).toBe(
      'VISIT_GROUP:private-source',
    );
    expect(storedReservation.checkoutSnapshot.snapshotId).toBe(
      facts.snapshotId,
    );
    expect(storedReservation.settlementId).toBe('private-settlement');
  });
  it('keeps internal PERSONAL source and settlement evidence out of redeemed customer responses', async () => {
    const { campaign } = await setup(VoucherKind.PERSONAL);
    const claim = store.rows(VoucherClaim)[0];
    const dto = {
      claimId: claim.id,
      scopeId: facts.scopeId,
      attemptId: randomUUID(),
    };
    const applied = await service.apply(customer, dto);
    settlement = {
      settlementId: randomUUID(),
      reservationId: applied.id,
      customerId: customer.id,
      scopeId: facts.scopeId,
      snapshotId: facts.snapshotId,
      status: 'SETTLED',
      settledAt: new Date(),
    };
    const internal = await service.redeemSettled(settlement.settlementId);
    expect(internal.settlementId).toBe(settlement.settlementId);
    expect(internal.checkoutSnapshot.snapshotId).toBe(facts.snapshotId);
    const wallet = await service.wallet(customer);
    expect(wallet[0].status).toBe('REDEEMED');
    expect(wallet[0].campaign.kind).toBe(VoucherKind.PERSONAL);
    const replay = await service.apply(customer, dto);
    expect(replay.state).toBe(ReservationState.REDEEMED);
    const serialized = JSON.stringify({ wallet, replay });
    for (const secret of [
      claim.sourceKey,
      settlement.settlementId,
      facts.snapshotId,
      customer.id,
    ])
      expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('checkoutSnapshot');
    expect(serialized).not.toContain('sourceKey');
    expect(serialized).not.toContain('redeemed":');
    expect(
      store.rows(VoucherCampaign).find((row) => row.id === campaign.id)
        .redeemed,
    ).toBe(1);
  });
  it('stores fixed/capped policy snapshots without sharing input references or computing money', async () => {
    const input = {
      ...policy(),
      discount: VoucherDiscount.FIXED,
      value: 20000,
      categoryIds: [facts.items[0].categoryId],
    };
    const campaign = await createPublished(admin, input);
    const claim = await service.claim(customer, campaign.code);
    input.categoryIds.length = 0;
    campaign.policy.value = 99999;
    const reservation = await service.apply(customer, {
      claimId: claim.id,
      scopeId: facts.scopeId,
      attemptId: randomUUID(),
    });
    expect(reservation.policySnapshot.value).toBe(20000);
    expect(reservation.policySnapshot.capVnd).toBe(50000);
    expect(reservation.policySnapshot.categoryIds).toEqual([
      facts.items[0].categoryId,
    ]);
    expect(reservation).not.toHaveProperty('customerDue');
  });
  it('one customer can receive compensation for two distinct eligible visits', async () => {
    const { campaign, claim } = await setup(VoucherKind.PERSONAL);
    failure = { ...failure, sourceId: randomUUID() };
    const second = await service.issueCompensation(campaign.id, randomUUID());
    expect(second.id).not.toBe(claim.id);
    expect(store.rows(VoucherClaim)).toHaveLength(2);
  });
  it('does not reissue a failed visit under another campaign', async () => {
    await setup(VoucherKind.PERSONAL);
    const other = await createPublished(admin, {
      ...policy(VoucherKind.PERSONAL),
      code: 'OTHER',
    });
    await expect(
      service.issueCompensation(other.id, randomUUID()),
    ).rejects.toThrow();
    expect(store.rows(VoucherClaim)).toHaveLength(1);
  });
  it('prevents GENERAL reuse after settlement and a second voucher on a live checkout', async () => {
    const { claim, dto } = await reserve();
    const other = await createPublished(admin, {
      ...policy(),
      code: 'OTHER',
    });
    const otherClaim = await service.claim(customer, other.code);
    await expect(
      service.apply(customer, {
        ...dto,
        claimId: otherClaim.id,
        attemptId: randomUUID(),
      }),
    ).rejects.toThrow();
    await service.redeemSettled(settlement.settlementId);
    await expect(
      service.apply(customer, {
        claimId: claim.id,
        scopeId: randomUUID(),
        attemptId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(1);
  });
  it('returns the live hold when the same voucher is applied again to the same checkout', async () => {
    const { claim, dto } = await reserve();
    const again = await service.apply(customer, { ...dto, attemptId: randomUUID() });
    expect(store.rows(VoucherReservation)).toHaveLength(1);
    expect(again.id).toBe(store.rows(VoucherReservation)[0].id);
    await expect(
      service.apply(customer, { claimId: claim.id, scopeId: randomUUID(), attemptId: randomUUID() }),
    ).rejects.toThrow();
  });
  it('expires an overdue hold on demand, never a live one or one with a payment possibly in flight', async () => {
    const { reservation } = await reserve();
    const state = () => store.rows(VoucherReservation).find((row) => row.id === reservation.id)!.state;
    await service.expireOverdueForScope(store.manager, facts.scopeId);
    expect(state()).toBe('RESERVED');
    vi.setSystemTime(new Date(Date.now() + APPLY_TTL_MS + 1000));
    releasable = false;
    await service.expireOverdueForScope(store.manager, facts.scopeId);
    expect(state()).toBe('RESERVED');
    releasable = true;
    await service.expireOverdueForScope(store.manager, facts.scopeId);
    expect(state()).toBe('EXPIRED');
  });
  it('reads back no hold once it is overdue, so an app that lost its copy is not stuck', async () => {
    await reserve();
    vi.setSystemTime(new Date(Date.now() + APPLY_TTL_MS + 1000));
    await expect(service.getHold(customer, facts.scopeId)).resolves.toBeNull();
  });
  it('fails closed for service scope mismatch and malformed checkout facts', async () => {
    const campaign = await createPublished(admin, {
      ...policy(),
      serviceIds: [randomUUID()],
    });
    const claim = await service.claim(customer, campaign.code);
    const dto = {
      claimId: claim.id,
      scopeId: facts.scopeId,
      attemptId: randomUUID(),
    };
    await expect(service.apply(customer, dto)).rejects.toThrow();
    facts = undefined;
    await expect(service.apply(customer, dto)).rejects.toThrow();
    expect(store.rows(VoucherReservation)).toHaveLength(0);
  });
  it('rolls back reservation and redemption changes when durable audit insert fails', async () => {
    const { dto } = await reserve();
    const save = store.manager.save.bind(store.manager);
    vi.spyOn(store.manager, 'save').mockImplementation(
      async (type: any, row: any) => {
        if (type === VoucherAudit) throw new Error('audit unavailable');
        return save(type, row);
      },
    );
    await expect(
      service.redeemSettled(settlement.settlementId),
    ).rejects.toThrow('audit unavailable');
    expect(store.rows(VoucherCampaign)[0].redeemed).toBe(0);
    expect(store.rows(VoucherReservation)[0].state).toBe(
      ReservationState.RESERVED,
    );
    expect(store.rows(VoucherClaim)[0].redeemedAt).toBeNull();
    await expect(
      service.release(customer, store.rows(VoucherReservation)[0].id),
    ).rejects.toThrow('audit unavailable');
    expect((await service.apply(customer, dto)).state).toBe(
      ReservationState.RESERVED,
    );
  });
});
