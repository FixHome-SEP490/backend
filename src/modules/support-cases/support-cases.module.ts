import { CustomerWalletModule } from '../customer-wallet/customer-wallet.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AccountHelpController } from './account-help.controller';
import { AccountHelpService } from './account-help.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { MediaModule } from '../media/media.module';
import { MessagingModule } from '../messaging/messaging.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { Booking } from '../bookings/entities/booking.entity';
import { CashSettlement } from '../service-orders/entities/cash-settlement.entity';
import { Invoice } from '../service-orders/entities/invoice.entity';
import { ServiceOrder } from '../service-orders/entities/service-order.entity';
import { TechnicianAssignment } from '../service-orders/entities/technician-assignment.entity';
import { SupportCasesController } from './support-cases.controller';
import { CustomerStopRequestController } from './customer-stop-request.controller';
import { SupportCasesService } from './support-cases.service';
import { SupportCase, SupportCaseChatRead, SupportCaseMessage } from './entities';
import { User } from '../users/entities/user.entity';
import { SupportCaseChatController } from './chat/support-case-chat.controller';
import { SupportCaseChatService } from './chat/support-case-chat.service';
import { SupportChatGateway } from './chat/support-case-chat.gateway';
import { ReputationModule } from '../reputation/reputation.module';
import { TechnicianReportService } from './technician-report.service';
import { OnsiteInterruptionController } from './onsite-interruption.controller';
import { GroupStopController } from './group-stop.controller';
import { GroupStopService } from './group-stop.service';
import { ContactAttemptsController } from './contact-attempts.controller';
import { ContactAttemptsService } from './contact-attempts.service';
import { AdminResponseController } from './admin-response.controller';
import { AdminResponseService } from './admin-response.service';
import { SafetyPauseController } from './safety-pause.controller';
import { SafetyPauseService } from './safety-pause.service';
import { SupportInboxService } from './support-inbox.service';
import { ScopedSupportCasesService } from './scoped-support-cases.service';
import { RefundProposalService } from './refund-proposal.service';
import { RefundProposalController } from './refund-proposal.controller';
import { QuoteDisputeDecisionController } from './quote-dispute-decision.controller';

@Module({
  imports: [
    AuditLogModule,
    AuthModule,
    MediaModule,
    CustomerWalletModule,
    MessagingModule,
    NotificationsModule,
    ReputationModule,
    TypeOrmModule.forFeature([
      SupportCase,
      Booking,
      ServiceOrder,
      Invoice,
      CashSettlement,
      TechnicianAssignment,
      SupportCaseMessage,
      SupportCaseChatRead,
      User,
    ]),
  ],
  controllers: [SupportCasesController, CustomerStopRequestController, OnsiteInterruptionController, GroupStopController,
    SupportCaseChatController, ContactAttemptsController, SafetyPauseController, AdminResponseController, RefundProposalController,
    QuoteDisputeDecisionController, AccountHelpController],
  providers: [SupportCasesService, TechnicianReportService, GroupStopService, SupportCaseChatService, SupportChatGateway,
    ContactAttemptsService, SafetyPauseService, AdminResponseService, SupportInboxService, ScopedSupportCasesService, RefundProposalService,
    AccountHelpService],
  exports: [SupportCasesService, SupportCaseChatService],
})
export class SupportCasesModule {}
