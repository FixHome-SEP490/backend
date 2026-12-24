import { Body, Controller, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { PermissionGuard, RolesGuard } from '../../common/guards';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ContactRevealService } from './contact-reveal.service';
import { ContactRevealDto } from './dto/contact-reveal.dto';

/** D4: service managers only (an admin already reads contacts in the admin screens). `user:read_all` is checked in the service. */
@ApiTags('Service Manager directory')
@ApiBearerAuth()
@Controller('service-manager')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@Roles(Role.SERVICE_MANAGER)
export class ContactRevealController {
  constructor(private readonly contacts: ContactRevealService) {}

  @Post('customers/:id/contact-reveal')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RateClassOf('heavy')
  @RiskLimit('contact-reveal')
  @RequirePermission('user:reveal_customer_contact')
  @ApiOperation({ summary: 'D4: one full contact field of one customer, with a reason; audited before it is returned' })
  async customer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ContactRevealDto, @CurrentUser() actor: { id: string; role: Role }) {
    return { data: await this.contacts.reveal(actor, 'customer', id, dto) };
  }

  @Post('technicians/:id/contact-reveal')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RateClassOf('heavy')
  @RiskLimit('contact-reveal')
  @RequirePermission('user:reveal_technician_contact')
  @ApiOperation({ summary: 'D4: one full contact field of one technician, with a reason; audited before it is returned' })
  async technician(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ContactRevealDto, @CurrentUser() actor: { id: string; role: Role }) {
    return { data: await this.contacts.reveal(actor, 'technician', id, dto) };
  }
}
