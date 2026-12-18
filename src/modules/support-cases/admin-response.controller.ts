import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminResponseService } from './admin-response.service';
import { AdminResponseDto } from './dto/admin-response.dto';

type Request = { user: { id: string; role: string } };

@ApiTags('Support admin response')
@ApiBearerAuth()
@Controller('support/cases')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.ADMIN)
@RequirePermission('support:admin_respond')
export class AdminResponseController {
  constructor(private readonly responses: AdminResponseService) {}

  @Post(':id/admin-response')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'D02 Admin: answer the latest escalation of a case once. Never closes the case; the service manager decides.' })
  async respond(@Param('id', ParseUUIDPipe) id: string, @Body() body: AdminResponseDto, @Req() req: Request) {
    const { receipt, replayed } = await this.responses.respond(id, body, req.user);
    return { data: { receipt }, meta: { replayed } };
  }
}
