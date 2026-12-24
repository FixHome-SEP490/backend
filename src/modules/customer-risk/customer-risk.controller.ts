import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { Role } from '../../shared/enums';
import { RevokeCustomerRiskOverrideDto, SetCustomerRiskOverrideDto } from './customer-risk.dto';
import { CustomerRiskService } from './customer-risk.service';

/**
 * Phần A (PO 24/12/2026): a service manager sees why a customer carries the high-risk label and may lift it for a while.
 * The guards are the cheap gate; the override commands re-read the account's own grant inside their transaction.
 */
@ApiTags('Customer risk')
@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@ApiBearerAuth()
export class CustomerRiskController {
  constructor(private readonly risk: CustomerRiskService) {}

  @Get(':customerId/risk')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('customer_risk:read')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Why the customer carries the high-risk label; highRisk is after any active override' })
  async detail(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return { data: await this.risk.detail(customerId) };
  }

  @Get(':customerId/risk/history')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('customer_risk:read')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Overrides set and revoked for this customer, newest first (from the audit log)' })
  async history(@Param('customerId', ParseUUIDPipe) customerId: string) {
    return { data: await this.risk.history(customerId) };
  }

  @Post(':customerId/risk/override')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('customer_risk:override')
  @ApiOperation({ summary: 'Lift the label for 7, 14 or 30 days (per-account permission; idempotent by requestId)' })
  async setOverride(@Param('customerId', ParseUUIDPipe) customerId: string, @Body() dto: SetCustomerRiskOverrideDto, @CurrentUser() actor: { id: string; role: string }) {
    const { override, replayed } = await this.risk.setOverride(customerId, dto, actor);
    return { data: override, meta: { replayed } };
  }

  @Delete(':customerId/risk/override')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('customer_risk:override')
  @ApiOperation({ summary: 'Restore the label before the lift ends (per-account permission; idempotent by requestId)' })
  async revokeOverride(@Param('customerId', ParseUUIDPipe) customerId: string, @Body() dto: RevokeCustomerRiskOverrideDto, @CurrentUser() actor: { id: string; role: string }) {
    const { revokedAt, replayed } = await this.risk.revokeOverride(customerId, dto, actor);
    return { data: { override: null, revokedAt }, meta: { replayed } };
  }
}
