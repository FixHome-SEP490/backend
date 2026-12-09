import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
  ApiOkResponse,
  ApiCreatedResponse,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import {
  ApplyVoucherDto,
  ClaimVoucherDto,
  CreateVoucherCampaignDto,
  GrantPersonalVoucherBatchDto,
  GrantPersonalVoucherDto,
  ListVoucherGrantsQueryDto,
  VoucherCampaignStatusDto,
  UpdateVoucherCampaignDto,
  VoucherCampaignLifecycleDto,
} from './dto/voucher.dto';
import { VoucherActor } from './voucher.types';
import { VouchersService } from './vouchers.service';
import { AdminVoucherCampaignDto } from './dto/admin-voucher-campaign-response.dto';
import {
  AdminVoucherGrantPageDto,
  VoucherGrantBatchResultDto,
  VoucherGrantRevokeResultDto,
} from './dto/admin-voucher-grant-response.dto';
import {
  CustomerVoucherClaimDto,
  CustomerGeneralVoucherDto,
  CustomerVoucherReservationDto,
} from './dto/customer-voucher-response.dto';

@ApiTags('Vouchers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('vouchers')
export class VouchersController {
  constructor(
    @Inject(VouchersService) private readonly vouchers: VouchersService,
  ) {}

  @Post('campaigns')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Tạo bản nháp chương trình ưu đãi' })
  @ApiCreatedResponse({ type: AdminVoucherCampaignDto })
  createCampaign(
    @CurrentUser() actor: VoucherActor,
    @Body() dto: CreateVoucherCampaignDto,
  ): Promise<AdminVoucherCampaignDto> {
    return this.vouchers.createCampaign(actor, dto);
  }

  @Get('campaigns')
  @Roles(Role.ADMIN)
  @ApiOkResponse({ type: AdminVoucherCampaignDto, isArray: true })
  listCampaigns(@CurrentUser() actor: VoucherActor): Promise<AdminVoucherCampaignDto[]> {
    return this.vouchers.listCampaigns(actor);
  }

  @Get('campaigns/:id')
  @Roles(Role.ADMIN)
  @ApiOkResponse({ type: AdminVoucherCampaignDto })
  getCampaign(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ): Promise<AdminVoucherCampaignDto> {
    return this.vouchers.getCampaign(actor, id);
  }

  @Patch('campaigns/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Thay điều kiện của bản nháp chưa công bố' })
  @ApiOkResponse({ type: AdminVoucherCampaignDto })
  updateCampaign(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: UpdateVoucherCampaignDto,
  ): Promise<AdminVoucherCampaignDto> {
    return this.vouchers.updateCampaign(actor, id, dto);
  }

  @Patch('campaigns/:id/lifecycle')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Công bố, tạm dừng, tiếp tục hoặc lưu trữ chương trình' })
  @ApiOkResponse({ type: AdminVoucherCampaignDto })
  transitionCampaign(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: VoucherCampaignLifecycleDto,
  ): Promise<AdminVoucherCampaignDto> {
    return this.vouchers.transitionCampaign(actor, id, dto);
  }

  @Delete('campaigns/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Xoá chiến dịch khỏi danh sách: lưu trữ, khách không lưu/dùng được nữa; đơn đã trả tiền giữ nguyên' })
  @ApiOkResponse({ schema: { properties: { id: { type: 'string' }, deleted: { type: 'boolean' } } } })
  deleteCampaign(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ): Promise<{ id: string; deleted: true }> {
    return this.vouchers.deleteCampaign(actor, id);
  }

  @Patch('campaigns/:id/status')
  @Roles(Role.ADMIN)
  @ApiOkResponse({ type: AdminVoucherCampaignDto })
  setCampaignActive(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: VoucherCampaignStatusDto,
  ): Promise<AdminVoucherCampaignDto> {
    return this.vouchers.setCampaignActive(actor, id, dto.active);
  }

  @Post('campaigns/:id/grants')
  @Roles(Role.ADMIN)
  @ApiCreatedResponse({ type: CustomerVoucherClaimDto })
  grantPersonal(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: GrantPersonalVoucherDto,
  ) {
    return this.vouchers.grantPersonal(actor, id, dto);
  }

  @Post('campaigns/:id/grants/batch')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Cấp voucher cá nhân cho một hoặc nhiều khách hàng đã chọn' })
  @ApiCreatedResponse({ type: VoucherGrantBatchResultDto })
  grantPersonalBatch(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: GrantPersonalVoucherBatchDto,
  ): Promise<VoucherGrantBatchResultDto> {
    return this.vouchers.grantPersonalBatch(actor, id, dto);
  }

  @Get('grants')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Voucher đã cấp cho từng khách: ai nhận, đã dùng hay chưa' })
  @ApiOkResponse({ type: AdminVoucherGrantPageDto })
  listGrants(
    @CurrentUser() actor: VoucherActor,
    @Query() query: ListVoucherGrantsQueryDto,
  ): Promise<AdminVoucherGrantPageDto> {
    return this.vouchers.listGrants(actor, query);
  }

  @Delete('grants/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Xoá voucher đã cấp mà khách chưa dùng' })
  @ApiOkResponse({ type: VoucherGrantRevokeResultDto })
  revokeGrant(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ): Promise<VoucherGrantRevokeResultDto> {
    return this.vouchers.revokeGrant(actor, id);
  }

  @Get('general')
  @Roles(Role.CUSTOMER)
  @ApiOkResponse({ type: CustomerGeneralVoucherDto, isArray: true })
  browseGeneral(@CurrentUser() actor: VoucherActor) {
    return this.vouchers.browseGeneral(actor);
  }

  @Get('wallet')
  @Roles(Role.CUSTOMER)
  @ApiOkResponse({ type: CustomerVoucherClaimDto, isArray: true })
  wallet(@CurrentUser() actor: VoucherActor) {
    return this.vouchers.wallet(actor);
  }

  @Get('checkout-preview/:claimId/:scopeId')
  @Roles(Role.CUSTOMER)
  @ApiOperation({ summary: 'Xem trước giá ưu đãi từ hóa đơn đã chốt; chưa cho phép thanh toán bằng ưu đãi' })
  checkoutPreview(
    @CurrentUser() actor: VoucherActor,
    @Param('claimId', new ParseUUIDPipe({ version: '4' })) claimId: string,
    @Param('scopeId', new ParseUUIDPipe({ version: '4' })) scopeId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).length > 0) {
      throw new BadRequestException('Không gửi số tiền hoặc tham số vào bản xem trước ưu đãi.');
    }
    return this.vouchers.checkoutPreview(actor, claimId, scopeId);
  }

  @Get('checkout/:scopeId/hold')
  @Roles(Role.CUSTOMER)
  @ApiOperation({ summary: 'Voucher đang được giữ cho hóa đơn này (kèm giá xem trước), hoặc null' })
  hold(
    @CurrentUser() actor: VoucherActor,
    @Param('scopeId', new ParseUUIDPipe({ version: '4' })) scopeId: string,
  ) {
    return this.vouchers.getHold(actor, scopeId);
  }

  @Post('claim')
  @Roles(Role.CUSTOMER)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiCreatedResponse({ type: CustomerVoucherClaimDto })
  claim(@CurrentUser() actor: VoucherActor, @Body() dto: ClaimVoucherDto) {
    return this.vouchers.claim(actor, dto.code);
  }

  @Post('apply')
  @Roles(Role.CUSTOMER)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiCreatedResponse({ type: CustomerVoucherReservationDto })
  apply(@CurrentUser() actor: VoucherActor, @Body() dto: ApplyVoucherDto) {
    return this.vouchers.apply(actor, dto);
  }

  @Post('reservations/:id/release')
  @Roles(Role.CUSTOMER)
  @ApiCreatedResponse({ type: CustomerVoucherReservationDto })
  release(
    @CurrentUser() actor: VoucherActor,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    return this.vouchers.release(actor, id);
  }
  // No HTTP issue, redeem, settle or provider-pending endpoint.
}
