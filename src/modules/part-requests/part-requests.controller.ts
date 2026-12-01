// src/modules/part-requests/part-requests.controller.ts
import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Req,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { PartRequestsService } from './part-requests.service';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import {
  DeliveryDispatchDto,
  DeliveryFeeAdjustmentDto,
  DeliveryFeeConsentDto,
  WarehouseCommandDto,
  WarehouseHandoverDto,
} from './dto/warehouse-fulfillment.dto';
import type { EvidenceFile } from '../media/order-evidence-storage.service';
import {
  CreatePartRequestDto,
  ReceivePartRequestDto,
  UpdateItemUsageDto,
  MarkReadyDto,
  FaultyItemIdsDto,
  FaultyReceiptDto,
  FaultyResultDto,
  FaultyReturnDto,
  MarkDeliveringDto,
  QueryPartRequestsDto,
  CancelPartRequestDto,
} from './dto';

@ApiTags('Part Requests')
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class PartRequestsController {
  constructor(private readonly partRequestsService: PartRequestsService) {}

  @Get('part-requests/:id/warehouse-allocation')
  @Roles(Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN)
  async warehouseAllocation(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.partRequestsService.warehouseAllocation(id, req.user) };
  }

  @Post('part-requests/:id/warehouse-reserve')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RiskLimit('warehouse-stock')
  async warehouseReserve(@Param('id', ParseUUIDPipe) id: string, @Body() body: WarehouseCommandDto, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.partRequestsService.warehouseCommand(id, 'reserve', body, req.user) };
  }

  @Post('part-requests/:id/warehouse-qr')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  @RiskLimit('warehouse-stock')
  async warehouseQr(@Param('id', ParseUUIDPipe) id: string, @Body() body: WarehouseCommandDto, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.partRequestsService.warehouseCommand(id, 'qr', body, req.user) };
  }

  @Post('part-requests/:id/warehouse-handover')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  @RiskLimit('warehouse-stock')
  async warehouseHandover(@Param('id', ParseUUIDPipe) id: string, @Body() body: WarehouseHandoverDto, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.partRequestsService.warehouseCommand(id, 'handover', body, req.user) };
  }

  @Patch('part-requests/:id/qr')
  @RiskLimit('warehouse-stock')
  @Roles(Role.SERVICE_MANAGER)
  @ApiOperation({ summary: 'Rotate unreceived handover QR, invalidating the previous token' })
  async regenerateQr(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.partRequestsService.regenerateQr(id, req.user) };
  }

  @Post('part-requests/:id/delivery/fee-adjustment')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  @RiskLimit('warehouse-stock')
  async adjustDeliveryFee(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DeliveryFeeAdjustmentDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.adjustDeliveryFee(id, body, req.user) };
  }

  @Post('part-requests/:id/delivery/fee-consent')
  @HttpCode(200)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RiskLimit('warehouse-stock')
  async consentDeliveryFee(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DeliveryFeeConsentDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.consentDeliveryFee(id, body, req.user) };
  }

  @Post('part-requests/:id/delivery/prepare')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  @RiskLimit('warehouse-stock')
  async prepareDelivery(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: WarehouseCommandDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.prepareDelivery(id, body, req.user) };
  }

  @Post('part-requests/:id/delivery/dispatch')
  @HttpCode(200)
  @Roles(Role.SERVICE_MANAGER)
  @RiskLimit('warehouse-stock')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 3 },
    }),
  )
  async dispatchDelivery(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: EvidenceFile | undefined,
    @Body() body: DeliveryDispatchDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.dispatchDelivery(id, file, body, req.user) };
  }

  @Get('part-requests/:id/delivery/dispatch-photo')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN)
  async deliveryDispatchPhoto(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.getDeliveryDispatchPhoto(id, req.user) };
  }

  // ── 1. Technician: Pre-Repair Parts Request ──

  @Post('service-orders/:orderId/part-requests')
  @RiskLimit('warehouse-stock')
  @Roles(Role.TECHNICIAN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Technician: Create Pre-Repair Parts Request',
    description:
      'Technician selects planned spare parts from FixHome catalog before heading to customer. Order must be ACCEPTED.',
  })
  @ApiCreatedResponse({ description: 'Pre-repair parts request created' })
  @ApiBadRequestResponse({ description: 'Invalid data or part inactive' })
  @ApiForbiddenResponse({ description: 'Not assigned technician' })
  async createPreRepairRequest(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: CreatePartRequestDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.createPreRepairRequest(
      orderId,
      dto,
      req.user,
    );
    return { data };
  }

  // ── 2. List Part Requests for a Service Order ──

  @Get('service-orders/:orderId/part-requests')
  @Roles(Role.TECHNICIAN, Role.SERVICE_MANAGER, Role.ADMIN, Role.CUSTOMER)
  @ApiOperation({
    summary: 'Get all parts requests for a Service Order',
    description:
      'View history of parts requests (pre-repair & additional) for the specified order.',
  })
  @ApiOkResponse({ description: 'List of part requests with items' })
  async getByOrderId(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.getByOrderId(
      orderId,
      req.user,
    );
    return { data };
  }

  // ── 3. Technician: Receive via QR Scan ──

  @Post('part-requests/:id/receive')
  @RiskLimit('warehouse-stock')
  @Roles(Role.TECHNICIAN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Technician: Confirm parts handover via QR scan',
    description:
      'Technician scans depot/delivery QR token to confirm receiving parts. Validates ownership, status, token match, and expiry.',
  })
  @ApiOkResponse({ description: 'Parts received successfully' })
  @ApiBadRequestResponse({ description: 'Invalid token or wrong status' })
  async receiveByQr(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReceivePartRequestDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.receiveByQr(
      id,
      dto,
      req.user,
    );
    return { data };
  }

  // ── 4. Technician: Update Part Item Usage (USED / RETURNED) ──

  @Patch('part-requests/:id/items/:itemId/usage')
  @Roles(Role.TECHNICIAN)
  @ApiOperation({
    summary: 'Technician: Mark part item as USED or RETURNED',
    description:
      'After completing repair, technician marks each received part item as USED or RETURNED. Only USED parts in approved quotation/additional cost are billed to customer.',
  })
  @ApiOkResponse({ description: 'Item usage status updated' })
  async updateItemUsage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateItemUsageDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.updateItemUsage(
      id,
      itemId,
      dto,
      req.user,
    );
    return { data };
  }

  // ── 5. Cancel Part Request ──

  @Patch('part-requests/:id/cancel')
  @RiskLimit('warehouse-stock')
  @Roles(Role.TECHNICIAN, Role.SERVICE_MANAGER)
  @ApiOperation({
    summary: 'Cancel a parts request',
    description:
      'SM can cancel unreceived requests; Technician can only cancel if still REQUESTED.',
  })
  @ApiOkResponse({ description: 'Request cancelled' })
  async cancelPartRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
    @Body() dto: CancelPartRequestDto,
  ) {
    const data = await this.partRequestsService.cancelPartRequest(
      id,
      req.user,
      dto.reason,
    );
    return { data };
  }

  // ── 6. Service Manager / Admin: Query all Part Requests ──

  @Get('part-requests')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN, Role.TECHNICIAN)
  @ApiOperation({
    summary: 'List / Filter part requests (SM / Admin oversight)',
    description:
      'Filter by status, serviceOrderId, technicianId with pagination.',
  })
  @ApiOkResponse({ description: 'Paginated list of part requests' })
  async findAll(
    @Query() query: QueryPartRequestsDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const result = await this.partRequestsService.findForList(query, req.user);
    return { data: result.data, meta: { total: result.total, statusCounts: result.statusCounts } };
  }

  // ── 7. Get Part Request Detail ──

  @Get('part-requests/warehouse-tasks')
  @Roles(Role.SERVICE_MANAGER)
  @ApiOperation({ summary: 'W2 PICKUP requests at warehouses assigned to the current Service Manager' })
  @ApiOkResponse({ description: 'Paginated W2 warehouse task queue' })
  async findWarehouseTasks(
    @Query() query: QueryPartRequestsDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const result = await this.partRequestsService.findWarehouseTasks(query, req.user);
    return { data: result.data, meta: { total: result.total, statusCounts: result.statusCounts } };
  }

  @Get('part-requests/:id')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN, Role.TECHNICIAN, Role.CUSTOMER)
  @ApiOperation({ summary: 'Get part request detail by ID' })
  @ApiOkResponse({ description: 'Part request detail with items' })
  @ApiNotFoundResponse({ description: 'Request not found' })
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.getById(id, req.user);
    return { data };
  }

  // ── 8. Service Manager: Mark READY (Generates QR) ──

  @Patch('part-requests/:id/ready')
  @Roles(Role.SERVICE_MANAGER)
  @ApiOperation({
    summary: 'Service Manager: Mark parts READY for pickup/delivery',
    description:
      'SM prepares parts at depot and marks READY, generating a secure QR token for technician handover.',
  })
  @ApiOkResponse({ description: 'Part request marked READY with QR token' })
  async markReady(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkReadyDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.markReady(
      id,
      req.user,
      dto,
    );
    return { data };
  }

  @Post('part-requests/:id/faulty-receipt')
  @Roles(Role.SERVICE_MANAGER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Service Manager: confirm how many units of each faulty part line arrived at the warehouse',
    description: 'Per line and quantity; may be called again for the rest. Counting a unit in stops its overdue charge and gives back a charge already taken.',
  })
  async faultyReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FaultyReceiptDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.receiveFaultyParts(id, dto, req.user) };
  }

  @Post('part-requests/:id/faulty-shipment')
  @Roles(Role.SERVICE_MANAGER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Service Manager: send the counted-in faulty part lines to the manufacturer' })
  async faultyShipment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FaultyItemIdsDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.sendFaultyToManufacturer(id, dto, req.user) };
  }

  @Post('part-requests/:id/faulty-result')
  @Roles(Role.SERVICE_MANAGER)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Service Manager: record the manufacturer's verdict on faulty part lines",
    description: 'Rejected means the fault came from the installation: the technician pays the received units. Recorded once per line.',
  })
  async faultyResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FaultyResultDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.recordManufacturerResult(id, dto, req.user) };
  }

  @Post('part-requests/:id/faulty-return')
  @Roles(Role.TECHNICIAN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Technician: report that the faulty part of a warranty request was brought back to the warehouse',
    description: 'After receiving the replacement, before the deadline. Idempotent.',
  })
  async faultyReturn(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FaultyReturnDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    return { data: await this.partRequestsService.returnFaultyPart(id, dto, req.user) };
  }

  // ── 9. Service Manager: Mark DELIVERING ──

  @Patch('part-requests/:id/delivering')
  @Roles(Role.SERVICE_MANAGER)
  @ApiOperation({
    summary: 'Service Manager: Mark DELIVERY parts as DELIVERING',
    description:
      'For DELIVERY fulfillment: SM dispatches parts to technician location.',
  })
  @ApiOkResponse({ description: 'Part request marked DELIVERING' })
  async markDelivering(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkDeliveringDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const data = await this.partRequestsService.markDelivering(
      id,
      req.user,
      dto,
    );
    return { data };
  }
}
