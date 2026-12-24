import { heldReserveTotal } from '../technician-cooperation/cooperation-reads';
import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { maskAccountNumbersInText } from '../../shared/utils/bank-account-mask';
import { vnDayRange } from '../../shared/utils/vn-time';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import {
  AccountStatus,
  Role,
  WalletTransactionType,
  WithdrawalStatus,
} from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { User } from '../users/entities/user.entity';
import {
  AdminWalletAdjustmentDto,
  AdjustmentType,
  QueryWalletsDto,
  QueryWalletLedgerSummaryDto,
  QueryWalletTransactionsDto,
  QueryWithdrawalsDto,
  MIN_WITHDRAWAL_AMOUNT,
  WalletSummaryResponseDto,
} from './dto';
import {
  Wallet,
  WalletTransaction,
  WithdrawalRequest,
} from './entities';
import { maskEmail, maskPhone } from '../technicians/service-manager-directory.service';
import { andWhereTextMatches } from '../../shared/utils/list-search';
import { effectivePermissions } from '../rbac/rbac.service';
import {
  applyLedgerFilters,
  assertLedgerFilters,
  hasOrderFilter,
  hasSubsetFilter,
  LEDGER_LINK_PERMISSIONS,
  LEDGER_LINK_SQL,
  LEDGER_PERIOD_SQL,
  LEDGER_SUBSET_SELECT,
  LEDGER_VIEWER_SQL,
  ledgerLink,
  ledgerMovement,
  ledgerPeriod,
  ledgerSubset,
  NO_LINK_VIEWER,
  normaliseLedgerFilters,
  type LedgerFilters,
  type LedgerLink,
  type LedgerLinkRow,
  type LedgerPeriodRow,
  type LedgerSummary,
  type LedgerViewer,
} from './wallet-ledger';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    @InjectRepository(WalletTransaction)
    private readonly transactionRepo: Repository<WalletTransaction>,
    @InjectRepository(WithdrawalRequest)
    private readonly withdrawalRepo: Repository<WithdrawalRequest>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly configService: BusinessConfigService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  /**
   * Get the system configured minimum balance (default: 200,000 VND).
   */
  async getMinimumBalance(): Promise<number> {
    const minBigInt = await this.configService.getBigInt(
      'wallet.minimum_balance',
      BigInt(200000),
    );
    return Number(minBigInt);
  }

  /**
   * Get or automatically initialize a Wallet for a Technician.
   */
  async getOrCreateWallet(
    technicianId: string,
    manager?: EntityManager,
  ): Promise<Wallet> {
    const repo = manager ? manager.getRepository(Wallet) : this.walletRepo;
    let wallet = await repo.findOne({ where: { technicianId } });
    if (!wallet) {
      wallet = repo.create({
        technicianId,
        balance: 0, // Initial balance is 0 VND for newly registered technician
      });
      wallet = await repo.save(wallet);
      this.logger.log(`Initialized new wallet for technician ${technicianId}`);
    }
    return wallet;
  }

  /**
   * Staff look up a wallet by technician id. The id must belong to a
   * technician: a customer's id used to get a wallet created for them, and an
   * unknown id ran into the foreign key and surfaced as a 500.
   */
  async requireTechnician(technicianId: string): Promise<void> {
    const user = await this.userRepo.findOne({ where: { id: technicianId }, select: { id: true, role: true } });
    if (!user || user.role !== Role.TECHNICIAN) {
      throw new NotFoundException('Không tìm thấy kỹ thuật viên');
    }
  }

  async getTechnicianWalletSummary(technicianId: string): Promise<WalletSummaryResponseDto> {
    await this.requireTechnician(technicianId);
    return this.getWalletSummary(technicianId);
  }

  /**
   * Calculate runtime summary including pending withdrawal and eligibility.
   */
  async getWalletSummary(technicianId: string): Promise<WalletSummaryResponseDto> {
    const wallet = await this.getOrCreateWallet(technicianId);
    const minimumBalance = await this.getMinimumBalance();

    const pendingWithdrawal = await this.sumWithdrawals(
      technicianId,
      WithdrawalStatus.PENDING,
    );
    // Already debited from balance when approved, so it is shown but never
    // subtracted a second time below.
    const processingWithdrawal = await this.sumWithdrawals(
      technicianId,
      WithdrawalStatus.PROCESSING,
    );
    const balance = Number(wallet.balance);
    const availableBalance = balance - pendingWithdrawal;
    // V3 C03: a held security reserve only lowers what can be withdrawn; the job minimum stays as it is (D03).
    const securityReserveHeld = await heldReserveTotal(this.walletRepo.manager, technicianId);
    const withdrawableBalance = Math.max(availableBalance - minimumBalance - securityReserveHeld, 0);
    const eligibleForJobs = balance >= minimumBalance;

    return {
      id: wallet.id,
      technicianId,
      balance,
      pendingWithdrawal,
      processingWithdrawal,
      minimumBalance,
      minimumWithdrawal: MIN_WITHDRAWAL_AMOUNT,
      availableBalance,
      securityReserveHeld,
      withdrawableBalance,
      eligibleForJobs,
    };
  }

  private async sumWithdrawals(
    technicianId: string,
    status: WithdrawalStatus,
    manager?: EntityManager,
  ): Promise<number> {
    const repo = manager
      ? manager.getRepository(WithdrawalRequest)
      : this.withdrawalRepo;
    const row = await repo
      .createQueryBuilder('w')
      .select('COALESCE(SUM(w.amount), 0)', 'total')
      .where('w.technician_id = :technicianId AND w.status = :status', {
        technicianId,
        status,
      })
      .getRawOne<{ total: string }>();
    return Number(row?.total || 0);
  }

  /**
   * Authoritative check whether a technician has sufficient balance to accept new jobs.
   */
  async isEligibleForJobs(
    technicianId: string,
    manager?: EntityManager,
  ): Promise<{ eligible: boolean; balance: number; minimumBalance: number }> {
    const wallet = await this.getOrCreateWallet(technicianId, manager);
    const minimumBalance = await this.getMinimumBalance();
    const balance = Number(wallet.balance);
    return {
      eligible: balance >= minimumBalance,
      balance,
      minimumBalance,
    };
  }

  /**
   * Central balance mutation method.
   * STRICT: Uses row-level pessimistic locking, idempotency check, and immutable transaction ledger.
   */
  async mutateBalance(params: {
    walletId: string;
    type: WalletTransactionType;
    amount: number;
    referenceType?: string | null;
    referenceId?: string | null;
    idempotencyKey: string;
    description?: string | null;
    allowNegative?: boolean;
    /** ADJUSTMENT only: take the amount off instead of adding it. */
    debit?: boolean;
    manager?: EntityManager;
  }): Promise<{ wallet: Wallet; transaction: WalletTransaction }> {
    const {
      walletId,
      type,
      amount,
      referenceType,
      referenceId,
      idempotencyKey,
      description,
      allowNegative = false,
      debit = false,
      manager: externalManager,
    } = params;

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        'Giao dịch ví yêu cầu số tiền nguyên dương hợp lệ',
      );
    }

    const runInManager = async (manager: EntityManager) => {
      const walletRepo = manager.getRepository(Wallet);
      const txRepo = manager.getRepository(WalletTransaction);

      // 1. Check idempotency
      const existingTx = await txRepo.findOne({
        where: { idempotencyKey },
      });
      if (existingTx) {
        this.logger.warn(
          `Idempotent duplicate ignored: ${idempotencyKey} already posted`,
        );
        const currentWallet = await walletRepo.findOneByOrFail({ id: walletId });
        return { wallet: currentWallet, transaction: existingTx };
      }

      // 2. Lock wallet row exclusively
      const wallet = await walletRepo.findOne({
        where: { id: walletId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        throw new NotFoundException('Ví không tồn tại');
      }

      const balanceBefore = Number(wallet.balance);
      let balanceAfter = balanceBefore;

      switch (type) {
        case WalletTransactionType.TOP_UP:
        case WalletTransactionType.ONLINE_EARNING:
        case WalletTransactionType.WITHDRAW_REFUND:
          balanceAfter = balanceBefore + amount;
          break;
        case WalletTransactionType.WITHDRAW:
        case WalletTransactionType.PLATFORM_FEE:
          balanceAfter = balanceBefore - amount;
          break;
        case WalletTransactionType.ADJUSTMENT:
          // The amount is always positive; the direction shows in balanceBefore/After.
          balanceAfter = debit ? balanceBefore - amount : balanceBefore + amount;
          break;
        default:
          throw new BusinessException(
            ErrorCodes.VALIDATION_FAILED,
            'Loại giao dịch ví không được hỗ trợ',
          );
      }

      if (!allowNegative && balanceAfter < 0) {
        throw new BusinessException(
          ErrorCodes.VALIDATION_FAILED,
          'Số dư ví không đủ để thực hiện giao dịch này',
        );
      }

      wallet.balance = balanceAfter;
      const updatedWallet = await walletRepo.save(wallet);

      const transaction = txRepo.create({
        walletId: wallet.id,
        type,
        amount,
        balanceBefore,
        balanceAfter,
        referenceType: referenceType ?? null,
        referenceId: referenceId ?? null,
        idempotencyKey,
        description: description ?? null,
      });
      const savedTx = await txRepo.save(transaction);

      // Threshold crossing notification
      const minimumBalance = await this.getMinimumBalance();
      if (this.notificationsService) {
        if (balanceBefore >= minimumBalance && balanceAfter < minimumBalance) {
          void this.notificationsService.createNotification({
            userId: wallet.technicianId,
            title: 'Số dư ví dưới mức tối thiểu',
            message: `Số dư ví hiện tại (${balanceAfter.toLocaleString('vi-VN')} ₫) dưới mức tối thiểu (${minimumBalance.toLocaleString('vi-VN')} ₫). Bạn tạm thời không thể nhận đơn mới. Vui lòng nạp thêm để tiếp tục.`,
            type: 'WALLET_BELOW_MINIMUM',
            referenceId: savedTx.id,
            referenceType: 'WALLET_TRANSACTION',
          });
        } else if (
          balanceBefore < minimumBalance &&
          balanceAfter >= minimumBalance
        ) {
          void this.notificationsService.createNotification({
            userId: wallet.technicianId,
            title: 'Ví đã đủ điều kiện nhận việc',
            message: `Số dư ví của bạn (${balanceAfter.toLocaleString('vi-VN')} ₫) đã đạt mức tối thiểu. Bạn có thể tiếp tục nhận đơn sửa chữa mới.`,
            type: 'WALLET_ABOVE_MINIMUM',
            referenceId: savedTx.id,
            referenceType: 'WALLET_TRANSACTION',
          });
        }
      }

      return { wallet: updatedWallet, transaction: savedTx };
    };

    if (externalManager) {
      return runInManager(externalManager);
    }
    return this.dataSource.transaction(runInManager);
  }

  /**
   * Top up wallet.
   */
  async topUp(
    technicianId: string,
    amount: number,
    idempotencyKey: string,
    manager?: EntityManager,
  ): Promise<{ wallet: Wallet; transaction: WalletTransaction }> {
    const wallet = await this.getOrCreateWallet(technicianId, manager);
    const result = await this.mutateBalance({
      walletId: wallet.id,
      type: WalletTransactionType.TOP_UP,
      amount,
      idempotencyKey,
      description: `Nạp tiền vào ví Kỹ thuật viên: +${amount.toLocaleString('vi-VN')} ₫`,
      referenceType: 'TOP_UP',
      referenceId: idempotencyKey,
      manager,
    });

    if (this.notificationsService) {
      void this.notificationsService.createNotification({
        userId: technicianId,
        title: 'Nạp tiền vào ví thành công',
        message: `Bạn vừa nạp thành công +${amount.toLocaleString('vi-VN')} ₫ vào ví. Số dư hiện tại: ${result.wallet.balance.toLocaleString('vi-VN')} ₫.`,
        type: 'WALLET_TOP_UP_SUCCESS',
        referenceId: result.transaction.id,
        referenceType: 'WALLET_TRANSACTION',
      });
    }

    return result;
  }

  /**
   * Admin: Adjust wallet balance with strict audit logging.
   */
  async adminAdjustBalance(
    technicianId: string,
    dto: AdminWalletAdjustmentDto,
    actor: { id: string; role: string },
  ): Promise<{ wallet: Wallet; transaction: WalletTransaction }> {
    if (!dto.reason?.trim()) {
      throw new BusinessException(
        ErrorCodes.VALIDATION_FAILED,
        'Lý do điều chỉnh số dư ví là bắt buộc',
      );
    }

    await this.requireTechnician(technicianId);
    const wallet = await this.getOrCreateWallet(technicianId);
    const amount = Math.abs(dto.amount);
    const idempotencyKey = `ADJUSTMENT:${technicianId}:${Date.now()}`;

    return this.dataSource.transaction(async (manager) => {
      const result = await this.mutateBalance({
        walletId: wallet.id,
        type: WalletTransactionType.ADJUSTMENT,
        amount,
        referenceType: 'ADMIN_ADJUSTMENT',
        referenceId: actor.id,
        idempotencyKey,
        debit: dto.type !== AdjustmentType.CREDIT,
        description: `Admin điều chỉnh (${dto.type === AdjustmentType.CREDIT ? '+' : '-'}${Math.abs(dto.amount).toLocaleString('vi-VN')} ₫): ${dto.reason.trim()}`,
        allowNegative: false,
        manager,
      });

      await this.auditLogService.logWithManagerStrict(manager, {
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'WALLET_ADJUSTMENT',
        resourceType: 'wallet',
        resourceId: wallet.id,
        before: { balance: result.transaction.balanceBefore },
        after: {
          balance: result.transaction.balanceAfter,
          type: dto.type,
          amount: dto.amount,
          reason: dto.reason,
        },
      });

      if (this.notificationsService) {
        void this.notificationsService.createNotification({
          userId: technicianId,
          title: 'Số dư ví đã được điều chỉnh',
          message: `Quản trị viên đã ${dto.type === AdjustmentType.CREDIT ? 'cộng' : 'trừ'} ${dto.amount.toLocaleString('vi-VN')} ₫ trong ví của bạn. Lý do: "${dto.reason}". Số dư hiện tại: ${result.transaction.balanceAfter.toLocaleString('vi-VN')} ₫.`,
          type: 'WALLET_ADJUSTED',
          referenceId: result.transaction.id,
          referenceType: 'WALLET_TRANSACTION',
        });
      }

      return result;
    });
  }

  /**
   * L08 (F7): whether this account may see order links, order codes and filter by order: both codes, read fresh from the
   * database (role permissions plus a service manager's own overrides), never from the token or a cache.
   */
  async ledgerViewer(userId: string): Promise<LedgerViewer> {
    let rows: Array<{ role: string; permissions: unknown; permissionOverrides: unknown }>;
    try {
      rows = await this.dataSource.query(LEDGER_VIEWER_SQL, [userId, [...LEDGER_LINK_PERMISSIONS], AccountStatus.ACTIVE]);
    } catch {
      throw new ServiceUnavailableException('Không kiểm tra được quyền xem liên kết giao dịch, vui lòng thử lại.');
    }
    const row = rows[0];
    if (!row) return NO_LINK_VIEWER;
    let overrides = row.permissionOverrides as Record<string, boolean> | string | null;
    if (typeof overrides === 'string') {
      try { overrides = JSON.parse(overrides) as Record<string, boolean>; } catch { overrides = null; }
    }
    const granted = effectivePermissions(
      String(row.role),
      new Set(Array.isArray(row.permissions) ? row.permissions.map(String) : []),
      overrides as Record<string, boolean> | null,
    );
    return { canLink: LEDGER_LINK_PERMISSIONS.every((code) => granted.has(code)) };
  }

  private ledgerFilters(query: LedgerFilters, viewer: LedgerViewer): LedgerFilters {
    const filters = normaliseLedgerFilters(query);
    assertLedgerFilters(filters);
    if (hasOrderFilter(filters) && !viewer.canLink) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Bạn cần quyền xem đơn và hoá đơn để lọc giao dịch theo đơn.');
    }
    return filters;
  }

  /**
   * List paginated transactions for a wallet. L08: filters by period, order (through the real links), reference;
   * newest first with the id as tie-break; every row carries its signed movement and its link.
   */
  async listTransactions(
    walletId: string,
    query: QueryWalletTransactionsDto,
    viewer: LedgerViewer = NO_LINK_VIEWER,
  ): Promise<{ data: Array<WalletTransaction & { direction: 'credit' | 'debit' | null; signedAmount: number | null; link: LedgerLink }>; total: number; linksAvailable: boolean }> {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const filters = this.ledgerFilters(query, viewer);

    const qb = applyLedgerFilters(this.transactionRepo.createQueryBuilder('tx'), walletId, filters);
    qb.orderBy('tx.createdAt', 'DESC')
      .addOrderBy('tx.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    let rows: WalletTransaction[];
    let total: number;
    try {
      [rows, total] = await qb.getManyAndCount();
    } catch {
      // Same as the summary: a ledger the database could not read is a retry, never an empty page or a 500.
      throw new ServiceUnavailableException('Không đọc được sổ giao dịch ví, vui lòng thử lại.');
    }
    const links = rows.length
      ? await this.ledgerLinks(walletId, rows.map((row) => row.id))
      : new Map<string, LedgerLinkRow>();
    const data = rows.map((row) => Object.assign(Object.create(Object.getPrototypeOf(row) as object) as WalletTransaction, row, {
      description: maskAccountNumbersInText(row.description),
      ...ledgerMovement(row.balanceBefore, row.balanceAfter),
      link: ledgerLink(row.referenceType, links.get(row.id), viewer),
    }));
    return { data, total, linksAvailable: viewer.canLink };
  }

  private async ledgerLinks(walletId: string, ids: string[]): Promise<Map<string, LedgerLinkRow>> {
    let rows: LedgerLinkRow[];
    try {
      rows = await this.dataSource.query(LEDGER_LINK_SQL, [walletId, ids]);
    } catch {
      throw new ServiceUnavailableException('Không đọc được liên kết của giao dịch, vui lòng thử lại.');
    }
    return new Map(rows.map((row) => [row.id, row]));
  }

  /**
   * L08: the period of one wallet (opening, credits, debits, net, closing, from one REPEATABLE READ snapshot) and, when a
   * type/order/reference filter is sent, that subset apart. A database failure is 503, never zeros.
   */
  async getLedgerSummary(
    walletId: string,
    technicianId: string,
    query: QueryWalletLedgerSummaryDto,
    viewer: LedgerViewer = NO_LINK_VIEWER,
  ): Promise<LedgerSummary> {
    const filters = this.ledgerFilters(query, viewer);
    try {
      return await this.dataSource.transaction('REPEATABLE READ', async (manager) => {
        const [periodRow] = (await manager.query(LEDGER_PERIOD_SQL, [walletId, filters.dateFrom ?? null, filters.dateTo ?? null])) as LedgerPeriodRow[];
        const period = ledgerPeriod(periodRow, filters);
        let filtered: LedgerSummary['filtered'] = null;
        if (hasSubsetFilter(filters)) {
          const qb = applyLedgerFilters(manager.getRepository(WalletTransaction).createQueryBuilder('tx'), walletId, filters);
          qb.select(LEDGER_SUBSET_SELECT[0][0], LEDGER_SUBSET_SELECT[0][1]);
          for (const [expression, alias] of LEDGER_SUBSET_SELECT.slice(1)) qb.addSelect(expression, alias);
          filtered = ledgerSubset(await qb.getRawOne(), filters);
        }
        return { walletId, technicianId, ...period, filtered };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('Wallet ledger summary read failed');
      throw new ServiceUnavailableException('Không đọc được tổng hợp sổ ví, vui lòng thử lại.');
    }
  }

  /**
   * List technician wallets for Service Manager & Admin. D4 (DECISIONS_R4): without `fullContact` (every caller but an
   * admin) phone and email come back masked and the search matches the name only, so a number cannot be guessed piece by piece.
   */
  async listWallets(
    query: QueryWalletsDto,
    options: { fullContact?: boolean } = {},
  ): Promise<{ data: any[]; total: number }> {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const minimumBalance = await this.getMinimumBalance();

    const qb = this.walletRepo
      .createQueryBuilder('w')
      .leftJoinAndSelect('w.technician', 'u')
      .where('u.role = :role', { role: Role.TECHNICIAN });

    andWhereTextMatches(qb, options.fullContact ? ['u.fullName', 'u.phoneNumber', 'u.email'] : ['u.fullName'], query.search);

    if (query.eligible === 'true') {
      qb.andWhere('w.balance >= :min', { min: minimumBalance });
    } else if (query.eligible === 'false') {
      qb.andWhere('w.balance < :min', { min: minimumBalance });
    }

    qb.orderBy('w.updatedAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [wallets, total] = await qb.getManyAndCount();

    const data = wallets.map((w) => {
      const balance = Number(w.balance);
      return {
        id: w.id,
        technicianId: w.technicianId,
        balance,
        minimumBalance,
        eligibleForJobs: balance >= minimumBalance,
        technician: w.technician
          ? {
              id: w.technician.id,
              fullName: w.technician.fullName,
              phoneNumber: options.fullContact ? w.technician.phoneNumber : maskPhone(w.technician.phoneNumber ?? null),
              email: options.fullContact ? w.technician.email : maskEmail(w.technician.email ?? null),
              avatarUrl: w.technician.avatarUrl,
            }
          : null,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
      };
    });

    return { data, total };
  }

  /**
   * List withdrawal requests for Service Manager & Admin.
   */
  async listWithdrawals(
    query: QueryWithdrawalsDto,
  ): Promise<{ data: WithdrawalRequest[]; total: number }> {
    const page = query.page || 1;
    const limit = query.limit || 20;

    const qb = this.withdrawalRepo
      .createQueryBuilder('w')
      .leftJoinAndSelect('w.technician', 'u');

    if (query.status) {
      qb.andWhere('w.status = :status', { status: query.status });
    }
    // By the day it was asked for, Vietnam time (PO 23/12/2026: the admin exports a period).
    const days = vnDayRange(query.from, query.to);
    if (!days) throw new BadRequestException('Khoảng ngày không hợp lệ.');
    if (days.from) qb.andWhere('w.requestedAt >= :fromDay', { fromDay: days.from });
    if (days.toExclusive) qb.andWhere('w.requestedAt < :toDay', { toDay: days.toExclusive });

    qb.orderBy('w.requestedAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [data, total] = await qb.getManyAndCount();
    return { data, total };
  }

  /**
   * List technician's own withdrawal history.
   */
  async listMyWithdrawals(
    technicianId: string,
    query: QueryWithdrawalsDto,
  ): Promise<{ data: WithdrawalRequest[]; total: number }> {
    const page = query.page || 1;
    const limit = query.limit || 20;

    const [data, total] = await this.withdrawalRepo.findAndCount({
      where: { technicianId },
      order: { requestedAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { data, total };
  }
}
