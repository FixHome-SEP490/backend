// src/modules/service-orders/service-orders.controller.ts
import { ReviewCancellationDto } from './dto/review-cancellation.dto';
import { RepairFailedDto } from './dto/repair-failed.dto';
import { DelayDecisionDto, DelayNoticeDto, DelayReportDto } from './dto/delay-notice.dto';
import { isValidIctCalendarDate } from './dto/order-list-query.dto';
import { CancellationListQueryDto, MyOrderListQueryDto, MyOrdersQueryDto, OrderBoardQueryDto, OrderListQueryDto, OrderPhoneLookupDto, StrikeListQueryDto } from './dto/order-list-query.dto';
import {
  Controller,
  ParseUUIDPipe,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
  Header,
  Optional,
  ForbiddenException,
  BadRequestException,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { TechnicianPrivateNoteDto, TechnicianPrivateNoteService } from './technician-private-note.service';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import type { EvidenceFile } from '../media/order-evidence-storage.service';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConsumes,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role, EvidenceType } from '../../shared/enums';
import { TravelStatsQueryDto } from './dto/travel-stats-query.dto';
import { CheckInDto, UpdateLocationDto, EvidenceDto, CompletionRequestDto, CompletionConfirmationDto, HandoverUpdateRequestDto, ReasonDto, CancelOrderDto, TrackOrderDto } from './order-command.dto';
import { ServiceOrdersService } from './service-orders.service';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { CheckinFaceService } from './checkin-face.service';
import { CheckinFaceReviewService } from './checkin-face-review.service';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import {
  } from '../../shared/enums';
import {
  CashSettlementConfirmationDto,
  CashSettlementDeclarationDto,
  CashSettlementResponseDto,
  CommissionDueResponseDto,
  InitiatePaymentDto,
  InvoiceResponseDto,
  PaymentResponseDto,
} from '../finance/dto';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';

@ApiTags('Service Orders')
@Controller()
export class ServiceOrdersController {
  constructor(
    private readonly serviceOrdersService: ServiceOrdersService,
    @Optional() private readonly checkinFace?: CheckinFaceService,
    @Optional() private readonly privateNotes?: TechnicianPrivateNoteService,
    @Optional() private readonly checkinFaceReviews?: CheckinFaceReviewService,
  ) {}

  // ── 1. Order Queries ──

  @Post('service-orders/public/track')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Public guest lookup by order code + registered phone (no auth)' })
  async trackPublic(@Body() dto: TrackOrderDto) {
    const data = await this.serviceOrdersService.trackPublic(dto.orderCode, dto.phone);
    return { data };
  }

  @Get('service-orders')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List all service orders (SM / Admin board)' })
  async findAll(@Query() query: OrderListQueryDto) {
    const result = await this.serviceOrdersService.findAll({
      page: query.page,
      limit: query.pageSize,
      status: query.status,
      statuses: query.statuses,
      search: query.search,
    });
    return { data: result.data, meta: { total: result.total } };
  }

  @Get('service-orders/board')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List service orders for the SM / Admin board (read-only, filtered)' })
  async findBoard(@Query() query: OrderBoardQueryDto) {
    const result = await this.serviceOrdersService.findBoard({
      page: query.page,
      limit: query.pageSize,
      status: query.status,
      statuses: query.statuses,
      search: query.search,
      serviceId: query.serviceId,
      dateField: query.dateField,
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
    });
    return { data: result.data, meta: { total: result.total } };
  }

