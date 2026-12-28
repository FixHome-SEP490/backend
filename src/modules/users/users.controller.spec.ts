import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { UsersController } from './users.controller';
import { Role, AccountStatus } from '../../shared/enums';

const user = {
  id: 'u-1', email: 'nguyenvana@example.com', fullName: 'Nguyễn Văn A', phoneNumber: '0912345678',
  role: Role.CUSTOMER, status: AccountStatus.ACTIVE, isActive: true, createdAt: new Date(0), updatedAt: new Date(0),
};

const make = () => {
  const usersService = {
    findUsers: vi.fn().mockResolvedValue({ data: [user], meta: { page: 1, limit: 10, total: 1, totalPages: 1 } }),
    getUserById: vi.fn().mockResolvedValue(user),
  };
  return { controller: new UsersController(usersService as any), usersService };
};

describe('UsersController GET /users and /users/:id (D4 B1)', () => {
  it('masks phone and email for a service manager and searches by name only', async () => {
    const { controller, usersService } = make();
    const list = await controller.findUsers({ page: 1, limit: 10, search: 'Nguyen' } as any, Role.SERVICE_MANAGER);
    expect(usersService.findUsers).toHaveBeenCalledWith(expect.anything(), { contactSearch: false });
    expect(list.data[0].phoneNumber).toBe('091••••678');
    expect(list.data[0].email).toBe('n***@example.com');
    expect(JSON.stringify(list)).not.toContain('0912345678');
    expect(JSON.stringify(list)).not.toContain('nguyenvana@');

    const one = await controller.getUserById('u-1', Role.SERVICE_MANAGER);
    expect(one.phoneNumber).toBe('091••••678');
    expect(one.email).toBe('n***@example.com');
    expect(one.fullName).toBe('Nguyễn Văn A');
  });

  it('keeps full contact details and contact search for an admin', async () => {
    const { controller, usersService } = make();
    const list = await controller.findUsers({ page: 1, limit: 10 } as any, Role.ADMIN);
    expect(usersService.findUsers).toHaveBeenCalledWith(expect.anything(), { contactSearch: true });
    expect(list.data[0].phoneNumber).toBe('0912345678');
    expect(list.data[0].email).toBe('nguyenvana@example.com');
    const one = await controller.getUserById('u-1', Role.ADMIN);
    expect(one.phoneNumber).toBe('0912345678');
  });
});
