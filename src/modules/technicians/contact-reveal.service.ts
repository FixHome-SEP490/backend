import { HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { Role } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { hasFreshServiceManagerPermissions } from '../rbac/fresh-account-permissions';
import type { ContactRevealDto, ContactRevealField } from './dto/contact-reveal.dto';

export const SM_CONTACT_REVEAL_ACTION = 'SM_CONTACT_REVEAL';
export type ContactRevealTarget = 'customer' | 'technician';
export const CONTACT_REVEAL_PERMISSIONS: Record<ContactRevealTarget, string> = {
  customer: 'user:reveal_customer_contact',
  technician: 'user:reveal_technician_contact',
};

/** An email address, or a Vietnamese phone number written any usual way. An order code or an amount does not match. */
const CONTACT_IN_TEXT = /[^\s@]+@[^\s@]+\.[^\s@]+|(?<![\w-]|\d[.,])(?:\+?84|0)(?:[\s.()-]*\d){8,10}(?!\d)/;

/**
 * D4: a service manager opens one contact field of one customer or technician. The directory stays masked everywhere else.
 * The account's own permission is read fresh in the transaction, and the audit row commits before the value leaves here:
 * no audit, no value (503). The phone number and email never reach the audit row or a log line.
 */
@Injectable()
export class ContactRevealService {
  private readonly logger = new Logger(ContactRevealService.name);

  constructor(private readonly dataSource: DataSource, private readonly auditLogService: AuditLogService) {}

  async reveal(actor: { id: string; role: Role }, target: ContactRevealTarget, targetId: string, dto: ContactRevealDto):
  Promise<{ field: ContactRevealField; value: string | null; revealedAt: string }> {
    // The reason is stored in the audit log, so it must not carry what the log must not hold.
    if (CONTACT_IN_TEXT.test(dto.reason)) {
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Lý do không được chứa số điện thoại hoặc email.');
    }
    try {
      return await this.dataSource.transaction(async (tx) => {
        if (actor.role !== Role.SERVICE_MANAGER
          || !await hasFreshServiceManagerPermissions(tx, actor.id, ['user:read_all', CONTACT_REVEAL_PERMISSIONS[target]])) {
          throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Tài khoản chưa có quyền xem đầy đủ liên hệ.');
        }
        const column = dto.field === 'phone' ? 'phone_number' : 'email';
        const [user]: { value: string | null }[] = await tx.query(
          `SELECT ${column} AS value FROM users WHERE id = $1 AND role::text = $2`, [targetId, target]);
        if (!user) throw new NotFoundException(target === 'customer' ? 'Không tìm thấy khách hàng.' : 'Không tìm thấy kỹ thuật viên.');
        const value = user.value?.trim() || null;
        const revealedAt = new Date().toISOString();
        await this.auditLogService.logWithManagerStrict(tx, {
          actorUserId: actor.id, actorRole: actor.role, action: SM_CONTACT_REVEAL_ACTION, resourceType: 'user', resourceId: targetId,
          before: null, after: { targetRole: target, field: dto.field, reason: dto.reason, requestId: dto.requestId, hasValue: value !== null, revealedAt },
        });
        return { field: dto.field, value, revealedAt };
      });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) throw error;
      // The error itself is not logged: a driver error can carry the row.
      this.logger.warn('Contact reveal failed; nothing was returned');
      throw new ServiceUnavailableException('Chưa ghi được nhật ký nên chưa hiện liên hệ. Vui lòng thử lại.');
    }
  }
}
