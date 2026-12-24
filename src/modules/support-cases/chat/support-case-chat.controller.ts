import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission, Roles } from '../../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../../common/guards';
import { RiskLimit } from '../../../common/rate-limit/risk-rate-limit';
import { Role } from '../../../shared/enums';
import { ListSupportChatMessagesQueryDto, MarkSupportChatReadDto, SendSupportChatMessageDto } from '../dto/support-case-chat.dto';
import { SupportCaseChatService } from './support-case-chat.service';

type Actor = { id: string; role: string };

/**
 * B7 support case chat. Two route groups like GET mine/:id and GET :id: staff read any case
 * (support:read_all) and the manager holding it writes (support:resolve); a customer or technician
 * reaches only the thread of their own case, chosen by their role.
 */
@ApiTags('Support case chat')
@Controller('support/cases')
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@ApiBearerAuth()
export class SupportCaseChatController {
  constructor(private readonly chat: SupportCaseChatService) {}

  // ------------------------------------------------------- customer/technician

  @Get('mine/:id/chat')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own') // E1: own general cases need no order permission
  @ApiOperation({ summary: 'Customer/Technician: my thread on my support case' })
  async mineChannel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: Actor) {
    const [channel] = await this.chat.listChannels(id, actor);
    return { data: channel };
  }

  @Get('mine/:id/chat/messages')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own') // E1: own general cases need no order permission
  @ApiOperation({ summary: 'Customer/Technician: page through my thread (newest first)' })
  async mineMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListSupportChatMessagesQueryDto,
    @CurrentUser() actor: Actor,
  ) {
    const channel = await this.chat.partyChannel(id, actor);
    const page = await this.chat.listMessages(id, channel, actor, query);
    return { data: page.data, meta: { nextBefore: page.nextBefore } };
  }

  @Post('mine/:id/chat/messages')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own') // E1: own general cases need no order permission
  @RiskLimit('message-write')
  @ApiOperation({ summary: 'Customer/Technician: send a text message to FixHome on my support case' })
  async mineSend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SendSupportChatMessageDto,
    @CurrentUser() actor: Actor,
  ) {
    const channel = await this.chat.partyChannel(id, actor);
    const result = await this.chat.send(id, channel, actor, body);
    return { data: result.message, meta: { duplicate: result.duplicate } };
  }

  @Post('mine/:id/chat/read')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own') // E1: own general cases need no order permission
  @ApiOperation({ summary: 'Customer/Technician: mark my thread read' })
  async mineRead(@Param('id', ParseUUIDPipe) id: string, @Body() body: MarkSupportChatReadDto | undefined, @CurrentUser() actor: Actor) {
    const channel = await this.chat.partyChannel(id, actor);
    return { data: await this.chat.markRead(id, channel, actor, body?.throughMessageId) };
  }

  // -------------------------------------------------------------------- staff

  @Get(':id/chat')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @ApiOperation({ summary: 'Staff: the customer and technician threads of a support case' })
  async channels(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: Actor) {
    return { data: await this.chat.listChannels(id, actor) };
  }

  @Get(':id/chat/:channel/messages')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @ApiOperation({ summary: 'Staff: page through one thread (newest first)' })
  async messages(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Query() query: ListSupportChatMessagesQueryDto,
    @CurrentUser() actor: Actor,
  ) {
    const page = await this.chat.listMessages(id, channel, actor, query);
    return { data: page.data, meta: { nextBefore: page.nextBefore } };
  }

  @Post(':id/chat/:channel/messages')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @RiskLimit('message-write')
  @ApiOperation({ summary: 'Manager holding the case: send a text message on one thread' })
  async send(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() body: SendSupportChatMessageDto,
    @CurrentUser() actor: Actor,
  ) {
    const result = await this.chat.send(id, channel, actor, body);
    return { data: result.message, meta: { duplicate: result.duplicate } };
  }

  @Post(':id/chat/:channel/read')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @ApiOperation({ summary: 'Staff: mark one thread read' })
  async read(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() body: MarkSupportChatReadDto | undefined,
    @CurrentUser() actor: Actor,
  ) {
    return { data: await this.chat.markRead(id, channel, actor, body?.throughMessageId) };
  }
}