  @Post('service-orders/board/phone-lookup')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @RateClassOf('heavy')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'V4 B2: staff board, read-only exact lookup by the customer or current technician phone number' })
  async phoneLookup(@Body() dto: OrderPhoneLookupDto) {
    const result = await this.serviceOrdersService.phoneLookup({
      phone: dto.phone,
      match: dto.match,
      page: dto.page,
      limit: dto.pageSize,
      status: dto.status,
      statuses: dto.statuses,
      serviceId: dto.serviceId,
      dateField: dto.dateField,
      dateFrom: dto.dateFrom,
      dateTo: dto.dateTo,
    });
    return { data: result.data, meta: { total: result.total, page: result.page, pageSize: result.pageSize } };
  }

  @Get('service-orders/my/travel-stats')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: trips, distance and time driven in a period (Vietnam dates, both included)' })
  async travelStats(@Query() query: TravelStatsQueryDto, @Req() req: { user: { id: string; role: string } }) {
    if (req.user.role !== 'technician') throw new ForbiddenException('Technicians only');
    if (!isValidIctCalendarDate(query.from) || !isValidIctCalendarDate(query.to) || query.to < query.from) throw new BadRequestException('Invalid period');
    const from = new Date(`${query.from}T00:00:00+07:00`);
    const to = new Date(new Date(`${query.to}T00:00:00+07:00`).getTime() + 86_400_000);
    return { data: await this.serviceOrdersService.travelStats(req.user.id, from, to) };
  }

  @Get('service-orders/my')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List my service orders (Customer / Technician)' })
  async findMy(
    @Req() req: { user: { id: string; role: string } },
    @Query() query: MyOrdersQueryDto,
  ) {
    const result = await this.serviceOrdersService.findMyOrders(
      req.user.id,
      req.user.role,
      { page: query.page, limit: query.pageSize, status: query.status, statuses: query.statuses, search: query.search, stage: query.stage, excludeVisitGroups: query.excludeVisitGroups, history: query.history },
    );
    return { data: result.data, meta: { total: result.total } };
  }

  @Get('service-orders/:id/my-note')
  @Roles(Role.TECHNICIAN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'TECH 42: my private note on this order (only me)' })
  async readMyNote(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string } }) {
    return { data: await this.privateNotes!.read(id, req.user.id) };
  }

  @Put('service-orders/:id/my-note')
  @Roles(Role.TECHNICIAN)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'TECH 42: save my private note on this order; empty clears it' })
  async writeMyNote(@Param('id', ParseUUIDPipe) id: string, @Body() body: TechnicianPrivateNoteDto, @Req() req: { user: { id: string } }) {
    return { data: await this.privateNotes!.write(id, req.user.id, body.note) };
  }

  @Get('service-orders/:id')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get service order by ID' })
  async findById(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.findById(id, req.user);
    return { data: order };
  }

  @Get('service-orders/:id/stopped-work-finance')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Read stopped work financial exceptions (SM / Admin only; no reconciliation mutation)' })
  async getStoppedWorkFinance(@Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.serviceOrdersService.getStoppedWorkFinance(id, req.user) };
  }

  // ── 2. Order Lifecycle Transitions ──

  @Post('service-orders/:id/en-route')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician transitions order to EN_ROUTE' })
  async enRoute(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.enRoute(id, req.user);
    return { data: order };
  }

  @Post('service-orders/:id/check-in')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('arrival_checkin:create')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: GPS arrival check-in', description: 'Only the assigned technician while EN_ROUTE. Inspect result: valid, low_accuracy or out_of_geofence. Only valid permits BEFORE evidence. A successful HTTP response alone is not proof of valid arrival.' })
  async checkIn(
    @Param('id', ParseUUIDPipe) id: string,
    @Body()
    body: CheckInDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const checkIn = await this.serviceOrdersService.checkIn(id, body, req.user);
    return { data: checkIn };
  }

  // Sent by the app on its own (pings, read receipts): limited like a read, never a strike.
  @RateClassOf('read')
  @Patch('service-orders/:id/location')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician live GPS ping while EN_ROUTE (map tracking)' })
  async updateLocation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateLocationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const location = await this.serviceOrdersService.updateLocation(id, body, req.user);
    return { data: location };
  }

  @Get('service-orders/:id/route')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Route of an order: points driven (thinned), planned road (precision-6 polyline) and trip summary. A customer sees only the stretch near their address.' })
  async route(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.serviceOrdersService.getRoute(id, req.user) };
  }

  @RateClassOf('read')
  @Post('service-orders/:id/route-preview')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: road, distance and time from the given position to the customer address (ACCEPTED or EN_ROUTE)' })
  async routePreview(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateLocationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.routePreview(id, { lat: body.lat, lng: body.lng }, req.user) };
  }

  @Post('service-orders/:id/evidence')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5 } }))
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: upload BEFORE / AFTER / ADDITIONAL evidence', description: 'Multipart/form-data with one image file (max 10 MB) and lowercase type. BEFORE requires valid GPS and face check-in while EN_ROUTE; optionally send deferAutoStart=true on earlier batch photos, then omit or send false on the final sequential upload to attempt automatic repair start. The flag does not reserve the order state. AFTER and ADDITIONAL are only during UNDER_REPAIR before completion request. If the storage provider is unavailable, the API may return 503: an image picker alone is not successful upload.' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: {
    type: 'object', required: ['type', 'file'],
    properties: {
      type: { type: 'string', enum: ['before', 'after', 'additional', 'checkin_face', 'part_old', 'part_new', 'part_installed', 'part_receipt'], example: 'before' },
      partDeclarationId: { type: 'string', format: 'uuid', description: 'Required for part_* types, forbidden otherwise.' },
      file: { type: 'string', format: 'binary', description: 'One JPEG, PNG or WebP image up to 10 MB.' },
      note: { type: 'string', maxLength: 2000, description: 'Optional short evidence note.' },
      capturedAt: { type: 'string', format: 'date-time', description: 'Optional ISO 8601 capture timestamp.' },
      deferAutoStart: { type: 'boolean', default: false, description: 'BEFORE only. Multipart true/false; true defers auto-start for this photo. Omit or send false on the final batch photo.' },
    },
  } })
  async uploadEvidence(
    @Param('id', ParseUUIDPipe) id: string,
    @Body()
    body: EvidenceDto,
    @Req() req: { user: { id: string; role: string } },
    @UploadedFile() file?: EvidenceFile,
  ) {
    if (body.type === EvidenceType.CHECKIN_FACE && this.checkinFace?.enforced) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Vui lòng cập nhật ứng dụng để chụp ảnh khuôn mặt check-in (cần 2 ảnh).');
    }
    const evidence = await this.serviceOrdersService.uploadEvidence(
      id,
      body,
      req.user,
      file,
    );
    return { data: evidence };
  }

  @Get('service-orders/:id/checkin-face/challenge')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('evidence:upload')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: random liveness challenge for the check-in face', description: '`challenge` is null when face checks are off (use the single photo upload). Otherwise take a plain photo and a photo doing the challenge, then POST both to checkin-face with `challengeToken`.' })
  getCheckinFaceChallenge(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: this.checkinFace?.issueChallenge(id, req.user.id) ?? { challenge: null } };
  }

  @Post('service-orders/:id/checkin-face')
  @UseInterceptors(FileFieldsInterceptor(
    [{ name: 'file', maxCount: 1 }, { name: 'challengeFile', maxCount: 1 }],
    { limits: { fileSize: 10 * 1024 * 1024, files: 2, fields: 5 } },
  ))
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Technician: check-in face with liveness (plain photo + challenge photo)', description: 'Multipart: `file` (plain photo), `challengeFile` (photo doing the challenge), `challengeToken` from the challenge call. A failed challenge answers 400 with a retryable message. With FACE_CHECKIN_REVIEW_ENABLED, a face below the match threshold is first refused once for a retake (400), then saved and held for a service manager (`reviewStatus: "pending"`). Otherwise a weak match is stored as a note and does not block.' })
  async uploadCheckinFace(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { challengeToken?: string; capturedAt?: string },
    @Req() req: { user: { id: string; role: string } },
    @UploadedFiles() files?: { file?: EvidenceFile[]; challengeFile?: EvidenceFile[] },
  ) {
    const plain = files?.file?.[0];
    if (!plain) throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Thiếu ảnh khuôn mặt.');
    const result = (await this.checkinFace?.verify({
      orderId: id,
      userId: req.user.id,
      token: body.challengeToken,
      plain: plain.buffer,
      challengePhoto: files?.challengeFile?.[0]?.buffer,
    })) ?? {};
    const evidence = await this.serviceOrdersService.uploadEvidence(
      id,
      { type: EvidenceType.CHECKIN_FACE, note: result.note, capturedAt: body.capturedAt },
      req.user,
      plain,
      result.review,
    );
    if (result.review?.pending) {
      await this.checkinFaceReviews?.notifyReviewRequired({ orderId: id }, req.user.id, result.review.similarity);
    }
    return { data: { ...evidence, reviewStatus: result.review?.pending ? 'pending' : null } };
  }

  @Get('service-orders/:id/evidence')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all repair evidence photos for service order' })
  async getEvidence(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const evidence = await this.serviceOrdersService.getEvidence(id, req.user);
    return { data: evidence };
  }

  @Get('service-orders/:id/arrival-proof')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Manager: GPS check-in and face match of the technician holding the order' })
  async getArrivalProof(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.serviceOrdersService.getArrivalProof(id, req.user) };
  }

  @Delete('service-orders/:id/evidence/:evidenceId')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: delete evidence photo' })
  async deleteEvidence(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('evidenceId', ParseUUIDPipe) evidenceId: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    await this.serviceOrdersService.deleteEvidence(id, evidenceId, req.user);
    return { data: { success: true } };
  }

  @Post('service-orders/:id/start-repair')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Start repair (requires valid check-in and BEFORE evidence)',
  })
  async startRepair(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.startRepair(id, req.user);
    return { data: order };
  }

  @Post('service-orders/:id/repair-failed')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Technician: an approved device of a visit could not be repaired',
    description: 'Visit devices only, while UNDER_REPAIR. One step: a reason chip (no_part, beyond_repair, needs_workshop, other), an optional note, and Đã lắp/Trả lại kho for every part received. The device ends at 0 đồng (order cancelled without invoice or points), the customer is told and a support case opens for the managers.',
  })
  async reportRepairFailed(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RepairFailedDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.reportRepairFailed(id, body, req.user) };
  }

  @Post('service-orders/:id/request-completion')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Technician requests completion (requires AFTER evidence)',
    description: 'Requires UNDER_REPAIR and required evidence/approvals. Generates invoice and records the completion; this is the acceptance (no customer step since PO 09/10/2026). It does NOT immediately change status to COMPLETED: the order completes once the invoice is verified paid.',
  })
  async requestCompletion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CompletionRequestDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.requestCompletion(
      id,
      body,
      req.user,
    );
    return { data: order };
  }

  @Post('service-orders/:id/handover/request-update')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Customer asks the technician to update the declared parts before paying',
    description: 'Needs a handover not yet paid and no payment started. Reopens the handover; the technician updates the parts and hands over again, which reissues the invoice.',
  })
  async requestHandoverUpdate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: HandoverUpdateRequestDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.requestHandoverUpdate(id, body.note, req.user) };
  }

  @Post('service-orders/:id/confirm-completion')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Optional: customer leaves feedback on finished work (no longer required)',
    description: 'Kept for older clients. Since PO 09/10/2026 the customer does not accept the work: COMPLETED needs only the technician completion and a verified paid invoice/order. Only the booking customer can call it, after the technician completed; it records feedback and completes the order if it is already verified paid. It never charges Wallet or marks payment PAID.'
  })
  async confirmCompletion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CompletionConfirmationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const result = await this.serviceOrdersService.confirmCompletion(
      id,
      body,
      req.user,
    );
    return { data: result };
  }

  @Post('service-orders/:id/complete')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Complete repair (requires AFTER evidence, generates invoice)',
  })
  async complete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CompletionRequestDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.complete(
      id,
      body,
      req.user,
    );
    return { data: order };
  }

  @Get('service-orders/:id/cancel-preview')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'What cancelling this order would do for the caller (L02)', description: 'Read only, no lock or write. allowed/blockedReason, the technician holding it, the reputation points (before, delta, after, consequence; penaltyKnown false means unknown, never 0), the delay-notice waiver, the staff snapshot, and a previewToken to send with POST cancel.' })
  async cancelPreview(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.serviceOrdersService.cancelPreview(id, req.user) };
  }

  @Get('service-orders/:id/assignment-history')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technicians who held the order and the one each cancellation ended (SM/Admin, L02)', description: 'Oldest first. Names and ids only. assignmentAtCancel.status: recorded, mismatch, none_at_cancel, not_recorded (older rows: no history, never inferred).' })
  async assignmentHistory(@Param('id', ParseUUIDPipe) id: string) {
    return { data: await this.serviceOrdersService.assignmentHistory(id) };
  }

  @Post('service-orders/:id/cancel')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel service order with strike/compensation logic' })
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CancelOrderDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const order = await this.serviceOrdersService.cancel(
      id,
      body,
      req.user,
    );
    return { data: order };
  }

  @Get('service-orders/:id/overrun-release')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician: may this order be released because the current job overruns (no reputation penalty)?' })
  async overrunReleaseStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.overrunReleaseStatus(id, req.user) };
  }

  @Post('service-orders/:id/overrun-release')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician releases an upcoming order while still on another job; needs a reason, 1-3 photos and a confirmation; no penalty; the customer picks another technician; a support case records it for the manager' })
  async releaseForOverrun(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DelayReportDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.releaseForOverrun(id, body, req.user) };
  }

  @Post('service-orders/:id/delay-notice')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician still on another job tells the customer this order will start late (30/60/90/120 minutes)' })
  async sendDelayNotice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DelayNoticeDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.sendDelayNotice(id, body, req.user) };
  }

  @Post('service-orders/:id/delay-decision')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:cancel')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer answers a delay notice: wait, pick another technician, or cancel without fee or points' })
  async decideDelay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DelayDecisionDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.serviceOrdersService.decideDelay(id, body.decision, req.user) };
  }

  // ── 3. Order Details & History ──

  @Get('service-orders/:id/status-history')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_status_history')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get order status history (D-22 timeline)' })
  async getStatusHistory(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    const history = await this.serviceOrdersService.getStatusHistory(id, req.user);
    return { data: history };
  }

  @Get('service-orders/:id/invoice')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('invoice:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get invoice for service order' })
  @ApiOkResponse({ type: InvoiceResponseDto, description: 'Invoice or null' })
  @ApiNotFoundResponse({ description: 'Order or invoice not found' })
  async getInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const invoice = await this.serviceOrdersService.getInvoice(id, req.user);
    return { data: invoice };
  }

  @Post('invoices/:id/pay')
  @RiskLimit('user-payment-init')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('invoice:pay_own')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate invoice payment with server-derived amount' })
  @ApiOkResponse({ type: PaymentResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid idempotency key' })
  @ApiConflictResponse({ description: 'Idempotency or invoice payment conflict' })
  @ApiServiceUnavailableResponse({ description: 'Provider verification is unavailable' })
  async payInvoice(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InitiatePaymentDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const payment = await this.serviceOrdersService.payInvoice(id, req.user, dto);
    return { data: payment };
  }

  @Post('invoices/:id/vnpay-url')
  @RiskLimit('user-payment-init')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('invoice:pay_own')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a VNPay redirect URL for an unpaid invoice' })
  @ApiServiceUnavailableResponse({ description: 'VNPay is not configured or not LIVE' })
  async createInvoiceVnpayUrl(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string }; ip: string; headers?: Record<string, string | undefined> },
  ) {
    const ua = req.headers?.['user-agent']?.toLowerCase() ?? '';
    const isMobile = req.headers?.['x-client-platform'] === 'mobile' || ua.includes('okhttp') || ua.includes('cfnetwork');
    const result = await this.serviceOrdersService.createInvoiceVnpayUrl(
      id,
      req.user,
      req.ip,
      isMobile ? 'mobile' : 'web',
      req.headers?.origin,
    );
    return { data: result };
  }

  @Get('service-orders/:id/warranties')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('warranty:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get warranty coverages for service order' })
  async getWarranties(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    const warranties = await this.serviceOrdersService.getWarranties(id, req.user);
    return { data: warranties };
  }

  // ── Spec v1.2: Cash Settlement Dual-Confirmation ──

  @Post('service-orders/:id/cash-settlement/declare')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:update_status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician declares cash received for service order' })
  @ApiOkResponse({ type: CashSettlementResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid whole-VND declaration' })
  @ApiConflictResponse({ description: 'Exact invoice match failed or settlement is disputed' })
  async declareCashSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CashSettlementDeclarationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const settlement = await this.serviceOrdersService.declareCashSettlement(id, body, req.user);
    return { data: settlement };
  }

  @Post('service-orders/:id/cash-settlement/confirm')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer confirms or disputes cash payment' })
  @ApiOkResponse({ type: CashSettlementResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid confirmation or missing dispute reason' })
  @ApiConflictResponse({ description: 'Cash mismatch requires Support Case review' })
  async confirmCashSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CashSettlementConfirmationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const settlement = await this.serviceOrdersService.confirmCashSettlement(id, body, req.user);
    return { data: settlement };
  }

  @Get('service-orders/:id/cash-settlement')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get cash settlement status for order' })
  @ApiOkResponse({ type: CashSettlementResponseDto, description: 'Settlement or null' })
  async getCashSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const settlement = await this.serviceOrdersService.getCashSettlement(id, req.user);
    return { data: settlement };
  }

  // ── Spec v1.2 & v1.4: PlatformDues / Commission Dues (Technician 10% Labor Debt) ──

  @Get(['commission-dues/my', 'platform-dues/my'])
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get my platform / commission dues (Technician)' })
  @ApiOkResponse({ type: CommissionDueResponseDto, isArray: true })
  async getMyCommissionDues(@Req() req: { user: { id: string; role: string } }) {
    const result = await this.serviceOrdersService.getCommissionDues(req.user);
    return { data: result.data, meta: { totalDue: result.totalDue } };
  }

  @Post(['commission-dues/:id/pay', 'platform-dues/:id/pay'])
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Initiate commission due payment with server-derived amount' })
  @ApiOkResponse({ type: PaymentResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid idempotency key' })
  @ApiConflictResponse({ description: 'Idempotency or commission due payment conflict' })
  @ApiServiceUnavailableResponse({ description: 'Provider verification is unavailable' })
  async payCommissionDue(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InitiatePaymentDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const payment = await this.serviceOrdersService.payCommissionDue(id, req.user, dto);
    return { data: payment };
  }

  @Post('service-orders/:id/retry-completion')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Manager: re-check completion after a hold was released' })
  async retryCompletion(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    const result = await this.serviceOrdersService.retryCompletion(id, req.user);
    return { data: { completed: result.completed, status: result.order.status } };
  }

  // ── 4. Repair History (D-20 Read Model) ──

  @Get('repair-history')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('history:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get repair history (D-20 derived read model)' })
  async getRepairHistory(
    @Req() req: { user: { id: string; role: string } },
    @Query() query: MyOrderListQueryDto,
  ) {
    const result = await this.serviceOrdersService.getRepairHistory(
      req.user.id,
      req.user.role,
      { page: query.page, limit: query.pageSize, status: query.status, search: query.search, excludeVisitGroups: query.excludeVisitGroups },
    );
    return { data: result.data, meta: { total: result.total } };
  }

  // ── 5. Operations: Cancellations & Strikes ──

  @Get('cancellations')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List cancellations for SM/Admin review', description: 'Each row carries technicianAtCancel (L02). meta.total counts the filtered list; meta.counts covers the whole list for the mini cards (all, byActor, boostReviewPending).' })
  async getCancellations(@Query() query: CancellationListQueryDto) {
    const result = await this.serviceOrdersService.getCancellations({
      page: query.page,
      limit: query.pageSize,
      actor: query.actor,
      boostPending: query.boostPending,
    });
    return { data: result.data, meta: { total: result.total, counts: result.counts } };
  }

  @Post('cancellations/:id/review')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('compensation:decide')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Review cancellation: waive strike, decide compensation' })
  async reviewCancellation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReviewCancellationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const cancellation = await this.serviceOrdersService.reviewCancellation(
      id,
      body,
      req.user,
    );
    return { data: cancellation };
  }

  @Get('strikes')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('strike:read_all')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List cancellation strikes (SM / Admin)' })
  async getStrikes(@Query() query: StrikeListQueryDto) {
    const result = await this.serviceOrdersService.getStrikes({
      userId: query.userId,
      page: query.page,
      limit: query.pageSize,
    });
    return { data: result.data, meta: { total: result.total } };
  }

  @Post('strikes/:id/waive')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('strike:waive')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Waive cancellation strike (SM / Admin)' })
  async waiveStrike(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReasonDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const strike = await this.serviceOrdersService.waiveStrike(
      id,
      body,
      req.user,
    );
    return { data: strike };
  }
}
