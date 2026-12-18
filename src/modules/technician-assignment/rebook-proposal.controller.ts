import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SupportCasesService } from '../support-cases/support-cases.service';
import { CloseRebookDto, DeclineRebookDto, ProposeRebookDto, RebookCommandDto } from './rebook-proposal.dto';
import { type RebookCommandResult, RebookProposalService } from './rebook-proposal.service';

type Actor = { user: { id: string; role: string } };

/**
 * SM R2 phase 2, B01/B03 (docs/SM-R2-HOP-DONG-GIAI-DOAN-2.md §1). Every command answers
 * `{ data: { receipt, case }, meta: { replayed } }`, the case read for the caller's role after the write.
 */
@ApiTags('Support rebook proposals')
@ApiBearerAuth()
@Controller('support/cases')
export class RebookProposalController {
  constructor(private readonly proposals: RebookProposalService, private readonly moduleRef: ModuleRef) {}

  private get cases() { return this.moduleRef.get(SupportCasesService, { strict: false }); }

  private async forManager(caseId: string, actor: Actor['user'], result: RebookCommandResult) {
    return { data: { receipt: result.receipt, case: await this.cases.workbench(caseId, actor) }, meta: { replayed: result.replayed } };
  }

  private async forCustomer(caseId: string, actor: Actor['user'], result: RebookCommandResult) {
    return { data: { receipt: result.receipt, case: await this.cases.findMineById(caseId, actor) }, meta: { replayed: result.replayed } };
  }

  @Post(':id/rebook-proposals')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Service Manager: propose stopping the order so the customer can rebook (nothing changes until the customer agrees)' })
  async propose(@Param('id', ParseUUIDPipe) id: string, @Body() body: ProposeRebookDto, @Req() req: Actor) {
    return this.forManager(id, req.user, await this.proposals.propose(id, body, req.user));
  }

  @Post(':id/rebook-proposals/:proposalId/withdraw')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Service Manager: withdraw a proposal the customer has not answered' })
  async withdraw(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() body: RebookCommandDto, @Req() req: Actor) {
    return this.forManager(id, req.user, await this.proposals.withdraw(id, proposalId, body, req.user));
  }

  @Post(':id/close-rebook')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Service Manager: close a rebook case as rebooked or not rebooked (no money branch)' })
  async closeRebook(@Param('id', ParseUUIDPipe) id: string, @Body() body: CloseRebookDto, @Req() req: Actor) {
    return this.forManager(id, req.user, await this.proposals.closeRebook(id, body, req.user));
  }

  @Post('mine/:id/rebook-proposals/:proposalId/accept')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer: agree to stop the current order and rebook (one transaction)' })
  async accept(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() body: RebookCommandDto, @Req() req: Actor) {
    return this.forCustomer(id, req.user, await this.proposals.accept(id, proposalId, body, req.user));
  }

  @Post('mine/:id/rebook-proposals/:proposalId/decline')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.CUSTOMER)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer: decline the proposal; the order stays as it is' })
  async decline(@Param('id', ParseUUIDPipe) id: string, @Param('proposalId', ParseUUIDPipe) proposalId: string,
    @Body() body: DeclineRebookDto, @Req() req: Actor) {
    return this.forCustomer(id, req.user, await this.proposals.decline(id, proposalId, body, req.user));
  }
}
