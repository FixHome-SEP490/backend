import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, RequirePermission, Roles } from '../../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../../common/guards';
import { RiskLimit } from '../../../common/rate-limit/risk-rate-limit';
import { Role } from '../../../shared/enums';
import { IMAGE_MAX_BYTES } from '../../../shared/utils/media-signature';
import type { ChatAttachmentContent, ChatAttachmentFile } from '../../messaging/chat-attachment-storage.service';
import { ListSupportChatMessagesQueryDto, MarkSupportChatReadDto, SendSupportChatImageDto, SendSupportChatMessageDto } from '../dto/support-case-chat.dto';
import { SupportCaseChatService } from './support-case-chat.service';

type Actor = { id: string; role: string };

const imageUpload = () => FileInterceptor('file', { limits: { fileSize: IMAGE_MAX_BYTES, files: 1 } });
const IMAGE_BODY = { schema: { type: 'object', required: ['file', 'clientMessageId'], properties: {
  file: { type: 'string', format: 'binary' }, clientMessageId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } } } };
const binary = { schema: { type: 'string', format: 'binary' } };
const IMAGE_RESPONSE = { description: 'The photo sent as this message', content: { 'image/jpeg': binary, 'image/png': binary, 'image/webp': binary } };

/** Private bytes: never cached by a shared or browser cache, never sniffed as something else. */
function sendImageBytes(response: Response, content: ChatAttachmentContent): void {
  response.setHeader('Cache-Control', 'private, no-store, max-age=0');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.status(HttpStatus.OK);
  response.setHeader('Content-Type', content.mimeType);
  response.setHeader('Content-Length', String(content.buffer.length));
  response.end(content.buffer);
}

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

  @Post('mine/:id/chat/attachments')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own') // same right to write as a text message
  @RiskLimit('message-attachment')
  @UseInterceptors(imageUpload())
  @ApiConsumes('multipart/form-data')
  @ApiBody(IMAGE_BODY)
  @ApiOperation({ summary: 'Customer/Technician: send a photo (jpeg/png/webp, 10 MB) to FixHome on my support case' })
  async mineSendImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SendSupportChatImageDto,
    @CurrentUser() actor: Actor,
    @UploadedFile() file?: ChatAttachmentFile,
  ) {
    const channel = await this.chat.partyChannel(id, actor);
    const result = await this.chat.sendImage(id, channel, actor, body.clientMessageId, file);
    return { data: result.message, meta: { duplicate: result.duplicate } };
  }

  @Get('mine/:id/chat/messages/:messageId/attachment')
  @Roles(Role.CUSTOMER, Role.TECHNICIAN)
  @RequirePermission('order:read_related', 'profile:read_own')
  @ApiOkResponse(IMAGE_RESPONSE)
  @ApiOperation({ summary: 'Customer/Technician: the photo of a message in my thread' })
  async mineImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() actor: Actor,
    @Res() response: Response,
  ): Promise<void> {
    const channel = await this.chat.partyChannel(id, actor);
    sendImageBytes(response, await this.chat.imageContent(id, channel, actor, messageId));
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

  @Post(':id/chat/:channel/attachments')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SERVICE_MANAGER)
  @RequirePermission('support:resolve')
  @RiskLimit('message-attachment')
  @UseInterceptors(imageUpload())
  @ApiConsumes('multipart/form-data')
  @ApiBody(IMAGE_BODY)
  @ApiOperation({ summary: 'Manager holding the case: send a photo (jpeg/png/webp, 10 MB) on one thread' })
  async sendImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Body() body: SendSupportChatImageDto,
    @CurrentUser() actor: Actor,
    @UploadedFile() file?: ChatAttachmentFile,
  ) {
    const result = await this.chat.sendImage(id, channel, actor, body.clientMessageId, file);
    return { data: result.message, meta: { duplicate: result.duplicate } };
  }

  @Get(':id/chat/:channel/messages/:messageId/attachment')
  @Roles(Role.SERVICE_MANAGER, Role.ADMIN)
  @RequirePermission('support:read_all')
  @ApiOkResponse(IMAGE_RESPONSE)
  @ApiOperation({ summary: 'Staff: the photo of a message in one thread' })
  async image(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('channel') channel: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentUser() actor: Actor,
    @Res() response: Response,
  ): Promise<void> {
    sendImageBytes(response, await this.chat.imageContent(id, channel, actor, messageId));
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
