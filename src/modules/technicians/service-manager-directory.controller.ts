import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  CustomerDirectoryQueryDto,
  TechnicianDirectoryQueryDto,
  TechnicianScheduleQueryDto,
} from './dto/service-manager-directory.dto';
import { ServiceManagerDirectoryService } from './service-manager-directory.service';

interface StaffRequest {
  user: { id: string };
}

@ApiTags('Service Manager directory')
@ApiBearerAuth()
@Controller('service-manager')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER, Role.ADMIN)
@RequirePermission('user:read_all')
export class ServiceManagerDirectoryController {
  constructor(private readonly directory: ServiceManagerDirectoryService) {}

  @Get('technicians')
  @ApiOperation({ summary: 'Read the paged operational technician directory' })
  listTechnicians(@Req() req: StaffRequest, @Query() query: TechnicianDirectoryQueryDto) {
    return this.directory.listTechnicians(req.user.id, query);
  }

  @Get('technicians/:id/schedule')
  @ApiOperation({ summary: 'Read a technician schedule using Vietnam time' })
  technicianSchedule(
    @Req() req: StaffRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: TechnicianScheduleQueryDto,
  ) {
    return this.directory.technicianSchedule(req.user.id, id, query);
  }

  @Get('technicians/:id')
  @ApiOperation({ summary: 'Read a minimized operational technician detail' })
  technicianDetail(@Req() req: StaffRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.directory.technicianDetail(req.user.id, id);
  }

  @Get('customers')
  @ApiOperation({ summary: 'Read the paged operational customer directory' })
  listCustomers(@Req() req: StaffRequest, @Query() query: CustomerDirectoryQueryDto) {
    return this.directory.listCustomers(req.user.id, query);
  }

  @Get('customers/:id')
  @ApiOperation({ summary: 'Read a minimized operational customer detail' })
  customerDetail(@Req() req: StaffRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.directory.customerDetail(req.user.id, id);
  }
}
