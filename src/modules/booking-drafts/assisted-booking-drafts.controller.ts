import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission, Roles } from '../../common/decorators';
import { JwtAuthGuard, PermissionGuard, RolesGuard } from '../../common/guards';
import { RiskLimit } from '../../common/rate-limit/risk-rate-limit';
import { Role } from '../../shared/enums';
import {
  AcceptAssistedDraftDto, AssistedDraftCaseQueryDto, DeclineAssistedDraftDto, PreviewAssistedDraftDto, PreviewMyAssistedDraftDto, ProposeAssistedDraftDto,
  QueryMyAssistedDraftsDto, ReviseAssistedDraftDto, WithdrawAssistedDraftDto,
} from './assisted-booking-draft.dto';
import { AssistedBookingDraftsService } from './assisted-booking-drafts.service';

type Actor = { id: string; role: string };
const wrap = <T extends { replayed: boolean }>({ replayed, ...data }: T) => ({ data, meta: { replayed } });

/**
 * D2 (SM UAT closure 23/12/2026): the service manager in charge of a support case prepares a booking request for its
 * customer. The guard's permission is only the first gate (60 s cache); the service re-reads all four codes in the transaction.
 */
@ApiTags('Assisted booking drafts')
@ApiBearerAuth()
@Controller('assisted-booking-drafts')
@Roles(Role.SERVICE_MANAGER)
@UseGuards(JwtAuthGuard, RolesGuard, PermissionGuard)
@RequirePermission('booking:draft_assist')
export class AssistedBookingDraftsController {
  constructor(private readonly drafts: AssistedBookingDraftsService) {}

  @Get('context')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: địa chỉ đã lưu của khách trong hồ sơ, hạn mức lượt chờ và các cờ trước khi soạn' })
  async context(@Query() query: AssistedDraftCaseQueryDto, @CurrentUser() actor: Actor) {
    return { data: await this.drafts.context(query.caseId, actor) };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: các bản nháp đặt lịch của một hồ sơ, mới nhất trước' })
  async list(@Query() query: AssistedDraftCaseQueryDto, @CurrentUser() actor: Actor) {
    return { data: await this.drafts.listForCase(query.caseId, actor) };
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: xem trước báo giá và điều kiện, không ghi gì' })
  async preview(@Body() dto: PreviewAssistedDraftDto, @CurrentUser() actor: Actor) {
    return { data: await this.drafts.preview(dto, actor) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: gửi bản nháp cho khách xác nhận; chưa tạo lịch nào' })
  async propose(@Body() dto: ProposeAssistedDraftDto, @CurrentUser() actor: Actor) {
    return wrap(await this.drafts.propose(dto, actor));
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: sửa bản nháp đang chờ (tăng phiên bản)' })
  async revise(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviseAssistedDraftDto, @CurrentUser() actor: Actor) {
    return wrap(await this.drafts.revise(id, dto, actor));
  }

  @Post(':id/withdraw')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'SM: rút bản nháp đang chờ' })
  async withdraw(@Param('id', ParseUUIDPipe) id: string, @Body() dto: WithdrawAssistedDraftDto, @CurrentUser() actor: Actor) {
    return wrap(await this.drafts.withdraw(id, dto, actor));
  }
}

/** D2: the customer reads, accepts or declines what FixHome prepared. Accepting is the customer's own booking request. */
@ApiTags('Assisted booking drafts')
@ApiBearerAuth()
@Controller('assisted-booking-drafts/mine')
@Roles(Role.CUSTOMER)
@UseGuards(JwtAuthGuard, RolesGuard)
export class MyAssistedBookingDraftsController {
  constructor(private readonly drafts: AssistedBookingDraftsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: bản nháp đặt lịch FixHome soạn cho mình' })
  async list(@Query() query: QueryMyAssistedDraftsDto, @CurrentUser() customer: Actor) {
    return this.drafts.mine(query, customer);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: chi tiết bản nháp, kèm báo giá tính lại lúc này' })
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() customer: Actor) {
    return { data: await this.drafts.mineDetail(id, customer) };
  }

  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: xem lại giá và điều kiện sau khi chỉnh bản nháp, không ghi gì' })
  async preview(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PreviewMyAssistedDraftDto, @CurrentUser() customer: Actor) {
    return { data: await this.drafts.previewMine(id, dto, customer) };
  }

  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @RiskLimit('booking-create')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: xác nhận bản nháp, tạo yêu cầu đặt lịch như khách tự đặt; gửi lại cùng mã trả cùng kết quả' })
  async accept(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AcceptAssistedDraftDto, @CurrentUser() customer: Actor) {
    return wrap(await this.drafts.accept(id, dto, customer));
  }

  @Post(':id/decline')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: từ chối bản nháp, có thể kèm ghi chú; không tạo lịch' })
  async decline(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeclineAssistedDraftDto, @CurrentUser() customer: Actor) {
    return wrap(await this.drafts.decline(id, dto, customer));
  }
}
