import {
  Body,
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
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { PaginationMeta } from '../../shared/dto';
import { Role } from '../../shared/enums';
import {
  CreateSupportCaseDto,
  MySupportCaseDto,
  OpenCaseFromOrderDto,
  QueryMySupportCasesDto,
  QuerySupportCasesDto,
  ResolveSupportCaseDto,
  SetSupportCaseHoldDto,
  StartReviewDto,
  SupportCaseDetailDto,
  SupportCaseSummaryDto,
  FollowUpSupportCaseDto,
} from './dto';
import { SupportCasesService, SupportCaseActor } from './support-cases.service';
import { TechnicianReportService } from './technician-report.service';
import { SupportInboxService } from './support-inbox.service';
import { SupportInboxQueryDto } from './dto/support-inbox.dto';
import { DecideTechnicianResponsibilityDto, TechnicianReportDto } from './dto/technician-report.dto';
import { CreateGeneralSupportCaseDto, CreateHistoricalAppealDto, QueryMySupportThreadsDto } from './dto/scoped-support-case.dto';
import { ScopedSupportCasesService, type ScopedCaseOutcome } from './scoped-support-cases.service';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';

@ApiTags('Support Cases')
@Controller('support/cases')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('support:read_all')
@ApiBearerAuth()
export class SupportCasesController {
  constructor(private readonly supportCasesService: SupportCasesService,
    private readonly technicianReports: TechnicianReportService,
    private readonly supportInbox: SupportInboxService,
    private readonly scopedCases: ScopedSupportCasesService) {}

  /** The caller's own case after a scoped create; `reused` = an open appeal of the same order already existed. */
  private async scopedReceipt(outcome: ScopedCaseOutcome, actor: SupportCaseActor) {
    const data = await this.supportCasesService.findMineById(outcome.caseId, actor);
    return { data: { ...data, firstMessageId: outcome.firstMessageId, reused: outcome.reused }, meta: { replayed: outcome.replayed } };
  }

  @Post('general')
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @RiskLimit('support-case-create')
  @ApiOperation({ summary: 'N01 Customer/Technician: open a general support case (no order); the message is the first chat message' })
  @ApiCreatedResponse({ description: 'The caller\'s own case (same shape as GET mine/:id) plus firstMessageId; meta.replayed for the same requestId' })
  @ApiBadRequestResponse({ description: 'Invalid body or unknown field (booking/order fields are refused); category booking_help from a technician (D10)' })
  @ApiConflictResponse({ description: 'SUPPORT_COMMAND_REUSED (requestId used for another request) or SUPPORT_OPEN_CASE_LIMIT (3 open general cases)' })
  async createGeneral(@Body() dto: CreateGeneralSupportCaseDto, @CurrentUser() actor: SupportCaseActor) {
    return this.scopedReceipt(await this.scopedCases.openGeneral(dto, actor), actor);
  }

  @Post('historical-appeals')
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @RiskLimit('support-case-create')
  @ApiOperation({ summary: 'L03 Technician: ask for the cancellation of an order I no longer hold to be reviewed (one open appeal per order)' })
  @ApiCreatedResponse({ description: 'The caller\'s own case plus firstMessageId; reused = the open appeal already existed; meta.replayed for the same requestId' })
  @ApiNotFoundResponse({ description: 'OWNERSHIP_DENIED: order missing or never held by this technician' })
  @ApiConflictResponse({ description: 'SUPPORT_ACTION_UNAVAILABLE (order not cancelled or still held) or SUPPORT_COMMAND_REUSED' })
  async createHistoricalAppeal(@Body() dto: CreateHistoricalAppealDto, @CurrentUser() actor: SupportCaseActor) {
    return this.scopedReceipt(await this.scopedCases.openHistoricalAppeal(dto, actor), actor);
  }

  @Post('technician-report')
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.TECHNICIAN)
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Technician: report a typed repair exception for manager review' })
  async technicianReport(@Body() dto: TechnicianReportDto, @CurrentUser() actor: SupportCaseActor): Promise<MySupportCaseDto> {
    const report = await this.technicianReports.report(dto, actor);
    return this.supportCasesService.findMineById(report.id, actor);
  }

  @Post(':id/responsibility')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Manager/Admin: decide responsibility before any case-linked point deduction' })
  async decideResponsibility(@Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DecideTechnicianResponsibilityDto, @CurrentUser() actor: SupportCaseActor): Promise<SupportCaseDetailDto> {
    const report = await this.technicianReports.decide(id, dto, actor);
    return this.supportCasesService.findById(report.id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related')
  @ApiOperation({
    summary: 'Customer/Technician: open a support escalation case',
  })
  @ApiCreatedResponse({
    description: 'A02: the receipt is the caller\'s own public case (same shape as GET /support/cases/mine/:id), never the Console object',
    type: MySupportCaseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid escalation body or mismatched booking/order context',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({
    description: 'Customer/Technician role with owned context required',
  })
  @ApiNotFoundResponse({ description: 'Referenced booking or order not found' })
  async create(
    @Body() dto: CreateSupportCaseDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<MySupportCaseDto> {
    const created = await this.supportCasesService.openCaseForActor(dto, actor);
    return this.supportCasesService.findMineById(created.id, actor);
  }

  @Post('from-order')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Service manager: open a support case from an order, or reuse the one already open for the same order and type' })
  @ApiOkResponse({ description: 'The case, with reused and reusedReason (request_replay | open_case | null). The order is never changed.', type: SupportCaseDetailDto })
  @ApiBadRequestResponse({ description: 'Invalid body or a case type with its own workflow' })
  @ApiNotFoundResponse({ description: 'Service order not found' })
  @ApiConflictResponse({ description: 'requestId already used for another case' })
  async openFromOrder(
    @Body() dto: OpenCaseFromOrderDto,
    @CurrentUser() actor: SupportCaseActor,
  ) {
    return { data: await this.supportCasesService.openCaseFromOrder(dto, actor) };
  }

  @Get('mine')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @ApiOperation({
    summary: 'Customer/Technician: list support cases opened about my orders',
  })
  @ApiOkResponse({
    description: 'Own support cases with pagination metadata',
    type: MySupportCaseDto,
    isArray: true,
  })
  @ApiBadRequestResponse({ description: 'Invalid filters or pagination' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Customer/Technician role required' })
  async findMine(
    @Query() query: QueryMySupportCasesDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<{ data: MySupportCaseDto[]; meta: PaginationMeta }> {
    const result = await this.supportCasesService.findMine(actor, query);
    return {
      data: result.data,
      meta: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / query.limit),
      },
    };
  }

  /** E6: declared before mine/:id, or ParseUUIDPipe would refuse "threads" as an id. */
  @Get('mine/threads')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'N01 Customer/Technician: my support threads (order, general, appeal) with last message and unread count' })
  async myThreads(@Query() query: QueryMySupportThreadsDto, @CurrentUser() actor: SupportCaseActor) {
    return this.scopedCases.myThreads(actor, query);
  }

  @Get('mine/:id')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @ApiOperation({ summary: 'Customer/Technician: get one of my support cases' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Support case UUID' })
  @ApiOkResponse({ description: 'Own support case', type: MySupportCaseDto })
  @ApiBadRequestResponse({ description: 'Invalid support case UUID' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Customer/Technician role required' })
  @ApiNotFoundResponse({ description: 'Support case not found' })
  async findMineOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<MySupportCaseDto> {
    return this.supportCasesService.findMineById(id, actor);
  }

  @Post('mine/:id/follow-up')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'C06 Customer/Technician: open a follow-up of my closed case (at most one open per case; asking again returns it with reused: true)' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'The closed parent case' })
  async followUp(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: FollowUpSupportCaseDto,
    @CurrentUser() actor: SupportCaseActor,
  ) {
    const { case: data, replayed } = await this.supportCasesService.openFollowUp(id, body, actor);
    return { data, meta: { replayed } };
  }

  @Get()
  @ApiOperation({
    summary: 'List support cases for Service Manager operations',
  })
  @ApiOkResponse({
    description: 'Support case summaries returned with pagination metadata',
    type: SupportCaseSummaryDto,
    isArray: true,
  })
  @ApiBadRequestResponse({
    description: 'Invalid support case filters or pagination',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({
    description: 'Support case read permission required',
  })
  async findAll(
    @Query() query: QuerySupportCasesDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<{ data: SupportCaseSummaryDto[]; meta: PaginationMeta }> {
    const result = await this.supportCasesService.findAll(query, actor);
    return {
      data: result.data,
      meta: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / query.limit),
        // V4b B1: echoed only when the "Đến lượt bạn" scope was applied, so a client never labels the full list as it.
        ...(result.appliedScope ? { appliedScope: result.appliedScope } : {}),
      },
    };
  }

  @Get('counts')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Hồ sơ tab cards: total / open / in review / closed (resolved + rejected) for the same filters as the list',
    description: 'Same query parameters and permission as GET /support/cases; status, statusGroup, page, limit and sort are ignored. '
      + 'actionable=true needs support:read_all and support:resolve, like the list, and echoes appliedScope.',
  })
  @ApiBadRequestResponse({ description: 'Invalid support case filters' })
  @ApiForbiddenResponse({ description: 'Support case read permission required' })
  async counts(@Query() query: QuerySupportCasesDto, @CurrentUser() actor: SupportCaseActor) {
    return { data: await this.supportCasesService.countByStatus(query, actor) };
  }

  @Get('inbox')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:read_all')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'V4 B1: support chat threads, one row per case and channel with at least one message' })
  @ApiBadRequestResponse({ description: 'Unknown filter value or out-of-range paging' })
  inbox(@Query() query: SupportInboxQueryDto, @CurrentUser() actor: SupportCaseActor) {
    return this.supportInbox.inbox(query, actor);
  }

  @Get('work-summary')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:read_all')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'V4 B1b: what is waiting on this service manager (counters and up to 12 short items); reads only' })
  workSummary(@CurrentUser() actor: SupportCaseActor) {
    return this.supportInbox.workSummary(actor);
  }

  @Get(':id/workbench')
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:read_all')
  @ApiOperation({ summary: 'Service manager: read case context and customer-confirmed rebooking progress' })
  workbench(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: SupportCaseActor) {
    return this.supportCasesService.workbench(id, actor);
  }

  @Get(':id/evidence/:evidenceId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'A07 Manager/Admin: a short-lived link to one private photo listed on this case' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'evidenceId', format: 'uuid', description: 'An id from the case evidenceRefs' })
  @ApiOkResponse({ description: '{ caseId, evidenceId, mimeType, url, expiresInSeconds }. The url expires; ask again instead of storing it.' })
  @ApiForbiddenResponse({ description: 'Support case read permission required' })
  @ApiNotFoundResponse({ description: 'The photo is not on this case, not on its order, not from the party who opened it, or cannot be shown' })
  async evidencePhoto(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('evidenceId', ParseUUIDPipe) evidenceId: string,
    @CurrentUser() actor: SupportCaseActor,
  ) {
    return this.supportCasesService.evidencePhoto(id, evidenceId, actor);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get a support case with read-only current context',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Support case UUID' })
  @ApiOkResponse({
    description: 'Support case detail returned',
    type: SupportCaseDetailDto,
  })
  @ApiBadRequestResponse({ description: 'Invalid support case UUID' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({
    description: 'Support case read permission required',
  })
  @ApiNotFoundResponse({ description: 'Support case not found' })
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto> {
    return this.supportCasesService.findById(id, actor);
  }

  @Post(':id/review')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Take a support case: OPEN becomes IN_REVIEW' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Support case UUID' })
  @ApiOkResponse({ type: SupportCaseDetailDto })
  @ApiNotFoundResponse({ description: 'Support case not found' })
  @ApiConflictResponse({ description: 'Support case is no longer waiting for review, or changed since expectedVersion' })
  async startReview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartReviewDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto> {
    return this.supportCasesService.startReview(id, actor, dto?.expectedVersion);
  }

  @Post(':id/hold')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Hold or release automatic completion of the linked order' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Support case UUID' })
  @ApiOkResponse({ type: SupportCaseDetailDto })
  @ApiNotFoundResponse({ description: 'Support case not found' })
  @ApiBadRequestResponse({ description: 'A non-negative integer expectedVersion and a boolean hold are required' })
  @ApiConflictResponse({ description: 'Support case changed, is assigned to another manager, or is terminal' })
  async setHold(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetSupportCaseHoldDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto> {
    return this.supportCasesService.setHold(id, dto.hold, actor, dto.expectedVersion);
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Resolve or reject a support case' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Support case UUID' })
  @ApiOkResponse({
    description: 'Support case finalized and returned with current context',
    type: SupportCaseDetailDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid finalization body or support case UUID',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({
    description: 'Service Manager role and resolve permission required',
  })
  @ApiNotFoundResponse({ description: 'Support case not found' })
  @ApiConflictResponse({ description: 'Support case is already terminal; REFUND_REQUIRES_APPROVAL when resolutionCode is refund_to_wallet (propose a refund instead)' })
  async resolve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveSupportCaseDto,
    @CurrentUser() actor: SupportCaseActor,
  ): Promise<SupportCaseDetailDto> {
    return this.supportCasesService.resolveCase(id, dto, actor);
  }
}
