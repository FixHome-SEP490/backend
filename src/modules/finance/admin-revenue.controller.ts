import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission, Roles } from '../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { Role } from '../../shared/enums';
import { AdminRevenueService } from './admin-revenue.service';

/** Admin: platform revenue by period (PO 23/12/2026). Read only. */
@ApiTags('Admin / Revenue')
@Controller('admin/revenue')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.ADMIN)
@RequirePermission('invoice:read_related')
@ApiBearerAuth()
export class AdminRevenueController {
  constructor(private readonly service: AdminRevenueService) {}

  @Get()
  @ApiOperation({ summary: 'Admin: orders completed in a Vietnam-day period (default this month, at most 366 days) with the platform cut: totals, per-day trend and the orders, newest first' })
  report(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('unpaid') unpaid?: string,
  ) {
    return this.service.report({ from, to, page: Number(page), pageSize: Number(pageSize), unpaid: unpaid === 'true' });
  }
}
