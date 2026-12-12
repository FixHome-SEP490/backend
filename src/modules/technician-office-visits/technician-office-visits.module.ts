import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MailModule } from '../mail/mail.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { TechnicianSkill } from '../technicians/entities/technician-skill.entity';
import { TechnicianSkillVerification } from '../technicians/entities/technician-skill-verification.entity';
import { TechnicianServiceArea } from '../technicians/entities/technician-service-area.entity';
import { Service } from '../services/entities/service.entity';
import { TechnicianVerification } from '../technician-verifications/entities/technician-verification.entity';
import { VerificationDocument } from '../technician-verifications/entities/verification-document.entity';
import { Wallet } from '../wallet/entities/wallet.entity';
import { User } from '../users/entities/user.entity';
import { OfficeVisit } from './entities/office-visit.entity';
import { VisitOffice } from './entities/visit-office.entity';
import {
  AdminOfficeVisitsController,
  AdminProfileReviewsController,
  AdminVisitOfficesController,
  TechnicianOfficeVisitController,
} from './office-visit.controllers';
import { OfficeVisitsService } from './office-visits.service';
import { ProfileReviewService } from './profile-review.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([VisitOffice, OfficeVisit, TechnicianProfile, TechnicianSkill, TechnicianSkillVerification, TechnicianServiceArea, Service, TechnicianVerification, VerificationDocument, Wallet, User]),
    NotificationsModule,
    MailModule,
  ],
  controllers: [TechnicianOfficeVisitController, AdminVisitOfficesController, AdminOfficeVisitsController, AdminProfileReviewsController],
  providers: [OfficeVisitsService, ProfileReviewService],
  exports: [OfficeVisitsService],
})
export class TechnicianOfficeVisitsModule {}
