import { Controller, Get, Header, Module, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../shared/enums';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { invitationContactEnabled } from '../bookings/invitation-contact.service';
import { BusinessConfigService } from '../system-config/business-config.service';
import { guaranteeOffer, guaranteeOffered, readGuaranteePolicy } from './guarantee-policy';

/** What the booking screen shows before the customer chooses the guarantee. Says whether it is offered, never why. */
@ApiTags('Booking guarantee')
@Controller('booking-guarantee')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.CUSTOMER)
@ApiBearerAuth()
export class BookingGuaranteeController {
  constructor(private readonly dataSource: DataSource, private readonly config: BusinessConfigService) {}

  @Get('policy')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Khách: khoản đảm bảo có áp dụng không, số tiền, phiên bản điều khoản, số dư ví hiện có; thợ được mời có được liên hệ trước khi nhận không' })
  @ApiOkResponse({ schema: { example: { data: { offered: false, amountVnd: 50000, policyVersion: 'BG1-50000-9000', availableBalanceVnd: 0, shortfallVnd: 50000, minTopUpVnd: 10000, invitedContact: false } } } })
  async policy(@Req() req: { user: { id: string } }) {
    const policy = await readGuaranteePolicy(this.config);
    const offered = await guaranteeOffered(this.dataSource.manager, policy, req.user.id);
    const [wallet] = await this.dataSource.query('SELECT balance FROM customer_wallets WHERE user_id = $1', [req.user.id]) as Array<{ balance: string }>;
    // Always answered, offered or not: the consent screen tells the customer who may contact them.
    return { data: { ...guaranteeOffer(policy, offered, Number(wallet?.balance ?? 0)), invitedContact: await invitationContactEnabled(this.config) } };
  }
}

/** Only the policy read has a route of its own; every other rule runs inside the booking, payment and support commands. */
@Module({ controllers: [BookingGuaranteeController] })
export class BookingGuaranteeModule {}
