// src/modules/service-orders/part-records.controller.ts
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PartRecordsService } from './part-records.service';
import { CustomerPaidPartsDto, NotUsedPartDto, PatchPartDeclarationDto } from './part-records.dto';

type Req_ = { user: { id: string; role: string } };

@ApiTags('Part records')
@Controller()
@UseGuards(JwtAuthGuard, PermissionGuard)
@ApiBearerAuth()
export class PartRecordsController {
  constructor(private readonly parts: PartRecordsService) {}

  @Get('service-orders/:id/part-declarations')
  @RequirePermission('order:read_related')
  @ApiOperation({ summary: 'Parts of the order the customer approved, with photos and what is still missing (staff: ?all=true adds declared ones)' })
  async list(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('all') all: string | undefined,
    @Req() req: Req_,
    @Query('photoAccess') photoAccess?: string,
  ) {
    return { data: await this.parts.list(id, req.user, all === 'true', photoAccess === 'expiring') };
  }

  // Declared before ':declId' routes so "customer-paid" is never read as an id.
  @Post('service-orders/:id/part-declarations/customer-paid')
  @RequirePermission('order:read_related')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Customer (legacy, orders before 21/12/2026): what they paid the technician directly for parts' })
  async customerPaid(@Param('id', ParseUUIDPipe) id: string, @Body() body: CustomerPaidPartsDto, @Req() req: Req_) {
    return { data: await this.parts.customerPaid(id, body.amountVnd, req.user) };
  }

  @Patch('service-orders/:id/part-declarations/:declId')
  @RequirePermission('evidence:upload')
  @ApiOperation({ summary: 'Technician: serial, old-part and receipt details of an approved part' })
  async patch(@Param('id', ParseUUIDPipe) id: string, @Param('declId', ParseUUIDPipe) declId: string, @Body() body: PatchPartDeclarationDto, @Req() req: Req_) {
    return { data: await this.parts.patch(id, declId, body, req.user) };
  }

  @Post('service-orders/:id/part-declarations/:declId/install')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: mark the part installed once its record is complete (409 PART_RECORD_INCOMPLETE otherwise)' })
  async install(@Param('id', ParseUUIDPipe) id: string, @Param('declId', ParseUUIDPipe) declId: string, @Req() req: Req_) {
    return { data: await this.parts.install(id, declId, req.user) };
  }

  @Post('service-orders/:id/part-declarations/:declId/not-used')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: the approved part was not used' })
  async notUsed(@Param('id', ParseUUIDPipe) id: string, @Param('declId', ParseUUIDPipe) declId: string, @Body() body: NotUsedPartDto, @Req() req: Req_) {
    return { data: await this.parts.notUsed(id, declId, body.reason, req.user) };
  }

  @Post('service-orders/:id/part-declarations/:declId/reopen')
  @RequirePermission('evidence:upload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician: reopen an installed or not-used part for editing, before handover is requested' })
  async reopen(@Param('id', ParseUUIDPipe) id: string, @Param('declId', ParseUUIDPipe) declId: string, @Req() req: Req_) {
    return { data: await this.parts.reopen(id, declId, req.user) };
  }
}
