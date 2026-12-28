import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CooperationCountsQueryDto, CooperationListQueryDto, ExitConfirmDto, ExitPreviewDto, ObligationListQueryDto, ReturnDecisionDto, ReturnRequestDto } from './cooperation.dto';
import { TechnicianCooperationService } from './technician-cooperation.service';

type Req = { user: { id: string; role: string } };

/** V3 C: the technician's side. Reading works whatever the flags; preview/confirm need technician.cooperation_exit_enabled. */
@ApiTags('Technician cooperation')
@Controller('technicians/me/cooperation')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.TECHNICIAN)
@ApiBearerAuth()
export class TechnicianCooperationController {
  constructor(private readonly cooperation: TechnicianCooperationService) {}

  @Get()
  @ApiOperation({ summary: 'Technician: cooperation state, current receipt, return request, capabilities' })
  getMine(@Req() req: Req) {
    return this.cooperation.getMine(req.user.id);
  }

  @Get('obligations')
  @ApiOperation({ summary: 'Technician: my remaining orders, warranties and open claims (paged); meta carries the counts read at the same moment' })
  obligations(@Req() req: Req, @Query() query: ObligationListQueryDto) {
    return this.cooperation.obligations(req.user.id, query);
  }

  @Post('exit-preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: step 1, what stopping now means (no effect, expires after 15 minutes)' })
  preview(@Req() req: Req, @Body() dto: ExitPreviewDto) {
    return this.cooperation.preview(req.user.id, dto);
  }

  @Post('exit-confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: step 2, confirm and get the receipt (same requestId returns the same receipt)' })
  async confirm(@Req() req: Req, @Body() dto: ExitConfirmDto) {
    const { receipt, replayed } = await this.cooperation.confirm(req.user.id, dto);
    return { data: receipt, meta: { replayed } };
  }

  @Get('receipts/:episodeId')
  @ApiOperation({ summary: 'Technician: one of my exit receipts' })
  receipt(@Req() req: Req, @Param('episodeId', ParseUUIDPipe) episodeId: string) {
    return this.cooperation.receipt(req.user.id, episodeId);
  }

  @Post('return-requests')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: ask to come back (one open request per exit; answering NEEDS_INFO resubmits it)' })
  async requestReturn(@Req() req: Req, @Body() dto: ReturnRequestDto) {
    const { request, replayed } = await this.cooperation.requestReturn(req.user.id, dto);
    return { data: request, meta: { replayed } };
  }
}

/** V3 C: service managers read and decide; admins read only. */
@ApiTags('Service Manager technician cooperation')
@Controller('service-manager/technician-cooperation')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('technician_cooperation:read')
@ApiBearerAuth()
export class ServiceManagerTechnicianCooperationController {
  constructor(private readonly cooperation: TechnicianCooperationService) {}

  @Get()
  @ApiOperation({ summary: 'Staff: technicians who stopped, with their latest return request (paged)' })
  list(@Query() query: CooperationListQueryDto, @Req() req: Req) {
    return this.cooperation.list(query, { contactSearch: req.user.role === Role.ADMIN });
  }

  @Get('counts')
  @ApiOperation({ summary: 'FH-10: cards of the list counted over every page; each group follows the other filters, not its own' })
  counts(@Query() query: CooperationCountsQueryDto, @Req() req: Req) {
    return this.cooperation.counts(query, { contactSearch: req.user.role === Role.ADMIN });
  }

  @Get('holds/:holdId/ledger')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Admin: hold and release of one security hold, live or sandbox (read only)' })
  holdLedger(@Param('holdId', ParseUUIDPipe) holdId: string) {
    return this.cooperation.holdLedger(holdId);
  }

  @Get(':technicianId')
  @ApiOperation({ summary: 'Staff: exits, reserves, return requests and live obligations of one technician (read only)' })
  detail(@Param('technicianId', ParseUUIDPipe) technicianId: string) {
    return this.cooperation.detail(technicianId);
  }

  @Post('return-requests/:id/decision')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('technician_cooperation:decide')
  @ApiOperation({ summary: 'Service manager: approve, reject or ask for more information (expectedVersion + commandId)' })
  async decide(@Req() req: Req, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReturnDecisionDto) {
    const { request, replayed } = await this.cooperation.decide(id, dto, req.user);
    return { data: request, meta: { replayed } };
  }
}
