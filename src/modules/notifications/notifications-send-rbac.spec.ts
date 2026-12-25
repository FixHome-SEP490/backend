import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { Role } from '../../shared/enums';
import { NotificationsController } from './notifications.controller';
import { CreateNotificationDto } from './dto/create-notification.dto';

describe('Sending an ad-hoc notification', () => {
  it('is for staff only, never a technician or customer', () => {
    const roles: Role[] = Reflect.getMetadata(
      ROLES_KEY,
      NotificationsController.prototype.sendNotification,
    );
    expect([...roles].sort()).toEqual([Role.ADMIN, Role.SERVICE_MANAGER].sort());
  });

  const base = {
    userId: '11111111-1111-4111-8111-111111111111',
    title: 'Lịch hẹn thay đổi',
    message: 'Kỹ thuật viên sẽ đến lúc 9 giờ.',
  };
  const errorsOf = (body: object) =>
    validate(plainToInstance(CreateNotificationDto, { ...base, ...body })).then((errors) =>
      errors.map((e) => e.property),
    );

  it('accepts an ordinary notification', async () => {
    expect(await errorsOf({})).toEqual([]);
  });

  it('bounds the title, message and type', async () => {
    expect(await errorsOf({ title: 'a'.repeat(201) })).toEqual(['title']);
    expect(await errorsOf({ message: 'a'.repeat(2001) })).toEqual(['message']);
    expect(await errorsOf({ type: 'a'.repeat(51) })).toEqual(['type']);
  });

  it('ADM-03: only ADMIN_MESSAGE, never a system type', async () => {
    expect(await errorsOf({ type: 'ADMIN_MESSAGE' })).toEqual([]);
    expect(await errorsOf({ type: 'PAYMENT_RECEIVED' })).toEqual(['type']);
    expect(await errorsOf({ type: 'INFO' })).toEqual(['type']);
  });

  it('ADM-03: stores ADMIN_MESSAGE without a reference and audits the sender', async () => {
    const created: any[] = [];
    const audits: any[] = [];
    const controller = new NotificationsController(
      { createNotification: async (input: any) => { created.push(input); return { id: 'notif-1', ...input }; } } as any,
      { log: async (entry: any) => { audits.push(entry); } } as any,
    );
    await controller.sendNotification(
      { ...base, type: 'ADMIN_MESSAGE', referenceId: 'x', referenceType: 'SERVICE_ORDER' } as any,
      { id: 'admin-1', role: Role.ADMIN } as any,
    );
    expect(created).toEqual([{ ...base, type: 'ADMIN_MESSAGE' }]);
    expect(audits).toEqual([expect.objectContaining({ actorUserId: 'admin-1', actorRole: Role.ADMIN,
      action: 'NOTIFICATION_SENT', resourceId: 'notif-1', after: { userId: base.userId, title: base.title } })]);
  });
});
