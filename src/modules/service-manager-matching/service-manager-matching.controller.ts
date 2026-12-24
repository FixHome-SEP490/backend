import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateProactiveInvitationDto } from './dto/create-proactive-invitation.dto';
import { MatchingQueueCountsQueryDto, MatchingQueueQueryDto } from './dto/matching-queue.dto';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

interface StaffRequest { user: { id: string; role?: string } }

@ApiTags('Service Manager matching')
@ApiBearerAuth()
@Controller('service-manager/matching')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('booking:read_all')
export class ServiceManagerMatchingController {
  constructor(private readonly matching: ServiceManagerMatchingService) {}

  @Get('queue')
  @ApiOperation({ summary: 'Read the paged service-manager matching queue' })
  queue(@Req() req: StaffRequest, @Query() query: MatchingQueueQueryDto) {
    return this.matching.queue(req.user.id, query);
  }

  @Get('queue/counts')
  @Header('Cache-Control', 'no-store')
  @RateClassOf('heavy')
  @ApiOperation({ summary: 'L07(c): dispatch units per bucket under the queue filters (503 when the read fails, never zeros)' })
  queueCounts(@Req() req: StaffRequest, @Query() query: MatchingQueueCountsQueryDto) {
    return this.matching.queueCounts(req.user.id, query);
  }

  @Get('units/:unitId/candidate-diagnostics')
  @ApiOperation({ summary: 'Read safe candidate diagnostics for a matching unit' })
  candidateDiagnostics(@Req() req: StaffRequest, @Param('unitId', ParseUUIDPipe) unitId: string) {
    return this.matching.candidateDiagnostics(req.user.id, req.user.role ?? '', unitId);
  }

  @Get('units/:unitId')
  @ApiOperation({ summary: 'Read a minimized matching-unit detail' })
  detail(@Req() req: StaffRequest, @Param('unitId', ParseUUIDPipe) unitId: string) {
    return this.matching.detail(req.user.id, unitId);
  }

  @Post('units/:unitId/invitations')
  @RequirePermission('assignment:override')
  @ApiOperation({ summary: 'Send a proactive manual-accept technician invitation for an unassigned matching unit' })
  createProactiveInvitation(
    @Req() req: StaffRequest,
    @Param('unitId', ParseUUIDPipe) unitId: string,
    @Body() body: CreateProactiveInvitationDto,
  ) {
    return this.matching.createProactiveInvitation(req.user.id, unitId, body);
  }
}
