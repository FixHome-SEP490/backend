import { Body, Controller, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ContactAttemptsService } from './contact-attempts.service';
import { RecordContactAttemptDto } from './dto/contact-attempt.dto';
import { SupportCasesService } from './support-cases.service';

@ApiTags('Support contact attempts')
@ApiBearerAuth()
@Controller('support/cases')
export class ContactAttemptsController {
  constructor(private readonly attempts: ContactAttemptsService, private readonly cases: SupportCasesService) {}

  @Post(':id/contact-attempts')
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @ApiOperation({ summary: 'C05 Service Manager (case owner): record one call and, if asked, the callback time. Changes nothing else.' })
  async record(@Param('id', ParseUUIDPipe) id: string, @Body() body: RecordContactAttemptDto, @Req() req: { user: { id: string; role: string } }) {
    const { receipt, replayed } = await this.attempts.record(id, body, req.user);
    return { data: { receipt, case: await this.cases.workbench(id, req.user) }, meta: { replayed } };
  }
}
