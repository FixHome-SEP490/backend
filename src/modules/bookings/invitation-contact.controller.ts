import { Controller, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission } from '../../common/decorators';
import { PermissionGuard } from '../../common/guards';
import { RateClassOf } from '../../common/rate-limit/rate-class.decorator';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { InvitationContactService } from './invitation-contact.service';

/** PO 24/12/2026 (S5): the invited technician reaches the customer before answering. Access is decided in the service. */
@ApiTags('Invitations')
@ApiBearerAuth()
@Controller('invitations')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class InvitationContactController {
  constructor(private readonly contacts: InvitationContactService) {}

  @Post(':id/contact')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RateClassOf('heavy')
  @RiskLimit('invitation-contact')
  @RequirePermission('invitation:respond')
  @ApiOperation({ summary: 'Technician: the name and phone of the customer behind my live invitation; audited before it is returned' })
  async contact(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: { id: string; role: string }) {
    return { data: await this.contacts.contact(id, actor) };
  }

  @Post(':id/conversation')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RiskLimit('invitation-contact')
  @RequirePermission('invitation:respond')
  @ApiOperation({ summary: 'Technician: open the chat with the customer behind my live invitation; does not accept the job' })
  async conversation(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: { id: string; role: string }) {
    return { data: await this.contacts.conversation(id, actor) };
  }
}
