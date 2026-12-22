import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Role } from '../../shared/enums';
import { NotificationsService } from '../notifications/notifications.service';
import { User } from '../users/entities/user.entity';

/** Non-blocking notifications for the warranty flow; a failure never fails the action. */
@Injectable()
export class WarrantyNotifier {
  private readonly logger = new Logger(WarrantyNotifier.name);

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async toUser(
    userId: string | null | undefined,
    title: string,
    message: string,
    type: string,
    orderId: string,
    claimId?: string,
  ): Promise<void> {
    if (!userId || !this.notifications) return;
    try {
      await this.notifications.createNotification({
        userId,
        title,
        message,
        type,
        // The claim when known: an order can hold several, and the apps open the one the notification is about.
        referenceId: claimId ?? orderId,
        referenceType: claimId ? 'WARRANTY_CLAIM' : 'SERVICE_ORDER',
      });
    } catch (error) {
      this.logger.warn(`Warranty notification failed: ${(error as Error).message}`);
    }
  }

  async toManagers(title: string, message: string, type: string, orderId: string, claimId?: string): Promise<void> {
    if (!this.notifications) return;
    try {
      const managers = await this.userRepo.find({ where: { role: Role.SERVICE_MANAGER }, select: ['id'] });
      await this.notifications.createManyNotifications(
        managers.map((manager) => ({
          userId: manager.id,
          title,
          message,
          type,
          referenceId: claimId ?? orderId,
          referenceType: claimId ? 'WARRANTY_CLAIM' : 'SERVICE_ORDER',
        })),
      );
    } catch (error) {
      this.logger.warn(`Warranty manager notification failed: ${(error as Error).message}`);
    }
  }
}
