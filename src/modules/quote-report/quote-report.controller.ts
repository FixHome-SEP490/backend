import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { RequirePermission, Roles } from '../../common/decorators';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import { Role } from '../../shared/enums';
import { QuoteRefusalReportQueryDto } from './quote-report.dto';
import { QuoteReportService } from './quote-report.service';

/** Phần B (PO 24/12/2026): which technicians customers keep refusing the quotation of. */
@ApiTags('Service Manager reports')
@ApiBearerAuth()
@Controller('service-manager/reports')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
export class QuoteReportController {
  constructor(private readonly reports: QuoteReportService) {}

  @Get('quote-refusals')
  @RequirePermission('quote_report:read')
  @Header('Cache-Control', 'no-store')
  @RateClassOf('heavy')
  @ApiOperation({ summary: 'Quote refusals per technician over 7, 30 or 90 days, highest refusal rate first' })
  refusals(@Query() query: QuoteRefusalReportQueryDto) {
    return this.reports.refusals(query);
  }
}
