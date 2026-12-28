import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser, Roles } from '../../common/decorators';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Role } from '../../shared/enums';
import {
  QueryCustomerWithdrawalsDto,
  QueryWalletLedgerSummaryDto,
  QueryWalletsDto,
  QueryWalletTransactionsDto,
  QueryWithdrawalsDto,
} from './dto';
import { CustomerWithdrawalPayoutService } from './customer-withdrawal-payout.service';
import { ledgerLinkMeta } from './wallet-ledger';
import { WalletService } from './wallet.service';
import { payoutMessage, toStaffWithdrawalResponse } from './withdrawal.mapper';
import { WithdrawalPayoutService } from './withdrawal-payout.service';

/**
 * What Service Managers and Admins see of wallets and withdrawals.
 *
 * Tracking only (PO decision 30/09/2026): withdrawals are paid out the moment
 * the technician asks, so there is nothing to approve or reject here. The one
 * action left is asking payOS again about a payout still in flight.
 */
@ApiTags('Service Manager / Wallets')
@Controller('service-manager')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@ApiBearerAuth()
export class ServiceManagerWalletController {
  constructor(
    private readonly walletService: WalletService,
    private readonly payoutService: WithdrawalPayoutService,
    private readonly customerPayouts: CustomerWithdrawalPayoutService,
  ) {}

  @Get('wallets')
  @ApiOperation({
    summary: 'SM/Admin: Danh sách ví Kỹ thuật viên kèm trạng thái đủ điều kiện nhận việc',
  })
  async listWallets(@Query() query: QueryWalletsDto, @CurrentUser('role') callerRole: Role) {
    const result = await this.walletService.listWallets(query, { fullContact: callerRole === Role.ADMIN });
    return {
      data: result.data,
      meta: {
        page: query.page || 1,
        limit: query.limit || 20,
        total: result.total,
        totalPages: Math.ceil(result.total / (query.limit || 20)),
      },
    };
  }

  @Get('wallets/:technicianId')
  @ApiOperation({
    summary: 'SM/Admin: Xem chi tiết ví một Kỹ thuật viên',
  })
  async getWalletDetail(@Param('technicianId', ParseUUIDPipe) technicianId: string) {
    return this.walletService.getTechnicianWalletSummary(technicianId);
  }

  @Get('wallets/:technicianId/transactions')
  @ApiOperation({
    summary: 'SM/Admin: Xem lịch sử giao dịch ví của một Kỹ thuật viên',
  })
  async getWalletTransactions(
    @Param('technicianId', ParseUUIDPipe) technicianId: string,
    @Query() query: QueryWalletTransactionsDto,
    @CurrentUser() actor: { id: string },
  ) {
    const summary = await this.walletService.getTechnicianWalletSummary(technicianId);
    const viewer = await this.walletService.ledgerViewer(actor.id);
    const result = await this.walletService.listTransactions(summary.id, query, viewer);
    return {
      data: result.data,
      meta: {
        page: query.page || 1,
        limit: query.limit || 20,
        total: result.total,
        totalPages: Math.ceil(result.total / (query.limit || 20)),
        ...ledgerLinkMeta(viewer),
      },
    };
  }

  @Get('wallets/:technicianId/transactions/summary')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'SM/Admin (L08): Số dư đầu kỳ, tổng cộng, tổng trừ, cuối kỳ của ví một Kỹ thuật viên, kèm tổng theo bộ lọc',
  })
  async getWalletLedgerSummary(
    @Param('technicianId', ParseUUIDPipe) technicianId: string,
    @Query() query: QueryWalletLedgerSummaryDto,
    @CurrentUser() actor: { id: string },
  ) {
    // Checks the id is a technician first, so a customer's id never gets a wallet created.
    const summary = await this.walletService.getTechnicianWalletSummary(technicianId);
    const viewer = await this.walletService.ledgerViewer(actor.id);
    return { data: await this.walletService.getLedgerSummary(summary.id, technicianId, query, viewer) };
  }

  @Get('withdrawals')
  @ApiOperation({
    summary: 'SM/Admin: Theo dõi các lệnh rút tiền của Kỹ thuật viên',
  })
  async listWithdrawals(@Query() query: QueryWithdrawalsDto, @CurrentUser('role') callerRole: Role) {
    const result = await this.walletService.listWithdrawals(query);
    return {
      data: result.data.map((r) => toStaffWithdrawalResponse(r, callerRole)),
      meta: {
        page: query.page || 1,
        limit: query.limit || 20,
        total: result.total,
        totalPages: Math.ceil(result.total / (query.limit || 20)),
      },
    };
  }

  @Get('withdrawals/payout-overview')
  @ApiOperation({
    summary: 'SM/Admin: Tổng tiền đã chi, đang chuyển và số dư ví nguồn chi hộ',
  })
  overview() {
    return this.payoutService.overview();
  }

  @Post('withdrawals/:id/reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'SM/Admin: Hỏi lại payOS kết quả của một lệnh rút đang chuyển',
  })
  async reconcileWithdrawal(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('role') callerRole: Role) {
    const result = await this.payoutService.reconcile(id);
    return {
      ...toStaffWithdrawalResponse(result, callerRole),
      message: payoutMessage(result.status, 'manager'),
    };
  }

  // ── Customer withdrawals (PO 16/10/2026): their own list and totals, never mixed with technicians'.

  @Get('customer-withdrawals')
  @ApiOperation({ summary: 'SM/Admin: Lệnh rút tiền của khách hàng (tách riêng với kỹ thuật viên)' })
  listCustomerWithdrawals(@Query() query: QueryCustomerWithdrawalsDto, @CurrentUser('role') callerRole: Role) {
    return this.customerPayouts.listForStaff(query, callerRole);
  }

  @Get('customer-withdrawals/payout-overview')
  @ApiOperation({ summary: 'SM/Admin: Tổng tiền đã chi, đang chuyển, không thành công của khách hàng' })
  customerOverview() {
    return this.customerPayouts.overview();
  }

  @Post('customer-withdrawals/:id/reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'SM/Admin: Hỏi lại payOS kết quả của một lệnh rút của khách đang chuyển' })
  async reconcileCustomerWithdrawal(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('role') callerRole: Role) {
    const result = await this.customerPayouts.reconcile(id);
    return {
      ...(await this.customerPayouts.staffView(result, callerRole)),
      message: payoutMessage(result.status, 'manager'),
    };
  }
}
