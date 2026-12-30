// src/modules/users/users.service.spec.ts
import 'reflect-metadata';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateUserStatusDto } from './dto';
import { UsersService } from './users.service';
import { User } from './entities/user.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { Role, AccountStatus, AuthProvider } from '../../shared/enums';

describe('UsersService', () => {
  let usersService: UsersService;
  let userRepository: any;
  let refreshTokenRepository: any;
  let customerVerificationRepository: any;

  const createMockUser = (): User => ({
    id: 'user-123',
    email: 'user@fixhome.vn',
    passwordHash: 'hash',
    authProvider: AuthProvider.LOCAL,
    fullName: 'Nguyen Van A',
    phoneNumber: '0912345678',
    role: Role.CUSTOMER,
    status: AccountStatus.ACTIVE,
    isActive: true,
    isEmailVerified: true,
    isPhoneVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    refreshTokens: [],
    reputationPoints: 100,
    reputationPeriodStart: new Date('2026-01-01T00:00:00Z'),
  });

  beforeEach(() => {
    userRepository = {
      findOne: vi.fn(),
      save: vi.fn().mockImplementation((u) => Promise.resolve({ ...u })),
      update: vi.fn().mockImplementation((_id, changes) => {
        userRepository.findOne.mockResolvedValue({
          ...createMockUser(),
          ...changes,
        });
        return Promise.resolve({ affected: 1 });
      }),
      createQueryBuilder: vi.fn().mockReturnValue({
        andWhere: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        take: vi.fn().mockReturnThis(),
        getManyAndCount: vi.fn().mockResolvedValue([[createMockUser()], 1]),
      }),
    };

    refreshTokenRepository = {
      update: vi.fn().mockResolvedValue({ affected: 1 }),
    };

    const manager = {
      getRepository: (entity: unknown) =>
        entity === RefreshToken ? refreshTokenRepository : userRepository,
    };
    userRepository.manager = {
      transaction: (fn: (m: typeof manager) => unknown) => fn(manager),
    };
    const auditLogService = {
      log: vi.fn().mockResolvedValue(undefined),
      logWithManager: vi.fn().mockResolvedValue(undefined),
    };
    customerVerificationRepository = { exists: vi.fn().mockResolvedValue(false) };
    usersService = new UsersService(userRepository, auditLogService as any, customerVerificationRepository);
  });

  describe('getProfile', () => {
    it('returns user profile when found', async () => {
      userRepository.findOne.mockResolvedValue(createMockUser());

      const user = await usersService.getProfile('user-123');
      expect(user.id).toBe('user-123');
      expect(user.email).toBe('user@fixhome.vn');
    });

    it('throws NotFoundException when user not found', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(usersService.getProfile('user-unknown')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('updateProfile', () => {
    it('updates fullName and phoneNumber successfully', async () => {
      userRepository.findOne
        .mockResolvedValueOnce(createMockUser()) // getProfile
        .mockResolvedValueOnce(null); // phone uniqueness check

      const updated = await usersService.updateProfile('user-123', {
        fullName: 'Nguyen Van Updated',
        phoneNumber: '0987654321',
      });

      expect(updated.fullName).toBe('Nguyen Van Updated');
      expect(updated.phoneNumber).toBe('0987654321');
    });

    it('lets a customer change their own verified phone, which then waits for a new OTP (P1-C2 is the intended rule)', async () => {
      userRepository.findOne
        .mockResolvedValueOnce({ ...createMockUser(), isPhoneVerified: true })
        .mockResolvedValueOnce(null);

      const updated = await usersService.updateProfile('user-123', { phoneNumber: '+84987654321' });

      expect(userRepository.update).toHaveBeenCalledWith('user-123', expect.objectContaining({ phoneNumber: '0987654321', isPhoneVerified: false }));
      expect(updated).toMatchObject({ phoneNumber: '0987654321', isPhoneVerified: false });
    });

    it('throws ConflictException when phoneNumber is used by another user', async () => {
      userRepository.findOne
        .mockResolvedValueOnce(createMockUser()) // getProfile
        .mockResolvedValueOnce({ id: 'user-other', phoneNumber: '0987654321' }); // phone conflict

      await expect(
        usersService.updateProfile('user-123', {
          phoneNumber: '0987654321',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('refuses a new name once the customer identity is verified (PO 14/10/2026)', async () => {
      userRepository.findOne.mockResolvedValueOnce(createMockUser());
      customerVerificationRepository.exists.mockResolvedValueOnce(true);
      await expect(
        usersService.updateProfile('user-123', { fullName: 'Ten Khac Hoan Toan' }),
      ).rejects.toThrow('không thể thay đổi');
      expect(customerVerificationRepository.exists).toHaveBeenCalledWith({
        where: { customerId: 'user-123', status: 'verified' },
      });
      expect(userRepository.update).not.toHaveBeenCalled();
    });

    it('lets a verified customer send the same name again, or change the avatar', async () => {
      userRepository.findOne.mockResolvedValueOnce(createMockUser());
      customerVerificationRepository.exists.mockResolvedValue(true);
      const updated = await usersService.updateProfile('user-123', {
        fullName: '  Nguyen Van A ',
        avatarUrl: 'https://cdn.example.test/a.jpg',
      });
      expect(updated.fullName).toBe('Nguyen Van A');
      expect(customerVerificationRepository.exists).not.toHaveBeenCalled();
    });

    it('lets a customer change the name while the identity is not verified yet', async () => {
      userRepository.findOne.mockResolvedValueOnce(createMockUser());
      customerVerificationRepository.exists.mockResolvedValueOnce(false);
      const updated = await usersService.updateProfile('user-123', { fullName: 'Nguyen Van Moi' });
      expect(updated.fullName).toBe('Nguyen Van Moi');
    });

    it('does not apply the customer lock to other roles', async () => {
      userRepository.findOne.mockResolvedValueOnce({ ...createMockUser(), role: Role.TECHNICIAN });
      await usersService.updateProfile('user-123', { fullName: 'Tho Moi' });
      expect(customerVerificationRepository.exists).not.toHaveBeenCalled();
    });
  });

  describe('findUsers', () => {
    it('queries users with pagination and filters', async () => {
      const result = await usersService.findUsers({
        page: 1,
        limit: 10,
        role: Role.CUSTOMER,
        status: AccountStatus.ACTIVE,
        search: 'Nguyen',
        skip: 0,
      });

      expect(result.data).toHaveLength(1);
      expect(result.meta.total).toBe(1);
      expect(result.meta.page).toBe(1);
    });

    it('D4 B1: without contact search (a service manager) matches the name only, never phone or email', async () => {
      const qb = userRepository.createQueryBuilder();
      qb.andWhere.mockClear();
      await usersService.findUsers({ page: 1, limit: 10, search: '0912345', skip: 0 } as any, { contactSearch: false });
      const sql = qb.andWhere.mock.calls.map((call: unknown[]) => String(call[0])).join(' ');
      expect(sql).toContain('user.fullName');
      expect(sql).not.toContain('user.phoneNumber');
      expect(sql).not.toContain('user.email');

      qb.andWhere.mockClear();
      await usersService.findUsers({ page: 1, limit: 10, search: '0912345', skip: 0 } as any);
      const adminSql = qb.andWhere.mock.calls.map((call: unknown[]) => String(call[0])).join(' ');
      expect(adminSql).toContain('user.phoneNumber');
      expect(adminSql).toContain('user.email');
    });
  });

  describe('updateUserStatus', () => {
    it('locks user and revokes all active refresh tokens', async () => {
      userRepository.findOne.mockResolvedValue(createMockUser());

      const updated = await usersService.updateUserStatus('user-123', {
        status: AccountStatus.LOCKED,
      });

      expect(updated.status).toBe(AccountStatus.LOCKED);
      expect(updated.isActive).toBe(false);
      expect(refreshTokenRepository.update).toHaveBeenCalledWith(
        { userId: 'user-123', isRevoked: false },
        { isRevoked: true },
      );
    });

    it('activates user without revoking tokens', async () => {
      const lockedUser = { ...createMockUser(), status: AccountStatus.LOCKED };
      userRepository.findOne.mockResolvedValue(lockedUser);

      const updated = await usersService.updateUserStatus('user-123', {
        status: AccountStatus.ACTIVE,
      });

      expect(updated.status).toBe(AccountStatus.ACTIVE);
      expect(updated.isActive).toBe(true);
      expect(refreshTokenRepository.update).not.toHaveBeenCalled();
    });

    it('does not let an admin lock their own account', async () => {
      userRepository.findOne.mockResolvedValue({ ...createMockUser(), id: 'admin-1', role: Role.ADMIN });

      await expect(
        usersService.updateUserStatus('admin-1', { status: AccountStatus.LOCKED }, { id: 'admin-1', role: Role.ADMIN }),
      ).rejects.toThrow(BadRequestException);
      expect(userRepository.save).not.toHaveBeenCalled();
    });

    const adminCount = (count: number) => {
      const getCount = vi.fn().mockResolvedValue(count);
      userRepository.createQueryBuilder.mockReturnValue({
        where: vi.fn().mockReturnThis(),
        andWhere: vi.fn().mockReturnThis(),
        getCount,
      });
      return getCount;
    };

    it('does not lock the last active admin', async () => {
      userRepository.findOne.mockResolvedValue({ ...createMockUser(), id: 'admin-2', role: Role.ADMIN });
      adminCount(0);

      await expect(
        usersService.updateUserStatus('admin-2', { status: AccountStatus.SUSPENDED }, { id: 'admin-1', role: Role.ADMIN }),
      ).rejects.toThrow(BadRequestException);
      expect(userRepository.save).not.toHaveBeenCalled();
    });

    it('locks another admin while one stays active', async () => {
      userRepository.findOne.mockResolvedValue({ ...createMockUser(), id: 'admin-2', role: Role.ADMIN });
      adminCount(1);

      const updated = await usersService.updateUserStatus('admin-2', { status: AccountStatus.LOCKED }, { id: 'admin-1', role: Role.ADMIN });
      expect(updated.status).toBe(AccountStatus.LOCKED);
    });
  });

  describe('UpdateUserStatusDto', () => {
    const check = (status: string) =>
      validate(plainToInstance(UpdateUserStatusDto, { status })).then((errors) => errors.length);

    it.each([AccountStatus.ACTIVE, AccountStatus.LOCKED, AccountStatus.SUSPENDED])('accepts %s', async (status) => {
      expect(await check(status)).toBe(0);
    });

    it('rejects pending_verification, which only registration reaches', async () => {
      expect(await check(AccountStatus.PENDING_VERIFICATION)).toBe(1);
    });
  });
});
