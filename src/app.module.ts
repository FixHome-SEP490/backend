// src/app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { CloudinaryModule } from './shared/cloudinary';
import { validate } from './config';

// Phase 0 — Bootstrap infrastructure
import { SystemConfigModule } from './modules/system-config/system-config.module';
import { RbacModule } from './modules/rbac/rbac.module';
import { AuditLogModule } from './modules/audit-log/audit-log.module';

// Feature modules
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { TechniciansModule } from './modules/technicians/technicians.module';
import { TechnicianAssignmentModule } from './modules/technician-assignment/technician-assignment.module';
import { ServiceAreasModule } from './modules/service-areas/service-areas.module';
import { ServicesModule } from './modules/services/services.module';
import { BookingsModule } from './modules/bookings/bookings.module';
import { AiDiagnosisModule } from './modules/ai-diagnosis/ai-diagnosis.module';
import { ServiceOrdersModule } from './modules/service-orders/service-orders.module';
import { ReputationModule } from './modules/reputation/reputation.module';
import { QuotationsModule } from './modules/quotations/quotations.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { MediaModule } from './modules/media/media.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { HealthModule } from './modules/health/health.module';
import { TechnicianVerificationsModule } from './modules/technician-verifications/technician-verifications.module';
import { TechnicianOfficeVisitsModule } from './modules/technician-office-visits/technician-office-visits.module';
import { TechnicianCooperationModule } from './modules/technician-cooperation/technician-cooperation.module';
import { CustomerVerificationsModule } from './modules/customer-verifications/customer-verifications.module';
import { TechnicianSkillVerificationsModule } from './modules/technician-skill-verifications/technician-skill-verifications.module';
import { SupportCasesModule } from './modules/support-cases/support-cases.module';
import { CustomerRiskModule } from './modules/customer-risk/customer-risk.module';
import { QuoteReportModule } from './modules/quote-report/quote-report.module';
import { FinanceModule } from './modules/finance/finance.module';
import { BookingGuaranteeModule } from './modules/booking-guarantee/booking-guarantee.controller';
import { MailModule } from './modules/mail/mail.module';
import { SmsModule } from './modules/sms/sms.module';
import { GeoModule } from './modules/geo/geo.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { VouchersModule } from './modules/vouchers/vouchers.module';
// Loaded last on purpose: it reaches SupportCasesService, whose file and FinanceService import
// each other; finance must finish loading first or Nest sees an undefined constructor parameter.
import { VisitGroupsModule } from './modules/visit-groups/visit-groups.module';
import { BookingDraftsModule } from './modules/booking-drafts/booking-drafts.module';
import { SecurityModule } from './modules/security/security.module';
import { ServiceManagerMatchingModule } from './modules/service-manager-matching/service-manager-matching.module';
import { FinanceTraceModule } from './modules/service-order-finance-trace/finance-trace.module';

@Module({
  imports: [
    // Global configuration
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate,
    }),

    // Database
    DatabaseModule,

    // Cloudinary (global — available to all modules)
    CloudinaryModule,

    // Phase 0 — Bootstrap infrastructure (global modules)
    SystemConfigModule,
    RbacModule,
    AuditLogModule,

    // Feature modules
    AuthModule,
    UsersModule,
    TechniciansModule,
    TechnicianAssignmentModule,
    ServiceAreasModule,
    ServicesModule,
    BookingsModule,
    VisitGroupsModule,
    BookingDraftsModule,
    AiDiagnosisModule,
    ServiceOrdersModule,
    ReputationModule,
    QuotationsModule,
    NotificationsModule,
    MessagingModule,
    ReviewsModule,
    CategoriesModule,
    MediaModule,
    DashboardModule,
    HealthModule,
    TechnicianVerificationsModule,
    TechnicianOfficeVisitsModule,
    TechnicianCooperationModule,
    CustomerVerificationsModule,
    TechnicianSkillVerificationsModule,
    SupportCasesModule,
    CustomerRiskModule,
    QuoteReportModule,
    FinanceModule,
    BookingGuaranteeModule,
    WalletModule,
    VouchersModule,
    MailModule,
    SmsModule,
    GeoModule,
    SecurityModule,
    ServiceManagerMatchingModule,
    FinanceTraceModule,
  ],
})
export class AppModule {}

