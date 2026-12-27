// src/modules/quotations/quotations.controller.ts
import {
  Controller,
  ParseUUIDPipe,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { QuotationsService } from './quotations.service';
import { CreateQuotationDto, CreateAdditionalCostDto, FinancialDecisionDto } from './quotation.dto';
import { ReportQuotationDto } from '../booking-guarantee/quote-dispute';

@ApiTags('Quotations & Additional Costs')
@Controller()
export class QuotationsController {
  constructor(private readonly quotationsService: QuotationsService) {}

  // ── Quotations ──

  @Post('service-orders/:id/quotations')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('quotation:create')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician creates quotation for service order' })
  async createQuotation(
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() dto: CreateQuotationDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const quotation = await this.quotationsService.createQuotation(
      orderId,
      dto,
      req.user,
    );
    return { data: quotation };
  }

  @Get('service-orders/:id/quotations')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('quotation:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all quotations for service order' })
  async getQuotations(@Param('id', ParseUUIDPipe) orderId: string, @Req() req: { user: { id: string; role: string } }) {
    const quotations = await this.quotationsService.findByOrderId(orderId, req.user);
    return { data: quotations };
  }

  @Get('quotations/:id')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('quotation:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get quotation by ID' })
  async getQuotationById(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    const quotation = await this.quotationsService.findById(id, req.user);
    return { data: quotation };
  }

  @Post('quotations/:id/decision')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer decides on quotation (APPROVE / REJECT)' })
  async decideQuotation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: FinancialDecisionDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const quotation = await this.quotationsService.decideQuotation(
      id,
      body.action,
      req.user,
      body.inspectionFeeAcknowledged === true,
      body.reason,
    );
    return { data: quotation };
  }

  @Post('quotations/:id/report')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Báo cáo báo giá: khách khi báo giá đang chờ, hoặc kỹ thuật viên trong 7 ngày sau khi khách từ chối' })
  async reportQuotation(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReportQuotationDto, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.quotationsService.reportQuotation(id, dto, req.user) };
  }

  @Post('quotations/:id/decline-acknowledgement')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Kỹ thuật viên ghi nhận đã xem việc khách từ chối báo giá; không hủy lại đơn, không đổi tiền' })
  async acknowledgeDecline(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.quotationsService.acknowledgeDecline(id, req.user) };
  }

  // ── Additional Costs ──

  @Post('service-orders/:id/additional-costs')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('additional_cost:create')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician requests additional costs (UNDER_REPAIR)' })
  async createAdditionalCost(
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() dto: CreateAdditionalCostDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const request = await this.quotationsService.createAdditionalCost(
      orderId,
      dto,
      req.user,
    );
    return { data: request };
  }

  @Get('service-orders/:id/additional-costs')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('order:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get additional cost requests for service order' })
  async getAdditionalCosts(@Param('id', ParseUUIDPipe) orderId: string, @Req() req: { user: { id: string; role: string } }) {
    const requests = await this.quotationsService.findAdditionalCostsByOrderId(orderId, req.user);
    return { data: requests };
  }

  @Post('additional-costs/:id/decision')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer decides on additional cost (APPROVE / REJECT)' })
  async decideAdditionalCost(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: FinancialDecisionDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const request = await this.quotationsService.decideAdditionalCost(
      id,
      body.action,
      req.user,
    );
    return { data: request };
  }

  @Post('additional-costs/:id/report')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Báo chi phí phát sinh không hợp lý: khách khi đề xuất đang chờ, hoặc kỹ thuật viên trong 7 ngày sau khi khách từ chối' })
  async reportAdditionalCost(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReportQuotationDto, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.quotationsService.reportAdditionalCost(id, dto, req.user) };
  }

  @Get('service-orders/:id/extra-labor-options')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('additional_cost:create')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Technician lists the fixed-price labour (service, price, scope) they may add to an additional cost' })
  async getExtraLaborOptions(@Param('id', ParseUUIDPipe) orderId: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.quotationsService.listExtraLaborOptions(orderId, req.user) };
  }

  @Post('additional-costs/:id/revise')
  @UseGuards(JwtAuthGuard, PermissionGuard)
  @RequirePermission('additional_cost:revise')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Technician revises additional cost (creates new request supersedesId)',
  })
  async reviseAdditionalCost(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateAdditionalCostDto,
    @Req() req: { user: { id: string; role: string } },
  ) {
    const revised = await this.quotationsService.reviseAdditionalCost(
      id,
      dto,
      req.user,
    );
    return { data: revised };
  }
}
