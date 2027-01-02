import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { createHash } from 'node:crypto';
import { isUUID, validateSync } from 'class-validator';
import { DataSource, EntityManager, In, IsNull, JsonContains } from 'typeorm';
import { AccountStatus, Role } from '../../shared/enums';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { User } from '../users/entities/user.entity';
import { VisitGroup } from '../visit-groups/entities/visit-group.entity';
import { startBackgroundJob } from '../../common/background-job';
import { REPAIR_FAILURE_ACTION } from '../service-orders/repair-failure-incident';
import { VoucherEvidence } from './voucher.ports';
import { loadVoucherPreviewInvoices } from './voucher-checkout-preview';
import { closeAbandonedVoucherVnpay } from './voucher-provider-ledger';
import { calculateVoucherFundedPrice } from './voucher-funded-price';
import { assertVoucherFundingSchemaReady } from './voucher-funding-readiness';
import { isFixHomeUserId } from './voucher-user-id';
import {
  APPLY_TTL_MS,
  CheckoutFacts,
  ReservationState,
  VoucherActor,
  VoucherDiscount,
  VoucherKind,
  VoucherCampaignState,
  RepairFailureVoucherEvent,
} from './voucher.types';
import { ApplyVoucherDto, CreateVoucherCampaignDto, GrantPersonalVoucherBatchDto, GrantPersonalVoucherDto, ListVoucherGrantsQueryDto, MAX_GRANT_BATCH, UpdateVoucherCampaignDto, VoucherCampaignLifecycleDto, VoucherCampaignTermsDto } from './dto/voucher.dto';
import {
  AdminVoucherGrantPageDto,
  VoucherGrantBatchResultDto,
  VoucherGrantRevokeResultDto,
  VoucherGrantSkipDto,
} from './dto/admin-voucher-grant-response.dto';
import { VN_FROM, VN_TO, foldVietnamese } from '../technicians/admin-technicians.service';
import { phoneSearchDigits } from '../../shared/utils/list-search';
import {
  CustomerVoucherClaimDto,
  CustomerGeneralVoucherDto,
  CustomerVoucherReservationDto,
  customerClaim,
  customerGeneralVoucher,
  customerReservation,
} from './dto/customer-voucher-response.dto';
import {
  VoucherAudit,
  VoucherCampaign,
  VoucherClaim,
  VoucherReservation,
} from './entities/voucher.entity';
import { VoucherFundingEntry, VoucherPaymentLink } from './entities/voucher-funding.entity';
import { collectibleAfterVoucher, linkCollected } from './voucher-collectible';
import { allocateVoucherFunding } from './voucher-funding-allocation';
import { GUARANTEE_SETTLER, type GuaranteeSettler } from '../booking-guarantee/booking-guarantee';

/** Audit action that closes a voucher Admin granted by hand (voucher rows cannot be deleted). */
export const REVOKE_GRANT = 'REVOKE_GRANT';
/** Audit action that removes a campaign from Admin's list (campaign rows cannot be deleted). */
export const DELETE_CAMPAIGN = 'DELETE_CAMPAIGN';
const GRANT_ALREADY_HELD = 'Khách này đang có voucher của chiến dịch này và chưa dùng.';

