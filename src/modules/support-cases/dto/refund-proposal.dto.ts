import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';
import { PaginationDto } from '../../../shared/dto';
import { LIABLE_PARTIES } from '../support-case-policy';
import { SUPPORT_CASE_MAX_REASON_LENGTH } from '../support-case.constants';

const trimString = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);
const MAX_VND = 1_000_000_000;

/** D3: the assigned service manager proposes a wallet refund; no money moves until another manager approves. */
export class ProposeRefundDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
  @ApiProperty({ description: 'The case workflowVersion the manager saw.' }) @IsInt() @Min(0) @Max(2147483646) expectedVersion: number;
  @ApiProperty({ description: 'Customer net refund in VND. 0 is allowed only for a voucher-funded invoice (grossRefundVnd set).' })
  @IsInt() @Min(0) @Max(MAX_VND) amount: number;
  @ApiPropertyOptional({ description: 'Voucher-funded invoice only: the original gross amount to refund.' })
  @IsOptional() @IsInt() @Min(1) @Max(MAX_VND) grossRefundVnd?: number;
  @ApiProperty({ enum: LIABLE_PARTIES }) @IsIn(LIABLE_PARTIES) liableParty: (typeof LIABLE_PARTIES)[number];
  @ApiProperty({ minLength: 10, maxLength: SUPPORT_CASE_MAX_REASON_LENGTH })
  @IsString() @Transform(trimString) @Length(10, SUPPORT_CASE_MAX_REASON_LENGTH) reason: string;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @Length(1, 500, { each: true }) evidenceRefs?: string[];
}

/** Approve or withdraw: the command id makes a retry return the same receipt. */
export class DecideRefundProposalDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') commandId: string;
}

export class RejectRefundProposalDto extends DecideRefundProposalDto {
  @ApiProperty({ minLength: 10, maxLength: 500 })
  @IsString() @Transform(trimString) @Length(10, 500) note: string;
}

export class QueryRefundProposalQueueDto extends PaginationDto {}
