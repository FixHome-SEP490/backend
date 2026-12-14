import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RbacModule } from '../rbac/rbac.module';
import { Booking } from '../bookings/entities/booking.entity';
import { User } from '../users/entities/user.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { InvoiceItem } from '../service-orders/entities/invoice-item.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { CommissionDue } from '../service-orders/entities/commission-due.entity';
import { Payment } from '../finance/entities/payment.entity';
import { CashPaymentIntent } from '../finance/entities/cash-payment-intent.entity';
import { PlatformDue } from '../finance/entities/platform-due.entity';
import { VisitGroupPayment } from '../visit-groups/entities/visit-group-payment.entity';
import { WalletTransaction } from '../wallet/entities/wallet-transaction.entity';
import { CustomerWalletTransaction } from '../customer-wallet/entities/customer-wallet-transaction.entity';
import { SupportCase } from '../support-cases/entities/support-case.entity';
import { VoucherPaymentLink, VoucherFundingEntry } from '../vouchers/entities/voucher-funding.entity';
import { FinanceTraceController } from './finance-trace.controller';
import { FinanceTraceService } from './finance-trace.service';

@Module({
  imports: [
    RbacModule,
    TypeOrmModule.forFeature([
      ServiceOrder, Booking, Invoice, InvoiceItem, Payment, CashSettlement, CashPaymentIntent,
      VisitGroupPayment, CommissionDue, PlatformDue, WalletTransaction, CustomerWalletTransaction,
      SupportCase, VoucherPaymentLink, VoucherFundingEntry, User,
    ]),
  ],
  controllers: [FinanceTraceController],
  providers: [FinanceTraceService],
})
export class FinanceTraceModule {}
