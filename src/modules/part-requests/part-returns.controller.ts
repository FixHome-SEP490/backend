import { Body, Controller, Get, HttpCode, Optional, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import { PageSizeQueryDto } from '../../shared/dto';
import { parseIdList } from '../../shared/dto/id-list-query';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { LegacyManualReviewDto } from './dto/legacy-manual-review.dto';
import { MyPartReturnsQueryDto } from './dto/my-part-returns-query.dto';
import {
  CompensateCustodyDto,
  ListPartReturnRequestsQueryDto,
  ListPartReturnViolationsQueryDto,
  PartReturnDiscrepancyDto,
  PartReturnDto,
  ResolvePartReturnViolationDto,
  ReviewPartReturnRequestDto,
  SubmitPartReturnRequestDto,
} from './dto/part-return.dto';
import { PartCustodyService } from './part-custody.service';
import { PartCustodyActor } from './part-custody.types';
import { PartReturnRequestsService } from './part-return-requests.service';
import { PartReturnViolationsService } from './part-return-violations.service';

@ApiTags('Part Returns')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class PartReturnsController {
  constructor(
    private readonly custody: PartCustodyService,
    @Optional() private readonly returnRequests?: PartReturnRequestsService,
    @Optional() private readonly violations?: PartReturnViolationsService,
  ) {}

  @Get('service-orders/:orderId/part-returns')
  @Roles(Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN)
  async byOrder(@Param('orderId', ParseUUIDPipe) orderId: string, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.byOrder(orderId, req.user) };
  }

  /** One page of the manager's part-request list: the same rows GET service-orders/:orderId/part-returns gives, per order. */
  @Get('part-returns/by-orders')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  async byOrders(@Query('orderIds') orderIds: string, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.byOrders(parseIdList(orderIds), req.user) };
  }

  @Get('part-returns/pending')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  async pending(@Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.pending(req.user) };
  }

  @Get('part-returns/legacy-manual-review')
  @Roles(Role.SERVICE_MANAGER)
  async legacyManualReview(@Query() query: PageSizeQueryDto, @Req() req: { user: PartCustodyActor }) {
    const result = await this.custody.legacyManualReview(req.user, query.page, query.pageSize);
    return { data: result.data, meta: { total: result.total, page: result.page, pageSize: result.pageSize } };
  }

  @Get('part-returns/mine')
  @Roles(Role.TECHNICIAN)
  async mine(@Query() query: MyPartReturnsQueryDto, @Req() req: { user: PartCustodyActor }) {
    // With `status`: one group of the page, paged, every group's counters in meta (BUG DETECTOR 302).
    if (query.status) return this.custody.mineByGroup(req.user, query.status, query.page, query.pageSize);
    const data = await this.custody.pending(req.user);
    return { data, meta: { completedQty: await this.custody.completedQty(req.user) } };
  }

  @Get('part-returns/restrictions/me')
  @Roles(Role.TECHNICIAN)
  async myRestrictions(@Req() req: { user: PartCustodyActor }) {
    return { data: await this.violations!.myRestrictionStatus(req.user) };
  }

  @Get('part-returns/requests')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER, Role.TECHNICIAN)
  async listRequests(@Query() query: ListPartReturnRequestsQueryDto, @Req() req: { user: PartCustodyActor }) {
    return this.returnRequests!.listReturnRequests(query, req.user);
  }

  @Post('part-returns/requests')
  @HttpCode(201)
  @Roles(Role.TECHNICIAN)
  async submitRequest(@Body() body: SubmitPartReturnRequestDto, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.returnRequests!.submitReturnRequest(body, req.user) };
  }

  @Post('part-returns/requests/:requestRowId/review')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  async reviewRequest(
    @Param('requestRowId', ParseUUIDPipe) requestRowId: string,
    @Body() body: ReviewPartReturnRequestDto,
    @Req() req: { user: PartCustodyActor },
  ) {
    return { data: await this.returnRequests!.reviewReturnRequest(requestRowId, body, req.user) };
  }

  @Get('part-returns/violations')
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER, Role.TECHNICIAN)
  async listViolations(@Query() query: ListPartReturnViolationsQueryDto, @Req() req: { user: PartCustodyActor }) {
    return this.violations!.listViolations(query, req.user);
  }

  @Post('part-returns/violations/:violationId/resolve')
  @HttpCode(200)
  @Roles(Role.ADMIN, Role.SERVICE_MANAGER)
  async resolveViolation(
    @Param('violationId', ParseUUIDPipe) violationId: string,
    @Body() body: ResolvePartReturnViolationDto,
    @Req() req: { user: PartCustodyActor },
  ) {
    return { data: await this.violations!.resolveViolation(violationId, body, req.user) };
  }

  @Post('part-requests/:requestId/items/:itemId/compensate')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  async compensate(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: CompensateCustodyDto,
    @Req() req: { user: PartCustodyActor },
  ) {
    return { data: await this.violations!.compensateCustody(requestId, itemId, body, req.user) };
  }

  @Post('part-returns/legacy-manual-review/:itemId')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  async reviewLegacyItem(@Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: LegacyManualReviewDto, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.reviewLegacyItem(itemId, body, req.user) };
  }

  @Post('part-requests/:requestId/items/:itemId/return-discrepancy')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  async discrepancy(@Param('requestId', ParseUUIDPipe) requestId: string, @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: PartReturnDiscrepancyDto, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.command(requestId, itemId, 'report_discrepancy', body, req.user) };
  }

  @Post('part-requests/:requestId/items/:itemId/declare-return')
  @HttpCode(200)
  @Roles(Role.TECHNICIAN)
  async declare(@Param('requestId', ParseUUIDPipe) requestId: string, @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: PartReturnDto, @Req() req: { user: PartCustodyActor }) {
    // Every declaration is one request the manager reviews; this route stays so older apps keep working (deprecated, use POST part-returns/requests).
    if (!this.returnRequests) return { data: await this.custody.command(requestId, itemId, 'declare_return', body, req.user) };
    return { data: await this.returnRequests.submitReturnRequest(
      { partRequestId: requestId, partRequestItemId: itemId, quantity: body.quantity, idempotencyKey: body.idempotencyKey }, req.user) };
  }

  @Post('part-requests/:requestId/items/:itemId/accept-return')
  @RiskLimit('warehouse-stock')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  async accept(@Param('requestId', ParseUUIDPipe) requestId: string, @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: PartReturnDto, @Req() req: { user: PartCustodyActor }) {
    return { data: await this.custody.command(requestId, itemId, 'accept_return', body, req.user) };
  }
}
