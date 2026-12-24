import { forwardRef, Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { SupportCasesModule } from '../support-cases/support-cases.module';
import { CustomerWalletModule } from '../customer-wallet/customer-wallet.module';
import { CustomerWalletController } from './customer-wallet.controller';
import { AdminPaymentsController } from './admin-payments.controller';
import { AdminPaymentsService } from './admin-payments.service';
import { AdminRevenueController } from './admin-revenue.controller';
import { AdminRevenueService } from './admin-revenue.service';
import { WalletModule } from '../wallet/wallet.module';
import { Booking } from '../bookings/entities/booking.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { FinanceController, FundedFinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { CashIntentController } from './cash-intent.controller';

import { CashPaymentIntent } from './entities/cash-payment-intent.entity';
import { VnpayController } from './vnpay/vnpay.controller';
import { Payment } from './entities/payment.entity';
import { PlatformDue } from './entities/platform-due.entity';
import {
  PAYMENT_VERIFICATION_PORT,
} from './payment-verification.port';
import { UnconfiguredPaymentVerificationAdapter } from './unconfigured-payment-verification.adapter';
import { VouchersModule } from '../vouchers/vouchers.module';
import { GUARANTEE_SETTLER } from '../booking-guarantee/booking-guarantee';

import { InspectionFeeController } from './inspection-fee.controller';
@Module({
  imports: [
    HttpModule,
    AuditLogModule,
    SupportCasesModule,
    CustomerWalletModule,
    VouchersModule,
    forwardRef(() => WalletModule),
    TypeOrmModule.forFeature([
      Booking,
      TechnicianAssignment,
      CashSettlement,
      CommissionDue,
      Invoice,
      ServiceOrder,
      Payment,
      PlatformDue,
      CashPaymentIntent,
    ]),
  ],
  controllers: [FinanceController, FundedFinanceController, CashIntentController, VnpayController, CustomerWalletController, AdminPaymentsController, AdminRevenueController, InspectionFeeController],
  providers: [
    FinanceService,
    { provide: GUARANTEE_SETTLER, useExisting: FinanceService },
    AdminPaymentsService,
    AdminRevenueService,
    UnconfiguredPaymentVerificationAdapter,
    {
      provide: PAYMENT_VERIFICATION_PORT,
      useExisting: UnconfiguredPaymentVerificationAdapter,
    },
  ],
  exports: [FinanceService, GUARANTEE_SETTLER],
})
export class FinanceModule {}
