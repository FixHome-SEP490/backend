import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { MessagingModule } from '../messaging/messaging.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ServiceManagerMatchingController } from './service-manager-matching.controller';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

@Module({
  imports: [BookingsModule, MessagingModule, NotificationsModule],
  controllers: [ServiceManagerMatchingController],
  providers: [ServiceManagerMatchingService],
})
export class ServiceManagerMatchingModule {}
