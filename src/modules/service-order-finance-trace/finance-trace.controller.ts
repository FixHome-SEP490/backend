import { Controller, Get, Param, ParseUUIDPipe, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { FinanceTraceDto } from './dto/finance-trace.dto';
import { FinanceTraceService } from './finance-trace.service';

@ApiTags('Service Orders')
@Controller('service-orders')
export class FinanceTraceController {
  constructor(private readonly financeTrace: FinanceTraceService) {}

  @Get(':id/finance-trace')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @RequirePermission('order:read_related', 'invoice:read_related')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Read bounded financial evidence for one service order' })
  @ApiOkResponse({ type: FinanceTraceDto })
  async get(@Param('id', ParseUUIDPipe) id: string, @Req() req: { user: { id: string; role: string } }) {
    return { data: await this.financeTrace.get(id, req.user) };
  }
}
