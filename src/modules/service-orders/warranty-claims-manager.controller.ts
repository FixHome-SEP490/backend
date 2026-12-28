import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import {
  ApproveWarrantyProposalDto,
  AssignWarrantyClaimDto,
  CloseWarrantyClaimDto,
  QueryWarrantyClaimsDto,
  QueryWarrantyStatsDto,
  RejectWarrantyClaimDto,
  ReviewWarrantyDeclineDto,
  StaffWarrantyClaimDto,
  TechnicianWarrantyStatDto,
} from './dto/warranty-claim.dto';
import { WarrantyClaimDetailService } from './warranty-claim-detail.service';
import { WarrantyClaimsManagerService } from './warranty-claims-manager.service';
import { WarrantyVisitProofService } from './warranty-visit-proof.service';

type Req = { user: { id: string; role: string } };

@ApiTags('Warranty Claims (service manager)')
@Controller('service-manager/warranty-claims')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('support:read_all')
@ApiBearerAuth()
export class WarrantyClaimsManagerController {
  constructor(
    private readonly service: WarrantyClaimsManagerService,
    private readonly detail: WarrantyClaimDetailService,
    private readonly proof: WarrantyVisitProofService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Manager: warranty claim queue (views all, needs_action, following, closed; meta.counts per view in the same scope)' })
  @ApiOkResponse({ type: StaffWarrantyClaimDto, isArray: true })
  async list(@Query() query: QueryWarrantyClaimsDto) {
    const result = await this.service.list(query);
    return {
      data: result.data,
      meta: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / query.limit),
        // L05: the four view counts in the same filter/search scope, so the cards always add up.
        counts: result.counts,
      },
    };
  }

  @Get('stats/technicians')
  @ApiOperation({ summary: 'Manager: warranty rates per technician' })
  @ApiOkResponse({ type: TechnicianWarrantyStatDto, isArray: true })
  async stats(@Query() query: QueryWarrantyStatsDto) {
    return { data: await this.service.technicianStats(query.windowDays) };
  }

  @RateClassOf('heavy')
  @Get('eligible-technicians')
  @ApiOperation({ summary: 'Manager: active technicians a claim can be assigned to' })
  async eligibleTechnicians(
    @Query('claimId') claimId?: string, @Query('search') search?: string, @Query('limit') limit?: string, @Query('offset') offset?: string,
  ) {
    const number = (v?: string) => (v && /^\d{1,6}$/.test(v) ? Number(v) : undefined);
    // FINAL F04: `data` keeps its old shape; `meta` adds the full count so a list past one page can be searched and paged.
    const { data, total, limit: take, offset: skip } = await this.service.eligibleTechnicians(claimId && /^[0-9a-f-]{36}$/i.test(claimId) ? claimId : undefined,
      { search: typeof search === 'string' ? search.slice(0, 100) : null, limit: number(limit), offset: number(offset) });
    return { data, meta: { total, limit: take, offset: skip } };
  }

  @Get(':claimId/evidence')
  @ApiOperation({ summary: 'Manager: list signed field-proof photos for a warranty claim' })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  async listEvidence(@Param('claimId', ParseUUIDPipe) claimId: string, @Req() req: Req) {
    return { data: await this.proof.listEvidence(claimId, req.user) };
  }

  @Get(':claimId')
  @ApiOperation({ summary: 'Manager: one warranty claim with everything needed to judge it (decision, original job, visits, part, history)' })
  @ApiNotFoundResponse({ description: 'Claim not found' })
  async get(@Param('claimId', ParseUUIDPipe) claimId: string) {
    return { data: await this.detail.get(claimId) };
  }

  @Post(':claimId/assign')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manager: assign or reassign the technician who handles the claim' })
  @ApiConflictResponse({ description: 'Claim is past the inspection stage' })
  async assign(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: AssignWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.assign(claimId, dto, req.user) };
  }

  @Post(':claimId/approve')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manager: approve the technician proposal, optionally overriding the result' })
  async approve(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ApproveWarrantyProposalDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.approve(claimId, dto, req.user) };
  }

  @Post(':claimId/reject')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manager: reject a claim with a reason shown to the customer' })
  async reject(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: RejectWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.reject(claimId, dto, req.user) };
  }

  @Post(':claimId/review-decline')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manager: judge a decline or missed response; not justified costs the technician reputation' })
  @ApiConflictResponse({ description: 'Nothing is waiting for review' })
  async reviewDecline(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ReviewWarrantyDeclineDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.reviewDecline(claimId, dto, req.user) };
  }

  @Post(':claimId/close')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manager: close a claim after the customer answered or the dispute was reviewed' })
  async close(
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: CloseWarrantyClaimDto,
    @Req() req: Req,
  ) {
    return { data: await this.service.close(claimId, dto, req.user) };
  }
}
