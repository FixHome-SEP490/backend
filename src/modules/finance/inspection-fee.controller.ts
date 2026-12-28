import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { BusinessConfigService } from '../system-config/business-config.service';
import { readInspectionFeePolicy } from './inspection-fee-terms';

/**
 * The inspection fee policy a booking screen shows before the customer agrees.
 * The booking sends back policyVersion; the server freezes the terms it matched.
 */
@ApiTags('Inspection fee')
@Controller('inspection-fee')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class InspectionFeeController {
  constructor(private readonly config: BusinessConfigService) {}

  @Get('policy')
  @ApiOperation({ summary: 'Current inspection fee policy: enabled, amountVnd, policyVersion. OFF until the PO enables it.' })
  @ApiOkResponse({ schema: { example: { data: { enabled: false, amountVnd: 50000, policyVersion: 'IF1-50000' } } } })
  async policy() {
    return { data: await readInspectionFeePolicy(this.config) };
  }
}
