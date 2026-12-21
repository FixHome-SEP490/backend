import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ServiceManagerTechnicianCooperationController, TechnicianCooperationController } from './technician-cooperation.controllers';
import { TechnicianCooperationReconcileService } from './technician-cooperation-reconcile.service';
import { TechnicianCooperationService } from './technician-cooperation.service';

@Module({
  imports: [NotificationsModule],
  controllers: [TechnicianCooperationController, ServiceManagerTechnicianCooperationController],
  providers: [TechnicianCooperationService, TechnicianCooperationReconcileService],
  exports: [TechnicianCooperationService],
})
export class TechnicianCooperationModule {}
