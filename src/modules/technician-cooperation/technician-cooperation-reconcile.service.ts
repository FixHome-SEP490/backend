import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { startBackgroundJob } from '../../common/background-job';
import { TechnicianCooperationService } from './technician-cooperation.service';

/** C04: marks exits whose old obligations are over and releases a held reserve once (D04 official adapter still open). */
@Injectable()
export class TechnicianCooperationReconcileService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TechnicianCooperationReconcileService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly cooperation: TechnicianCooperationService) {}

  onModuleInit(): void {
    this.timer = startBackgroundJob('technician cooperation reconcile', this.logger, async () => { await this.cooperation.reconcile(); });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
