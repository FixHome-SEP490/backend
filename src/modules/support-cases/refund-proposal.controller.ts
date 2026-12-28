import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { Role } from '../../shared/enums';
import { DecideRefundProposalDto, ProposeRefundDto, QueryRefundProposalQueueDto, RejectRefundProposalDto } from './dto/refund-proposal.dto';
import { RefundProposalService } from './refund-proposal.service';
import type { SupportCaseActor } from './support-cases.service';

/**
 * D3 (SM UAT closure 23/12/2026): two-person wallet refunds on a support case. PO 24/12/2026: a service manager proposes
 * and an ADMIN approves or rejects; no manager decides, whatever their account setting says. The guards are the cheap gate;
 * the propose, approve and reject commands re-read the account's permissions inside their transaction (DECISIONS_R4 A3).
 */
@ApiTags('Support Cases')
@Controller('support')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER)
@ApiBearerAuth()
export class RefundProposalController {
  constructor(private readonly proposals: RefundProposalService) {}

  @Get('refund-proposals')
  @Roles(Role.ADMIN)
  @RequirePermission('refund:approve')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'D3 admin approval queue: pending refund proposals still in time, oldest first' })
  async queue(@Query() query: QueryRefundProposalQueueDto, @CurrentUser() actor: SupportCaseActor) {
    return this.proposals.queue(query, actor);
  }

  @Get('cases/:id/refund-proposals/context')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'D3: whether the invoice is voucher-funded (grossRefundVnd required) and what is still refundable' })
  async context(@Param('id', ParseUUIDPipe) id: string) {
    return { data: await this.proposals.refundContext(id) };
  }

  @Get('cases/:id/refund-proposals')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'D3: the refund proposals of one case, newest first' })
  async list(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: SupportCaseActor) {
    return { data: await this.proposals.listForCase(id, actor) };
  }

  @Post('cases/:id/refund-proposals')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('refund:propose')
  @ApiOperation({ summary: 'D3: the assigned manager proposes a wallet refund (no money moves)' })
  async propose(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ProposeRefundDto, @CurrentUser() actor: SupportCaseActor) {
    const { receipt, replayed } = await this.proposals.propose(id, dto, actor);
    return { data: { receipt }, meta: { replayed } };
  }

  @Post('cases/:id/refund-proposals/:proposalId/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('refund:propose')
  @ApiOperation({ summary: 'D3: the proposer withdraws a pending proposal' })
  async withdraw(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() dto: DecideRefundProposalDto, @CurrentUser() actor: SupportCaseActor) {
    const { receipt, replayed } = await this.proposals.withdraw(id, proposalId, dto, actor);
    return { data: { receipt }, meta: { replayed } };
  }

  @Post('cases/:id/refund-proposals/:proposalId/approve')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.ADMIN)
  @RequirePermission('refund:approve')
  @ApiOperation({ summary: 'D3: an admin approves; the refund runs in the same transaction (409 REFUND_EXECUTION_FAILED if refused)' })
  async approve(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() dto: DecideRefundProposalDto, @CurrentUser() actor: SupportCaseActor) {
    const { receipt, replayed } = await this.proposals.approve(id, proposalId, dto, actor);
    return { data: { receipt }, meta: { replayed } };
  }

  @Post('cases/:id/refund-proposals/:proposalId/reject')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.ADMIN)
  @RequirePermission('refund:approve')
  @ApiOperation({ summary: 'D3: an admin rejects a pending proposal with a note' })
  async reject(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() dto: RejectRefundProposalDto, @CurrentUser() actor: SupportCaseActor) {
    const { receipt, replayed } = await this.proposals.reject(id, proposalId, dto, actor);
    return { data: { receipt }, meta: { replayed } };
  }
}
