import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SafetyPauseDto } from './dto/safety-pause.dto';
import { SafetyPauseService } from './safety-pause.service';
import { SupportCasesService } from './support-cases.service';

type Request = { user: { id: string; role: string } };

@ApiTags('Support safety pause')
@ApiBearerAuth()
@Controller('support/cases')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER)
@RequirePermission('support:resolve')
export class SafetyPauseController {
  constructor(private readonly pauses: SafetyPauseService, private readonly cases: SupportCasesService) {}

  @Post(':id/safety-pause')
  @ApiOperation({ summary: 'D01 Service Manager (case owner): hold the completion of the case order for safety. Changes no payment.' })
  async pause(@Param('id', ParseUUIDPipe) id: string, @Body() body: SafetyPauseDto, @Req() req: Request) {
    const { receipt, replayed } = await this.pauses.pause(id, body, req.user);
    return { data: { receipt, case: await this.cases.workbench(id, req.user) }, meta: { replayed } };
  }

  @Post(':id/safety-pause/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'D01 Service Manager (case owner): release the safety pause. Completes nothing by itself.' })
  async release(@Param('id', ParseUUIDPipe) id: string, @Body() body: SafetyPauseDto, @Req() req: Request) {
    const { receipt, replayed } = await this.pauses.release(id, body, req.user);
    return { data: { receipt, case: await this.cases.workbench(id, req.user) }, meta: { replayed } };
  }
}
