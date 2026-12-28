import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BookingsModule } from '../bookings/bookings.module';
import { SupportCasesModule } from '../support-cases/support-cases.module';
import { VisitGroupsModule } from '../visit-groups/visit-groups.module';
import { Address } from '../users/entities/address.entity';
import { PrivateBookingPhotoUpload } from '../media/entities/private-booking-photo-upload.entity';
import { BookingDraft } from './entities/booking-draft.entity';
import { BookingDraftSubmitReceipt } from './entities/booking-draft-submit-receipt.entity';
import { AssistedBookingDraft } from './entities/assisted-booking-draft.entity';
import { BookingDraftsController } from './booking-drafts.controller';
import { BookingDraftsService } from './booking-drafts.service';
import { AssistedBookingDraftsController, MyAssistedBookingDraftsController } from './assisted-booking-drafts.controller';
import { AssistedBookingDraftsService } from './assisted-booking-drafts.service';

@Module({
  imports: [BookingsModule, VisitGroupsModule, SupportCasesModule,
    TypeOrmModule.forFeature([BookingDraft, BookingDraftSubmitReceipt, AssistedBookingDraft, Address, PrivateBookingPhotoUpload])],
  controllers: [BookingDraftsController, AssistedBookingDraftsController, MyAssistedBookingDraftsController],
  providers: [BookingDraftsService, AssistedBookingDraftsService],
})
export class BookingDraftsModule {}
