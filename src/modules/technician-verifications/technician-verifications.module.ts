// src/modules/technician-verifications/technician-verifications.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TechnicianVerificationsController } from './technician-verifications.controller';
import { AdminTechnicianVerificationsController } from './admin-technician-verifications.controller';
import { AdminSupplementalDocumentsController, OwnerSupplementalDocumentsController } from './supplemental-documents.controller';
import { SupplementalDocumentsService } from './supplemental-documents.service';
import { StaffSupplementUploadInterceptor } from './staff-supplement-upload.interceptor';
import { TechnicianVerificationsService } from './technician-verifications.service';
import { TechnicianVerification } from './entities/technician-verification.entity';
import { VerificationDocument } from './entities/verification-document.entity';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { KycStorageService } from './kyc-storage.service';
import { KycOrphanSweepService } from './kyc-orphan-sweep.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { FaceMatchModule } from '../face-match/face-match.module';
import { Wallet } from '../wallet/entities/wallet.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      TechnicianVerification,
      VerificationDocument,
      TechnicianProfile,
      Wallet,
    ]),
    NotificationsModule,
    FaceMatchModule,
  ],
  controllers: [
    TechnicianVerificationsController,
    AdminTechnicianVerificationsController,
    AdminSupplementalDocumentsController,
    OwnerSupplementalDocumentsController,
  ],
  providers: [TechnicianVerificationsService, SupplementalDocumentsService, KycStorageService, KycOrphanSweepService, StaffSupplementUploadInterceptor],
  exports: [TechnicianVerificationsService, KycStorageService, TypeOrmModule],
})
export class TechnicianVerificationsModule {}
