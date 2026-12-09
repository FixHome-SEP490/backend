import { ApiProperty } from '@nestjs/swagger';
import { VoucherCampaignState, VoucherDiscount } from '../voucher.types';

/** UNUSED: the customer can still use it. USED: paid with it, gone from the wallet. EXPIRED: never used and the campaign has ended. */
export type AdminVoucherGrantState = 'UNUSED' | 'USED' | 'EXPIRED';

export class AdminVoucherGrantCampaignDto {
  @ApiProperty() id: string;
  @ApiProperty() code: string;
  @ApiProperty() name: string;
  @ApiProperty({ enum: VoucherDiscount }) discount: VoucherDiscount;
  @ApiProperty() value: number;
  @ApiProperty({ nullable: true }) capVnd: number | null;
  @ApiProperty() minimumVnd: number;
  @ApiProperty() endsAt: Date;
  @ApiProperty({ enum: VoucherCampaignState }) status: VoucherCampaignState;
}

export class AdminVoucherGrantCustomerDto {
  @ApiProperty() id: string;
  @ApiProperty() fullName: string;
  @ApiProperty({ nullable: true }) email: string | null;
  @ApiProperty({ nullable: true }) phoneNumber: string | null;
}

export class AdminVoucherGrantDto {
  @ApiProperty() id: string;
  @ApiProperty() grantedAt: Date;
  @ApiProperty({ nullable: true }) usedAt: Date | null;
  @ApiProperty({ enum: ['UNUSED', 'USED', 'EXPIRED'] }) state: AdminVoucherGrantState;
  /** The customer is paying with it right now; it cannot be deleted until that ends. */
  @ApiProperty() holding: boolean;
  @ApiProperty({ type: AdminVoucherGrantCampaignDto }) campaign: AdminVoucherGrantCampaignDto;
  @ApiProperty({ type: AdminVoucherGrantCustomerDto }) customer: AdminVoucherGrantCustomerDto;
}

export class AdminVoucherGrantPageMetaDto {
  @ApiProperty() page: number;
  @ApiProperty() limit: number;
  @ApiProperty() total: number;
  @ApiProperty() totalPages: number;
}

export class AdminVoucherGrantPageDto {
  @ApiProperty({ type: [AdminVoucherGrantDto] }) data: AdminVoucherGrantDto[];
  @ApiProperty({ type: AdminVoucherGrantPageMetaDto }) meta: AdminVoucherGrantPageMetaDto;
}

export class VoucherGrantResultDto {
  @ApiProperty() customerId: string;
  @ApiProperty() claimId: string;
}

export class VoucherGrantSkipDto {
  @ApiProperty() customerId: string;
  /** NOT_ELIGIBLE: not an active customer. ALREADY_GRANTED: still holds an unused voucher of this campaign. */
  @ApiProperty({ enum: ['NOT_ELIGIBLE', 'ALREADY_GRANTED'] }) reason: 'NOT_ELIGIBLE' | 'ALREADY_GRANTED';
}

export class VoucherGrantBatchResultDto {
  @ApiProperty({ type: [VoucherGrantResultDto] }) granted: VoucherGrantResultDto[];
  @ApiProperty({ type: [VoucherGrantSkipDto] }) skipped: VoucherGrantSkipDto[];
}

export class VoucherGrantRevokeResultDto {
  @ApiProperty() id: string;
  @ApiProperty() revoked: true;
}
