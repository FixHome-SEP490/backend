import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { decideQuoteDispute, QuoteDisputeDecisionDto } from './quote-dispute-decision';
import { SupportCasesService, type SupportCaseActor } from './support-cases.service';

/** Contract 09B section 4: the one conclusion of a quote dispute or of a guarantee held after a late cancel. */
@ApiTags('Support Cases')
@Controller('support')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER)
@ApiBearerAuth()
export class QuoteDisputeDecisionController {
  constructor(private readonly dataSource: DataSource, private readonly auditLogService: AuditLogService, private readonly supportCases: SupportCasesService) {}

  @Post('cases/:id/quote-dispute/decision')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'Kết luận báo giá hoặc khoản đảm bảo (quản lý đang phụ trách hồ sơ); trả về chi tiết hồ sơ' })
  async decide(@Param('id', ParseUUIDPipe) id: string, @Body() dto: QuoteDisputeDecisionDto, @CurrentUser() actor: SupportCaseActor) {
    await this.dataSource.transaction(manager => decideQuoteDispute(manager, this.auditLogService, id, dto, actor));
    return { data: await this.supportCases.findById(id) };
  }
}