@Injectable()
export class VouchersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VouchersService.name);
  private compensationTimer: NodeJS.Timeout | null = null;
  onModuleInit(): void {
    this.compensationTimer = startBackgroundJob('repair compensation sweep', this.logger, () => this.sweepRepairCompensation());
  }
  onModuleDestroy(): void {
    if (this.compensationTimer) clearInterval(this.compensationTimer);
  }
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    @Inject(VoucherEvidence) private readonly evidence: VoucherEvidence,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async createCampaign(
    actor: VoucherActor,
    dto: CreateVoucherCampaignDto,
  ): Promise<VoucherCampaign> {
    this.role(actor, Role.ADMIN);
    this.validateCommand(CreateVoucherCampaignDto, dto);
    const { commandId: inputCommandId, ...terms } = dto;
    const commandId = inputCommandId?.toLowerCase();
    const input = this.campaignInput(terms);
    const fingerprint = this.commandFingerprint('CREATE_CAMPAIGN', this.campaignTerms(input));
    return this.transaction(async (manager) => {
      if (commandId) {
        const receipt = await manager.findOne(VoucherAudit, { where: { snapshot: JsonContains({ commandId }) } });
        if (receipt) {
          if (receipt.actorId !== actor.id || receipt.snapshot.fingerprint !== fingerprint) this.campaignConflict();
          return this.lockCampaign(manager, receipt.resourceId);
        }
      }
      await this.assertCodeFree(manager, input.code);
      const campaign = await manager.save(
        VoucherCampaign,
        manager.create(VoucherCampaign, {
          ...this.campaignTerms(input),
          status: VoucherCampaignState.DRAFT,
          publishedAt: null,
          version: 1,
          active: false,
          redeemed: 0,
        }),
      );
      await this.audit(manager, actor.id, 'CREATE_CAMPAIGN', campaign.id, {
        policy: campaign.policy,
        quota: campaign.quota,
        status: campaign.status,
        version: campaign.version,
        ...(commandId ? { commandId, fingerprint } : {}),
      });
      return campaign;
    });
  }

  private campaignInput(dto: VoucherCampaignTermsDto): VoucherCampaignTermsDto {
    const input = plainToInstance(VoucherCampaignTermsDto, dto);
    if (
      validateSync(input, { whitelist: true, forbidNonWhitelisted: true })
        .length ||
      !input.name.trim() ||
      (input.autoCompensation === true && input.kind !== VoucherKind.PERSONAL) ||
      (input.discount === VoucherDiscount.PERCENT && input.value > 100) ||
      +new Date(input.endsAt) <= +new Date(input.startsAt)
    ) {
      throw new BadRequestException(
        'Thông tin chương trình ưu đãi không hợp lệ.',
      );
    }
    return input;
  }

  private campaignTerms(input: VoucherCampaignTermsDto): Partial<VoucherCampaign> {
    return {
      code: input.code,
      name: input.name.trim(),
      kind: input.kind,
      startsAt: new Date(input.startsAt),
      endsAt: new Date(input.endsAt),
      autoCompensation: input.autoCompensation === true,
      quota: input.quota,
      perCustomerLimit: input.perCustomerLimit ?? 1,
      policy: {
        discount: input.discount,
        value: input.value,
        capVnd: input.capVnd ?? null,
        minimumVnd: input.minimumVnd,
        categoryIds: [...input.categoryIds],
        serviceIds: [...input.serviceIds],
        components: ['LABOR', 'PARTS'],
      },
    };
  }

  async getCampaign(actor: VoucherActor, campaignId: string): Promise<VoucherCampaign> {
    this.role(actor, Role.ADMIN);
    return this.transaction(manager => this.lockCampaign(manager, campaignId));
  }

  async updateCampaign(actor: VoucherActor, campaignId: string, dto: UpdateVoucherCampaignDto): Promise<VoucherCampaign> {
    this.role(actor, Role.ADMIN);
    this.validateCommand(UpdateVoucherCampaignDto, dto);
    const { version, commandId: inputCommandId, ...terms } = dto;
    const commandId = inputCommandId.toLowerCase();
    const input = this.campaignInput(terms);
    const fingerprint = this.commandFingerprint('EDIT_CAMPAIGN', { version, ...this.campaignTerms(input) });
    return this.transaction(async manager => {
      const campaign = await this.lockCampaign(manager, campaignId);
      if (await this.campaignReplay(manager, campaign.id, commandId, fingerprint, actor.id)) return campaign;
      if (campaign.version !== version) this.campaignConflict();
      await this.assertDraft(manager, campaign);
      await this.assertCodeFree(manager, input.code, campaign.id);
      const before = { ...this.campaignTermsFromEntity(campaign), version: campaign.version };
      Object.assign(campaign, this.campaignTerms(input));
      campaign.version++;
      await manager.save(VoucherCampaign, campaign);
      await this.audit(manager, actor.id, 'EDIT_CAMPAIGN', campaign.id, {
        commandId, fingerprint, before, after: { ...this.campaignTermsFromEntity(campaign), version: campaign.version },
      });
      return campaign;
    });
  }

  async transitionCampaign(actor: VoucherActor, campaignId: string, dto: VoucherCampaignLifecycleDto): Promise<VoucherCampaign> {
    this.role(actor, Role.ADMIN);
    this.validateCommand(VoucherCampaignLifecycleDto, dto);
    const commandId = dto.commandId.toLowerCase();
    const fingerprint = this.commandFingerprint('CAMPAIGN_LIFECYCLE', { version: dto.version, status: dto.status });
    return this.transaction(async manager => {
      const campaign = await this.lockCampaign(manager, campaignId);
      if (await this.campaignReplay(manager, campaign.id, commandId, fingerprint, actor.id)) return campaign;
      if (campaign.version !== dto.version) this.campaignConflict();
      await this.changeCampaignState(manager, campaign, dto.status);
      await this.audit(manager, actor.id, 'CAMPAIGN_LIFECYCLE', campaign.id, {
        commandId, fingerprint, status: campaign.status, version: campaign.version,
      });
      return campaign;
    });
  }

  private validateCommand<T extends object>(type: new () => T, dto: T): void {
    if (!dto || validateSync(plainToInstance(type, dto), { whitelist: true, forbidNonWhitelisted: true }).length)
      throw new BadRequestException('Thông tin cập nhật chương trình không hợp lệ.');
  }

  private commandFingerprint(action: string, input: object): string {
    return createHash('sha256').update(JSON.stringify({ action, input })).digest('hex');
  }

  private campaignTermsFromEntity(campaign: VoucherCampaign) {
    return { code: campaign.code, name: campaign.name, kind: campaign.kind, policy: campaign.policy,
      startsAt: campaign.startsAt, endsAt: campaign.endsAt, quota: campaign.quota, perCustomerLimit: campaign.perCustomerLimit, autoCompensation: campaign.autoCompensation };
  }

  private async campaignReplay(manager: EntityManager, id: string, commandId: string, fingerprint: string, actorId: string): Promise<boolean> {
    const audit = await manager.findOne(VoucherAudit, { where: { snapshot: JsonContains({ commandId }) } });
    if (!audit) return false;
    if (audit.resourceId !== id || audit.snapshot.fingerprint !== fingerprint || audit.actorId !== actorId) this.campaignConflict();
    return true;
  }

  private async assertDraft(manager: EntityManager, campaign: VoucherCampaign): Promise<void> {
    if (campaign.status !== VoucherCampaignState.DRAFT || campaign.publishedAt !== null || campaign.active || campaign.redeemed !== 0 ||
        await manager.count(VoucherClaim, { where: { campaignId: campaign.id } }) ||
        await manager.count(VoucherReservation, { where: { campaignId: campaign.id } })) this.campaignConflict();
  }

  private async changeCampaignState(manager: EntityManager, campaign: VoucherCampaign, target: 'PUBLISHED' | 'PAUSED' | 'ARCHIVED'): Promise<void> {
    const old = campaign.status;
    const allowed = old === VoucherCampaignState.DRAFT ? ['PUBLISHED', 'ARCHIVED'] :
      old === VoucherCampaignState.PUBLISHED ? ['PAUSED', 'ARCHIVED'] :
      old === VoucherCampaignState.PAUSED ? ['PUBLISHED', 'ARCHIVED'] : [];
    if (!allowed.includes(target)) this.campaignConflict();
    if (old === VoucherCampaignState.DRAFT) {
      await this.assertDraft(manager, campaign);
      if (target === 'PUBLISHED') campaign.publishedAt = await this.now(manager);
    }
    if (target === 'PUBLISHED' && campaign.autoCompensation && await manager.findOne(VoucherCampaign, {
      where: { autoCompensation: true, active: true },
    })) this.campaignConflict();
    campaign.status = target as VoucherCampaignState;
    campaign.active = target === 'PUBLISHED';
    campaign.version++;
    await manager.save(VoucherCampaign, campaign);
  }

  private campaignConflict(): never {
    throw new ConflictException('Chương trình đã thay đổi hoặc không cho phép thao tác này. Vui lòng tải lại.');
  }

  async setCampaignActive(
    actor: VoucherActor,
    campaignId: string,
    active: boolean,
  ): Promise<VoucherCampaign> {
    this.role(actor, Role.ADMIN);
    if (typeof active !== 'boolean')
      throw new BadRequestException('Trạng thái không hợp lệ.');
    return this.transaction(async (manager) => {
      const campaign = await this.lockCampaign(manager, campaignId);
      if (![VoucherCampaignState.PUBLISHED, VoucherCampaignState.PAUSED].includes(campaign.status)) this.campaignConflict();
      if (campaign.active !== active) {
        await this.changeCampaignState(manager, campaign, active ? 'PUBLISHED' : 'PAUSED');
        await this.audit(
          manager,
          actor.id,
          'SET_CAMPAIGN_ACTIVE',
          campaign.id,
          { active, status: campaign.status, version: campaign.version },
        );
      }
      return campaign;
    });
  }

  async listCampaigns(actor: VoucherActor): Promise<VoucherCampaign[]> {
    this.role(actor, Role.ADMIN);
    return this.transaction(async (manager) => {
      const deleted = await this.deletedCampaignIds(manager);
      const campaigns = await manager.find(VoucherCampaign, {
        where: {},
        order: { createdAt: 'DESC' },
        take: 100 + deleted.size,
      });
      return campaigns.filter((campaign) => !deleted.has(campaign.id)).slice(0, 100);
    });
  }

  /**
   * Admin deletes a campaign (PO 08/12/2026). Campaign rows are voucher history the database keeps,
   * so the campaign is archived (no new save, grant or use) and an audit row takes it off Admin's list
   * and takes its unused vouchers out of customers' wallets. Paid orders, invoices, technician
   * earnings and the voucher funding ledger are not touched. Refused while a customer is paying with it.
   */
  async deleteCampaign(actor: VoucherActor, campaignId: string): Promise<{ id: string; deleted: true }> {
    this.role(actor, Role.ADMIN);
    return this.transaction(async (manager) => {
      const campaign = await this.lockCampaign(manager, campaignId);
      if ((await this.deletedCampaignIds(manager, [campaign.id])).has(campaign.id)) return { id: campaign.id, deleted: true as const };
      await this.expireLocked(manager, campaign.id, await this.now(manager));
      if (await manager.findOne(VoucherReservation, { where: { campaignId: campaign.id, state: ReservationState.RESERVED } }))
        throw new ConflictException('Đang có khách dùng ưu đãi này để thanh toán. Thử lại sau ít phút.');
      const before = campaign.status;
      if (campaign.status !== VoucherCampaignState.ARCHIVED) await this.changeCampaignState(manager, campaign, 'ARCHIVED');
      await this.audit(manager, actor.id, DELETE_CAMPAIGN, campaign.id, { code: campaign.code, before, version: campaign.version });
      return { id: campaign.id, deleted: true as const };
    });
  }

  private async deletedCampaignIds(manager: EntityManager, campaignIds?: string[]): Promise<Set<string>> {
    if (campaignIds && !campaignIds.length) return new Set();
    const rows = await manager.find(VoucherAudit, {
      where: campaignIds ? { action: DELETE_CAMPAIGN, resourceId: In(campaignIds) } : { action: DELETE_CAMPAIGN },
    });
    return new Set(rows.map((row) => row.resourceId));
  }

  async wallet(actor: VoucherActor): Promise<CustomerVoucherClaimDto[]> {
    this.role(actor, Role.CUSTOMER);
    return this.transaction(async (manager) => {
      const all = await manager.find(VoucherClaim, {
        where: { customerId: actor.id },
        order: { createdAt: 'DESC' },
        take: 100,
      });
      // A voucher Admin granted is single use: once paid with, or once Admin deleted it, it leaves the wallet (PO 08/12/2026).
      const revoked = await this.revokedClaimIds(manager, all.filter((claim) => claim.sourceKind === 'ADMIN_GRANT').map((claim) => claim.id));
      const claims = all.filter((claim) => !revoked.has(claim.id) && !(claim.sourceKind === 'ADMIN_GRANT' && claim.redeemedAt));
      if (!claims.length) return [];
      const deleted = await this.deletedCampaignIds(manager, [...new Set(claims.map((claim) => claim.campaignId))]);
      const kept = claims.filter((claim) => claim.redeemedAt || !deleted.has(claim.campaignId));
      if (!kept.length) return [];
      const campaigns = await manager.find(VoucherCampaign, {
        where: {
          id: In([...new Set(kept.map((claim) => claim.campaignId))]),
        },
      });
      const byId = new Map(
        campaigns.map((campaign) => [campaign.id, campaign]),
      );
      return kept.map((claim) => {
        const campaign = byId.get(claim.campaignId);
        if (!campaign) this.unavailable();
        return customerClaim(claim, campaign);
      });
    });
  }

  async browseGeneral(actor: VoucherActor): Promise<CustomerGeneralVoucherDto[]> {
    this.role(actor, Role.CUSTOMER);
    return this.transaction(async (manager) => {
      const now = await this.now(manager);
      const campaigns = await manager.find(VoucherCampaign, {
        where: { kind: VoucherKind.GENERAL, active: true },
        order: { createdAt: 'DESC' },
      });
      const claims = await manager.find(VoucherClaim, { where: { customerId: actor.id } });
      const claimed = new Set(claims.map((claim) => claim.campaignId));
      return campaigns
        .filter((campaign) => !claimed.has(campaign.id) && +campaign.startsAt <= +now && +now < +campaign.endsAt)
        .slice(0, 100)
        .map(customerGeneralVoucher);
    });
  }

  async grantPersonal(
    actor: VoucherActor,
    campaignId: string,
    dto: GrantPersonalVoucherDto,
  ): Promise<CustomerVoucherClaimDto> {
    this.role(actor, Role.ADMIN);
    if (!dto || !isFixHomeUserId(dto.customerId) || !isUUID(dto.grantId, '4'))
      throw new BadRequestException('Mã cấp ưu đãi không hợp lệ.');
    return this.transaction(async (manager) => {
      const { campaign, claims, skipped } = await this.grantLocked(manager, actor, campaignId, [dto]);
      if (skipped[0]?.reason === 'NOT_ELIGIBLE') throw new NotFoundException('Không tìm thấy khách hàng đủ điều kiện.');
      if (skipped[0]?.reason === 'ALREADY_GRANTED') throw new ConflictException(GRANT_ALREADY_HELD);
      return customerClaim(claims[0], campaign);
    });
  }

  /**
   * One PERSONAL campaign to several chosen customers (PO 08/12/2026). All or nothing for capacity:
   * when the campaign cannot cover every new voucher, nothing is granted. Customers who are not
   * active customers, or still hold an unused voucher of this campaign, are skipped and reported.
   */
  async grantPersonalBatch(
    actor: VoucherActor,
    campaignId: string,
    dto: GrantPersonalVoucherBatchDto,
  ): Promise<VoucherGrantBatchResultDto> {
    this.role(actor, Role.ADMIN);
    const grants = dto?.grants;
    if (!Array.isArray(grants) || !grants.length || grants.length > MAX_GRANT_BATCH ||
        grants.some((g) => !g || !isFixHomeUserId(g.customerId) || !isUUID(g.grantId, '4')))
      throw new BadRequestException('Danh sách cấp ưu đãi không hợp lệ.');
    const customers = grants.map((g) => g.customerId.toLowerCase());
    const grantIds = grants.map((g) => g.grantId.toLowerCase());
    if (new Set(customers).size !== customers.length || new Set(grantIds).size !== grantIds.length)
      throw new BadRequestException('Mỗi khách hàng chỉ chọn một lần trong một lượt cấp.');
    return this.transaction(async (manager) => {
      const { claims, skipped } = await this.grantLocked(manager, actor, campaignId, grants);
      return {
        granted: claims.map((claim) => ({ customerId: claim.customerId, claimId: claim.id })),
        skipped,
      };
    });
  }

  private async grantLocked(
    manager: EntityManager,
    actor: VoucherActor,
    campaignId: string,
    grants: GrantPersonalVoucherDto[],
  ): Promise<{ campaign: VoucherCampaign; claims: VoucherClaim[]; skipped: VoucherGrantSkipDto[] }> {
    const campaign = await this.lockCampaign(manager, campaignId);
    if (campaign.kind !== VoucherKind.PERSONAL) this.unavailable();
    const claims: VoucherClaim[] = [];
    const skipped: VoucherGrantSkipDto[] = [];
    const fresh: { customerId: string; grantId: string }[] = [];
    for (const grant of grants) {
      const customerId = grant.customerId.toLowerCase();
      const grantId = grant.grantId.toLowerCase();
      // A retried grant ID reads back the voucher it already made, whatever happened since.
      const existing = await manager.findOne(VoucherClaim, {
        where: { sourceKind: 'ADMIN_GRANT', sourceId: grantId },
      });
      if (existing) {
        if (existing.campaignId !== campaign.id || existing.customerId !== customerId) this.conflict();
        claims.push(existing);
      } else fresh.push({ customerId, grantId });
    }
    if (!fresh.length) return { campaign, claims, skipped };
    this.available(campaign, await this.now(manager));
    const ids = fresh.map((g) => g.customerId);
    const eligible = new Set((await manager.find(User, {
      where: { id: In(ids), role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true },
    })).map((user) => user.id));
    const held = await manager.find(VoucherClaim, {
      where: { campaignId: campaign.id, customerId: In(ids), redeemedAt: IsNull() },
    });
    const revoked = await this.revokedClaimIds(manager, held.map((claim) => claim.id));
    const holding = new Set(held.filter((claim) => !revoked.has(claim.id)).map((claim) => claim.customerId));
    const issue = fresh.filter((g) => {
      if (!eligible.has(g.customerId)) skipped.push({ customerId: g.customerId, reason: 'NOT_ELIGIBLE' });
      else if (holding.has(g.customerId)) skipped.push({ customerId: g.customerId, reason: 'ALREADY_GRANTED' });
      else return true;
      return false;
    });
    if (issue.length) {
      // Every unused voucher still out there may be paid with, so the campaign must cover them all.
      const outstanding = await manager.count(VoucherClaim, { where: { campaignId: campaign.id, redeemedAt: IsNull() } });
      const revokedCount = await manager.count(VoucherAudit, {
        where: { action: REVOKE_GRANT, snapshot: JsonContains({ campaignId: campaign.id }) },
      });
      const room = campaign.quota - campaign.redeemed - (outstanding - revokedCount);
      if (issue.length > room)
        throw new ConflictException(room > 0
          ? `Chiến dịch chỉ còn ${room} lượt cấp, chưa cấp cho ai. Bỏ bớt khách hoặc dùng chiến dịch khác.`
          : 'Chiến dịch đã hết lượt cấp, chưa cấp cho ai. Dùng chiến dịch khác.');
      for (const g of issue)
        claims.push(await this.newClaim(manager, campaign, g.customerId, `ADMIN_GRANT:${g.grantId}`, actor.id));
    }
    return { campaign, claims, skipped };
  }

  /** Vouchers Admin granted by hand, newest first; deleted ones are left out. Search by name, email or phone. */
  async listGrants(actor: VoucherActor, query: ListVoucherGrantsQueryDto): Promise<AdminVoucherGrantPageDto> {
    this.role(actor, Role.ADMIN);
    const page = Number.isSafeInteger(query?.page) && query.page > 0 ? query.page : 1;
    const limit = Number.isSafeInteger(query?.limit) && query.limit > 0 ? Math.min(query.limit, 100) : 20;
    if (query?.campaignId !== undefined) this.uuid(query.campaignId);
    const params: unknown[] = [REVOKE_GRANT, DELETE_CAMPAIGN];
    const where = [`c.source_kind = 'ADMIN_GRANT'`,
      `NOT EXISTS (SELECT 1 FROM voucher_audit a WHERE a.action = $1 AND a.resource_id = c.id)`,
      `NOT EXISTS (SELECT 1 FROM voucher_audit d WHERE d.action = $2 AND d.resource_id = c.campaign_id)`];
    if (query?.campaignId) { params.push(query.campaignId.toLowerCase()); where.push(`c.campaign_id = $${params.length}`); }
    if (query?.status === 'USED') where.push('c.redeemed_at IS NOT NULL');
    if (query?.status === 'UNUSED') where.push('c.redeemed_at IS NULL');
    // eslint-disable-next-line no-control-regex
    const folded = foldVietnamese((query?.search ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim());
    if (folded) {
      params.push(VN_FROM, VN_TO, `%${folded.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`);
      const [from, to, like] = [params.length - 2, params.length - 1, params.length];
      const text = ['u.full_name', 'u.email', 'u.phone_number'].map((column) =>
        `translate(lower(COALESCE(${column}, '')), $${from}, $${to}) LIKE $${like} ESCAPE '\\'`);
      const digits = phoneSearchDigits(query?.search);
      if (digits) {
        params.push(`%${digits}%`);
        text.push(`regexp_replace(COALESCE(u.phone_number, ''), '[^0-9]', '', 'g') LIKE $${params.length}`);
      }
      where.push(`(${text.join(' OR ')})`);
    }
    params.push(limit, (page - 1) * limit);
    const rows: Record<string, any>[] = await this.dataSource.query(`
      SELECT c.id, c.created_at AS "grantedAt", c.redeemed_at AS "usedAt",
        v.id AS "campaignId", v.code, v.name, v.policy, v.ends_at AS "endsAt", v.status,
        u.id AS "customerId", u.full_name AS "fullName", u.email, u.phone_number AS "phoneNumber",
        EXISTS (SELECT 1 FROM voucher_reservations r WHERE r.claim_id = c.id AND r.state = 'RESERVED') AS holding,
        clock_timestamp() AS now, count(*) OVER () AS total
      FROM voucher_claims c
      JOIN voucher_campaigns v ON v.id = c.campaign_id
      JOIN users u ON u.id = c.customer_id
      WHERE ${where.join(' AND ')}
      ORDER BY c.created_at DESC, c.id
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const total = Number(rows[0]?.total ?? 0);
    return {
      data: rows.map((row) => ({
        id: row.id,
        grantedAt: row.grantedAt,
        usedAt: row.usedAt ?? null,
        state: row.usedAt ? 'USED'
          : row.status === VoucherCampaignState.ARCHIVED || +new Date(row.endsAt) <= +new Date(row.now) ? 'EXPIRED' : 'UNUSED',
        holding: row.holding === true,
        campaign: {
          id: row.campaignId, code: row.code, name: row.name,
          discount: row.policy.discount, value: row.policy.value, capVnd: row.policy.capVnd ?? null,
          minimumVnd: row.policy.minimumVnd, endsAt: row.endsAt, status: row.status,
        },
        customer: { id: row.customerId, fullName: row.fullName, email: row.email ?? null, phoneNumber: row.phoneNumber ?? null },
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Deletes a voucher Admin granted that the customer has not used. Voucher history is append-only in
   * the database, so the voucher is closed by an audit row: it leaves the wallet and can no longer be applied.
   */
  async revokeGrant(actor: VoucherActor, claimId: string): Promise<VoucherGrantRevokeResultDto> {
    this.role(actor, Role.ADMIN);
    this.uuid(claimId);
    return this.transaction(async (manager) => {
      const initial = await manager.findOne(VoucherClaim, { where: { id: claimId, sourceKind: 'ADMIN_GRANT' } });
      if (!initial) throw new NotFoundException('Không tìm thấy voucher đã cấp.');
      // Same lock as apply: a customer cannot start paying with it while it is being deleted.
      const campaign = await this.lockCampaign(manager, initial.campaignId);
      if ((await this.revokedClaimIds(manager, [claimId])).has(claimId)) return { id: claimId, revoked: true as const };
      const claim = await manager.findOne(VoucherClaim, { where: { id: claimId } });
      if (!claim || claim.redeemedAt) throw new ConflictException('Khách đã dùng voucher này nên không xoá được.');
      await this.expireLocked(manager, campaign.id, await this.now(manager));
      if (await manager.findOne(VoucherReservation, { where: { claimId, state: ReservationState.RESERVED } }))
        throw new ConflictException('Khách đang dùng voucher này để thanh toán. Thử lại sau ít phút.');
      await this.audit(manager, actor.id, REVOKE_GRANT, claimId, { campaignId: campaign.id, customerId: claim.customerId });
      return { id: claimId, revoked: true as const };
    });
  }

  private async revokedClaimIds(manager: EntityManager, claimIds: string[]): Promise<Set<string>> {
    if (!claimIds.length) return new Set();
    const rows = await manager.find(VoucherAudit, { where: { action: REVOKE_GRANT, resourceId: In(claimIds) } });
    return new Set(rows.map((row) => row.resourceId));
  }

  async claim(
    actor: VoucherActor,
    code: string,
  ): Promise<CustomerVoucherClaimDto> {
    this.role(actor, Role.CUSTOMER);
    if (typeof code !== 'string' || !/^[A-Z0-9_-]{3,40}$/.test(code))
      this.unavailable();
    return this.transaction(async (manager) => {
      // No public PERSONAL lookup: guessed codes and nonexistent codes have identical errors.
      const campaign = await manager.findOne(VoucherCampaign, {
        where: { code, kind: VoucherKind.GENERAL },
        lock: { mode: 'pessimistic_write' },
      });
      if (!campaign) this.unavailable();
      this.available(campaign, await this.now(manager));
      // BUG 62: one unused claim at a time; a new one only after the previous was used, up to the
      // campaign's per-customer limit. The campaign row lock above serialises concurrent claims.
      const mine = await manager.find(VoucherClaim, {
        where: { campaignId: campaign.id, customerId: actor.id },
        order: { createdAt: 'DESC' },
      });
      const unused = mine.find((c) => !c.redeemedAt);
      if (unused) return customerClaim(unused, campaign);
      if (mine.length >= (campaign.perCustomerLimit ?? 1))
        throw new ConflictException(mine.length === 1 ? 'Bạn đã dùng ưu đãi này. Mỗi khách chỉ được dùng một lần.' : `Bạn đã dùng hết ${mine.length} lần của ưu đãi này.`);
      const claim = await this.newClaim(manager, campaign, actor.id, null, actor.id);
      return customerClaim(claim, campaign);
    });
  }

  /** Internal repair-incident hook. Never exposed as a customer endpoint.
   * Adapter resolves ownership/eligibility and canonical group/solo identity from persisted evidence. */
  async handleRepairFailure(
    campaignId: string,
    event: RepairFailureVoucherEvent,
  ): Promise<VoucherClaim> {
    if (!event || event.type !== 'REPAIR_FAILURE_ELIGIBLE_V1')
      throw new BadRequestException('Thông tin sự cố không hợp lệ.');
    return this.issueCompensation(campaignId, event.incidentId);
  }

  /** Called after the repair transaction commits and by the catch-up sweep. */
  async issueAutoCompensation(incidentId: string): Promise<VoucherClaim> {
    this.uuid(incidentId);
    const campaign = await this.transaction(async (manager) =>
      manager.findOne(VoucherCampaign, { where: { kind: VoucherKind.PERSONAL, autoCompensation: true, active: true } }),
    );
    if (!campaign) throw new ServiceUnavailableException('Chưa cấu hình chương trình bù sửa chữa cho quản trị viên.');
    return this.issueCompensation(campaign.id, incidentId);
  }

  /** The strict repair audit receipt is the durable catch-up source after a failed dispatch. */
  async sweepRepairCompensation(): Promise<void> {
    const campaign = await this.dataSource.manager.findOne(VoucherCampaign, {
      where: { kind: VoucherKind.PERSONAL, autoCompensation: true, active: true },
    });
    if (!campaign) {
      this.logger.warn('Admin configuration missing: active PERSONAL autoCompensation campaign');
      return;
    }
    const incidents: { incidentId: string }[] = await this.dataSource.query(`
      SELECT DISTINCT ON (COALESCE(b.visit_group_id, o.id)) a.after->>'incidentId' AS "incidentId"
      FROM audit_logs a
      JOIN service_orders o ON o.id::text = a.resource_id
      JOIN bookings b ON b.id = o.booking_id
      WHERE a.action = $1 AND a.resource_type = 'service_order' AND a.created_at >= $2
        AND a.after->>'version' = '1'
        AND a.after->>'incidentId' IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM voucher_claims c
          WHERE c.source_kind = CASE WHEN b.visit_group_id IS NULL THEN 'SOLO' ELSE 'VISIT_GROUP' END
            AND c.source_id = COALESCE(b.visit_group_id, o.id)
        )
      ORDER BY COALESCE(b.visit_group_id, o.id), a.created_at ASC
      LIMIT 1000`, [REPAIR_FAILURE_ACTION, campaign.startsAt]);
    for (const row of incidents) {
      try { await this.issueAutoCompensation(row.incidentId); }
      catch (error) { this.logger.warn(`Repair compensation retry pending: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  async issueCompensation(
    campaignId: string,
    incidentId: string,
  ): Promise<VoucherClaim> {
    this.uuid(incidentId);
    return this.transaction(async (manager) => {
      const campaign = await this.lockCampaign(manager, campaignId);
      const source = await this.evidence.failure(manager, incidentId);
      if (
        !source ||
        source.eligible !== true ||
        source.reason !== 'REPAIR_FAILED' ||
        !['VISIT_GROUP', 'SOLO'].includes(source.sourceKind) ||
        !isUUID(source.sourceId, '4') ||
        !isFixHomeUserId(source.customerId)
      ) {
        throw new ForbiddenException(
          'Lượt sửa chữa chưa đủ điều kiện nhận ưu đãi.',
        );
      }
      const sourceId = source.sourceId.toLowerCase();
      const customerId = source.customerId.toLowerCase();
      const sourceKey = `${source.sourceKind}:${sourceId}`;
      const existing = await manager.findOne(VoucherClaim, {
        where: { sourceKind: source.sourceKind, sourceId },
      });
      if (existing) {
        if (
          existing.customerId !== customerId ||
          existing.campaignId !== campaignId
        )
          this.conflict();
        return existing;
      }
      if (campaign.kind !== VoucherKind.PERSONAL) this.unavailable();
      this.available(campaign, await this.now(manager));
      return this.newClaim(manager, campaign, customerId, sourceKey, null);
    });
  }

  async apply(
    actor: VoucherActor,
    dto: ApplyVoucherDto,
  ): Promise<CustomerVoucherReservationDto> {
    this.role(actor, Role.CUSTOMER);
    for (const id of [dto.claimId, dto.scopeId, dto.attemptId]) this.uuid(id);
    const reserved = await this.transaction(async (manager) => {
      const claim = await manager.findOne(VoucherClaim, {
        where: { id: dto.claimId, customerId: actor.id },
      });
      if (!claim) this.unavailable();
      const campaign = await this.lockCampaign(manager, claim.campaignId);
      const now = await this.now(manager);
      await this.expireLocked(manager, campaign.id, now);
      const previous = await manager.findOne(VoucherReservation, {
        where: { customerId: actor.id, attemptId: dto.attemptId },
      });
      if (previous) {
        if (previous.claimId !== claim.id || previous.scopeId !== dto.scopeId)
          this.conflict();
        return customerReservation(previous); // Immutable replay, including RELEASED/EXPIRED; no new TTL.
      }
      this.available(campaign, now);
      // Re-read after campaign lock: a concurrent settlement may have consumed the claim.
      const currentClaim = await manager.findOne(VoucherClaim, {
        where: { id: claim.id, customerId: actor.id },
      });
      if (!currentClaim || currentClaim.redeemedAt) this.conflict();
      if (claim.sourceKind === 'ADMIN_GRANT' && (await this.revokedClaimIds(manager, [claim.id])).has(claim.id)) this.unavailable();
      const live = await manager.findOne(VoucherReservation, {
        where: { claimId: claim.id, state: ReservationState.RESERVED },
      });
      // The same voucher on the same checkout again (the app lost its copy of the hold): hand back the live hold, same expiry.
      if (live) {
        if (live.scopeId === dto.scopeId) return customerReservation(live);
        this.conflict();
      }
      const usedScope = await manager.find(VoucherReservation, {
        where: { scopeId: dto.scopeId },
      });
      if (usedScope.some((item) => item.state === ReservationState.RESERVED))
        throw new BusinessException(ErrorCodes.VOUCHER_HOLD_ACTIVE, 'Đơn này đang giữ một voucher khác. Hãy bỏ voucher đó trước khi chọn voucher mới.');
      if (usedScope.some((item) => item.state === ReservationState.REDEEMED))
        throw new ConflictException('Đơn này đã dùng một voucher.');
      const held = await manager.count(VoucherReservation, {
        where: { campaignId: campaign.id, state: ReservationState.RESERVED },
      });
      // Overdue but unverified/in-flight holds remain unavailable; no silent release.
      if (campaign.redeemed + held >= campaign.quota)
        throw new ConflictException('Ưu đãi đã hết lượt áp dụng.');
      const checkout = await this.evidence.checkout(
        manager,
        actor.id,
        dto.scopeId,
      );
      this.checkoutEligible(checkout, actor.id, dto.scopeId, currentClaim);
      const reservation = await manager.save(
        VoucherReservation,
        manager.create(VoucherReservation, {
          campaignId: campaign.id,
          claimId: claim.id,
          customerId: actor.id,
          scopeId: dto.scopeId,
          attemptId: dto.attemptId,
          state: ReservationState.RESERVED,
          reservedAt: now,
          expiresAt: new Date(+now + APPLY_TTL_MS),
          policySnapshot: structuredClone(currentClaim.policySnapshot),
          checkoutSnapshot: structuredClone(checkout),
          settlementId: null,
        }),
      );
      await this.audit(manager, actor.id, 'RESERVE', reservation.id, {
        expiresAt: reservation.expiresAt.toISOString(),
        snapshotId: checkout.snapshotId,
      });
      return customerReservation(reservation);
    });
    // The voucher may leave nothing beyond what the booking guarantee pays: the invoice then closes by itself.
    // FinanceModule imports this module, so its service is looked up when needed.
    await this.settler()?.settleCoveredByGuarantee(dto.scopeId);
    return reserved;
  }

  private settler(): GuaranteeSettler | null {
    try {
      return this.moduleRef?.get<GuaranteeSettler>(GUARANTEE_SETTLER, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }

  /** Read-only pricing preview. It is deliberately not a reservable payment quote. */
  async checkoutPreview(actor: VoucherActor, claimId: string, scopeId: string, opts: { ownHold?: boolean } = {}) {
    this.role(actor, Role.CUSTOMER);
    this.uuid(claimId);
    this.uuid(scopeId);
    let paymentAvailable = false;
    try {
      await assertVoucherFundingSchemaReady(this.dataSource);
      paymentAvailable = true;
    } catch {
      // A read-only preview remains useful before the additive migration is applied.
    }
    return this.transaction(async manager => {
      const claim = await manager.findOneBy(VoucherClaim, { id: claimId, customerId: actor.id });
      if (!claim || claim.redeemedAt) this.unavailable();
      if (!opts.ownHold && claim.sourceKind === 'ADMIN_GRANT' && (await this.revokedClaimIds(manager, [claim.id])).has(claim.id)) this.unavailable();
      const campaign = await manager.findOneBy(VoucherCampaign, { id: claim.campaignId });
      if (!campaign) this.unavailable();
      // A hold already given stays payable until it expires, also when the campaign ends or is paused meanwhile.
      if (!opts.ownHold) this.available(campaign, await this.now(manager));
      // Preview must check the same unavailable quota as apply, without reserving or releasing anything.
      // Unverified (even overdue) RESERVED holds remain unavailable until safely released.
      const held = await manager.count(VoucherReservation, {
        where: { campaignId: campaign.id, state: ReservationState.RESERVED },
      });
      // The hold being read back is not a competing one.
      if (campaign.redeemed + held - (opts.ownHold ? 1 : 0) >= campaign.quota)
        throw new ConflictException('Ưu đãi đã hết lượt áp dụng.');
      const facts = await loadVoucherPreviewInvoices(manager, actor.id, scopeId);
      const policy = claim.policySnapshot;
      if (!facts.services.length || facts.services.some(service =>
        (policy.serviceIds.length > 0 && !policy.serviceIds.includes(service.serviceId)) ||
        (policy.categoryIds.length > 0 && !policy.categoryIds.includes(service.categoryId)))) {
        this.conflict();
      }
      const price = calculateVoucherFundedPrice({ policy, invoices: facts.invoices });
      if (price.invoiceSnapshots.length !== facts.invoices.length ||
          price.reasonCodes.some(code => ['INVALID_INVOICE_EXCLUDED', 'MALFORMED_LINE_EXCLUDED', 'FOREIGN_LINE_EXCLUDED'].includes(code))) {
        this.conflict();
      }
      // Voucher first, then the booking guarantee: what the customer is asked for is what is left after both.
      const priced = price.fixHomeDiscountSubsidyVnd > 0 ? allocateVoucherFunding({ policy, invoices: facts.invoices }).invoices
        : facts.invoices.map(invoice => ({ invoiceId: invoice.invoiceId, customerDueVnd: invoice.originalGrossVnd }));
      const due = await collectibleAfterVoucher(manager, scopeId, !!await manager.findOneBy(VisitGroup, { id: scopeId }), priced);
      return {
        scopeId, claimId,
        previewOnly: true as const,
        paymentAvailable,
        reason: paymentAvailable ? null : 'VOUCHER_FUNDING_NOT_READY' as const,
        originalGrossVnd: price.originalGrossVnd,
        eligibleBaseVnd: price.eligibleBaseVnd,
        fixHomeDiscountSubsidyVnd: price.fixHomeDiscountSubsidyVnd,
        guaranteeAppliedVnd: due.held?.appliedVnd ?? 0,
        customerDueVnd: due.held ? due.dueVnd : price.customerDueVnd,
        reasonCodes: price.reasonCodes,
      };
    });
  }

  async release(
    actor: VoucherActor,
    reservationId: string,
  ): Promise<CustomerVoucherReservationDto> {
    this.role(actor, Role.CUSTOMER);
    this.uuid(reservationId);
    return this.transaction(async (manager) => {
      const initial = await manager.findOne(VoucherReservation, {
        where: { id: reservationId, customerId: actor.id },
      });
      if (!initial) this.unavailable();
      await this.lockCampaign(manager, initial.campaignId);
      const reservation = await manager.findOne(VoucherReservation, {
        where: { id: reservationId, customerId: actor.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!reservation) this.unavailable();
      if (
        [ReservationState.RELEASED, ReservationState.EXPIRED, ReservationState.REFUNDED].includes(
          reservation.state,
        )
      )
        return customerReservation(reservation);
      if (reservation.state === ReservationState.RESERVED)
        await this.closeAbandonedVnpay(manager, reservation.id, await this.now(manager));
      if (
        reservation.state !== ReservationState.RESERVED ||
        (await this.evidence.canRelease(manager, reservation.id)) !== true
      )
        this.conflict();
      reservation.state =
        +reservation.expiresAt <= +(await this.now(manager))
          ? ReservationState.EXPIRED
          : ReservationState.RELEASED;
      await manager.save(VoucherReservation, reservation);
      await this.audit(manager, actor.id, 'RELEASE', reservation.id, {
        state: reservation.state,
      });
      return customerReservation(reservation);
    });
  }

  /** Internal settlement-only adapter. Input is an ID, never a caller-supplied verdict.
   * Production evidence locks campaign before reservation and verifies signed late-provider proof. */
  async redeemSettled(settlementId: string, existingManager?: EntityManager): Promise<VoucherReservation> {
    this.uuid(settlementId);
    if (existingManager && !existingManager.queryRunner?.isTransactionActive) this.conflict();
    const work = async (manager: EntityManager) => {
      const proof = await this.evidence.settlement(manager, settlementId);
      if (
        !proof ||
        proof.status !== 'SETTLED' ||
        proof.settlementId !== settlementId ||
        !isUUID(proof.reservationId, '4')
      )
        this.conflict();
      const initial = await manager.findOne(VoucherReservation, {
        where: { id: proof.reservationId },
      });
      if (!initial) this.unavailable();
      const campaign = await this.lockCampaign(manager, initial.campaignId);
      const reservation = await manager.findOne(VoucherReservation, {
        where: { id: initial.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !reservation ||
        proof.customerId !== reservation.customerId ||
        proof.scopeId !== reservation.scopeId ||
        proof.snapshotId !== reservation.checkoutSnapshot.snapshotId
      )
        this.conflict();
      if (reservation.state === ReservationState.REDEEMED) {
        if (reservation.settlementId !== settlementId) this.conflict();
        return reservation;
      }
      const now = await this.now(manager);
      let fundedSettledAt = proof.settledAt;
      if (+now >= +reservation.expiresAt) {
        const link = await manager.findOne(VoucherPaymentLink, { where: { reservationId: reservation.id } });
        const entries = link ? await manager.find(VoucherFundingEntry, { where: { linkId: link.id } }) : [];
        const pending = entries.filter(entry => entry.kind === 'PROVIDER_PENDING');
        const paid = entries.filter(entry => entry.kind === 'PROVIDER_PAID');
        if (!link || link.rail !== 'VNPAY' ||
            link.attemptId !== reservation.attemptId ||
            link.customerId !== reservation.customerId || link.scopeId !== reservation.scopeId ||
            (link.paymentId ?? link.visitGroupPaymentId) !== settlementId ||
            !Number.isSafeInteger(linkCollected(link)) || linkCollected(link) <= 0 ||
            !(link.providerInitiatedAt instanceof Date) ||
            +link.providerInitiatedAt < +reservation.reservedAt ||
            +link.providerInitiatedAt >= +reservation.expiresAt ||
            pending.length !== 1 || pending[0].amountVnd !== 0 ||
            pending[0].evidenceSha256 !== link.allocationSha256 ||
            paid.length !== 1 || paid[0].amountVnd !== 0 ||
            !paid[0].evidenceSha256 || !paid[0].providerReference ||
            !(paid[0].providerPaidAt instanceof Date) ||
            +paid[0].providerPaidAt < +link.providerInitiatedAt ||
            +paid[0].providerPaidAt >= +reservation.expiresAt ||
            +paid[0].providerPaidAt > +proof.settledAt ||
            entries.some(entry => entry.kind === 'PROVIDER_FAILED' || entry.kind === 'QUARANTINED'))
          this.conflict();
        fundedSettledAt = paid[0].providerPaidAt;
      }
      if (
        reservation.state !== ReservationState.RESERVED ||
        !(proof.settledAt instanceof Date) ||
        !Number.isFinite(+proof.settledAt) ||
        +proof.settledAt < +reservation.reservedAt ||
        (+now < +reservation.expiresAt && +proof.settledAt >= +reservation.expiresAt) ||
        +proof.settledAt > +now ||
        campaign.redeemed >= campaign.quota
      )
        this.conflict();
      const claim = await manager.findOne(VoucherClaim, {
        where: { id: reservation.claimId, customerId: reservation.customerId },
      });
      if (!claim || claim.redeemedAt) this.conflict();
      reservation.state = ReservationState.REDEEMED;
      reservation.settlementId = settlementId;
      claim.redeemedAt = fundedSettledAt;
      campaign.redeemed += 1;
      await manager.save(VoucherClaim, claim);
      await manager.save(VoucherCampaign, campaign);
      await manager.save(VoucherReservation, reservation);
      await this.audit(manager, null, 'REDEEM', reservation.id, {
        settlementId,
      });
      return reservation;
    };
    return existingManager ? work(existingManager) : this.transaction(work);
  }

  /**
   * Expires the order's RESERVED hold when its 15 minutes are over and no payment is in flight (same proof as the sweep).
   * Runs inside the caller's transaction and locks only the reservation row, so it can follow the invoice lock a payment already holds.
   */
  async expireOverdueForScope(manager: EntityManager, scopeId: string): Promise<void> {
    const reservation = await manager.findOne(VoucherReservation, {
      where: { scopeId, state: ReservationState.RESERVED },
      lock: { mode: 'pessimistic_write' },
    });
    const now = await this.now(manager);
    if (!reservation || +reservation.expiresAt > +now) return;
    await this.closeAbandonedVnpay(manager, reservation.id, now);
    if ((await this.evidence.canRelease(manager, reservation.id)) !== true) return;
    reservation.state = ReservationState.EXPIRED;
    await manager.save(VoucherReservation, reservation);
    await this.audit(manager, null, 'EXPIRE', reservation.id, {});
  }

  /** The customer's live hold on a checkout with its priced preview, or null. Lets an app that lost its copy pick the hold up again. */
  async getHold(actor: VoucherActor, scopeId: string) {
    this.role(actor, Role.CUSTOMER);
    this.uuid(scopeId);
    const hold = await this.transaction(async (manager) => {
      await this.expireOverdueForScope(manager, scopeId);
      return manager.findOne(VoucherReservation, {
        where: { scopeId, customerId: actor.id, state: ReservationState.RESERVED },
      });
    });
    if (!hold) return null;
    const preview = await this.checkoutPreview(actor, hold.claimId, scopeId, { ownHold: true });
    return { reservation: customerReservation(hold), preview };
  }

  /** Internal sweep entry point; not a background job until registration is approved. */
  async expireCampaign(campaignId: string): Promise<number> {
    return this.transaction(async (manager) => {
      await this.lockCampaign(manager, campaignId);
      return this.expireLocked(manager, campaignId, await this.now(manager));
    });
  }

  private async expireLocked(
    manager: EntityManager,
    campaignId: string,
    now: Date,
  ): Promise<number> {
    const reservations = await manager.find(VoucherReservation, {
      where: { campaignId, state: ReservationState.RESERVED },
    });
    let expired = 0;
    for (const row of reservations) {
      const reservation = await manager.findOne(VoucherReservation, {
        where: { id: row.id }, lock: { mode: 'pessimistic_write' },
      });
      if (
        reservation && reservation.state === ReservationState.RESERVED &&
        +reservation.expiresAt <= +now &&
        (await this.evidence.canRelease(manager, reservation.id)) === true
      ) {
        reservation.state = ReservationState.EXPIRED;
        await manager.save(VoucherReservation, reservation);
        await this.audit(manager, null, 'EXPIRE', reservation.id, {});
        expired++;
      }
    }
    return expired;
  }

  private checkoutEligible(
    facts: CheckoutFacts,
    customerId: string,
    scopeId: string,
    claim: VoucherClaim,
  ): void {
    const policy = claim.policySnapshot;
    if (
      !facts ||
      facts.customerId !== customerId ||
      facts.scopeId !== scopeId ||
      !isUUID(facts.snapshotId, '4') ||
      facts.finalized !== true ||
      facts.paymentState !== 'NOT_STARTED' ||
      !Number.isSafeInteger(facts.eligibleSubtotalVnd) ||
      facts.eligibleSubtotalVnd < policy.minimumVnd ||
      facts.eligibleSubtotalVnd <= 0 ||
      !Array.isArray(facts.items) ||
      !facts.items.length ||
      facts.items.some(
        (item) =>
          !item ||
          !isUUID(item.categoryId, '4') ||
          !isUUID(item.serviceId, '4') ||
          (policy.categoryIds.length > 0 &&
            !policy.categoryIds.includes(item.categoryId)) ||
          (policy.serviceIds.length > 0 &&
            !policy.serviceIds.includes(item.serviceId)),
      )
    ) {
      throw new ConflictException(
        'Đơn thanh toán chưa đủ điều kiện áp dụng ưu đãi.',
      );
    }
  }

  private async newClaim(
    manager: EntityManager,
    campaign: VoucherCampaign,
    customerId: string,
    sourceKey: string | null,
    actorId: string | null,
  ): Promise<VoucherClaim> {
    const claim = await manager.save(
      VoucherClaim,
      manager.create(VoucherClaim, {
        campaignId: campaign.id,
        campaignKind: campaign.kind,
        customerId,
        sourceKey,
        sourceKind: sourceKey
          ? (sourceKey.split(':')[0] as 'VISIT_GROUP' | 'SOLO' | 'ADMIN_GRANT')
          : null,
        sourceId: sourceKey ? sourceKey.split(':')[1] : null,
        policySnapshot: structuredClone(campaign.policy),
        redeemedAt: null,
      }),
    );
    await this.audit(
      manager,
      actorId,
      sourceKey ? 'ISSUE_COMPENSATION' : 'CLAIM',
      claim.id,
      { campaignId: campaign.id, sourceKey },
    );
    return claim;
  }

  private async lockCampaign(
    manager: EntityManager,
    id: string,
  ): Promise<VoucherCampaign> {
    this.uuid(id);
    const campaign = await manager.findOne(VoucherCampaign, {
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!campaign)
      throw new NotFoundException('Không tìm thấy chương trình ưu đãi.');
    return campaign;
  }
  private async now(manager: EntityManager): Promise<Date> {
    const result: { now: Date }[] = await manager.query(
      'SELECT clock_timestamp() AS now',
    );
    const now = result[0]?.now;
    if (!(now instanceof Date) || !Number.isFinite(+now)) this.conflict();
    return now;
  }
  private available(campaign: VoucherCampaign, now: Date): void {
    if (
      !campaign.active ||
      +now < +campaign.startsAt ||
      +now >= +campaign.endsAt
    )
      this.unavailable();
  }
  private role(actor: VoucherActor, role: Role): void {
    if (!actor || actor.role !== role || !isFixHomeUserId(actor.id))
      throw new ForbiddenException(
        'Bạn không có quyền thực hiện thao tác này.',
      );
  }
  private uuid(id: string): void {
    if (!isUUID(id, '4'))
      throw new BadRequestException('Mã tham chiếu không hợp lệ.');
  }
  /** Mã trùng trước đây rơi vào lỗi chung "kiểm tra trạng thái thanh toán", admin không biết sửa gì. */
  private async assertCodeFree(manager: EntityManager, code: string, exceptId?: string): Promise<void> {
    const other = await manager.findOne(VoucherCampaign, { where: { code }, select: { id: true } });
    if (other && other.id !== exceptId) throw new ConflictException('Mã ưu đãi này đã được chiến dịch khác sử dụng (kể cả chiến dịch đã xoá). Vui lòng chọn mã khác.');
  }
  private unavailable(): never {
    throw new NotFoundException('Không tìm thấy ưu đãi phù hợp.');
  }
  private conflict(): never {
    throw new ConflictException(
      'Ưu đãi chưa thể áp dụng. Vui lòng kiểm tra lại trạng thái thanh toán.',
    );
  }
  /** FIN-03: a VNPay link left unpaid past its expiry and grace no longer keeps the hold. */
  private async closeAbandonedVnpay(manager: EntityManager, reservationId: string, now: Date): Promise<void> {
    const closed = await closeAbandonedVoucherVnpay(manager, reservationId, now);
    if (closed) {
      await this.audit(manager, null, 'VNPAY_URL_EXPIRED', reservationId, {
        attemptKind: closed.attemptKind, attemptId: closed.attemptId, expiresAt: closed.expiresAt.toISOString(),
      });
    }
  }

  private async audit(
    manager: EntityManager,
    actorId: string | null,
    action: string,
    resourceId: string,
    snapshot: Record<string, unknown>,
  ): Promise<void> {
    await manager.save(
      VoucherAudit,
      manager.create(VoucherAudit, { actorId, action, resourceId, snapshot }),
    );
  }
  private async transaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      if (['23505', '40001', '40P01'].includes(error?.driverError?.code))
        this.conflict();
      throw error;
    }
  }
}
