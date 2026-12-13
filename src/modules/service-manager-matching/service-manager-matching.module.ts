import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { ServiceManagerMatchingController } from './service-manager-matching.controller';
import { ServiceManagerMatchingService } from './service-manager-matching.service';

@Module({ imports: [BookingsModule], controllers: [ServiceManagerMatchingController], providers: [ServiceManagerMatchingService] })
export class ServiceManagerMatchingModule {}
