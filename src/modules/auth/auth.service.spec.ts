// src/modules/auth/auth.service.spec.ts
import 'reflect-metadata';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { AuthService } from './auth.service';
import { User } from '../users/entities/user.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { Role, AccountStatus, OtpPurpose, OtpChannel, AuthProvider } from '../../shared/enums';

describe('AuthService', () => {
  let authService: AuthService;
  let userRepository: any;
  let refreshTokenRepository: any;
  let otpRepository: any;
  let otpAttemptUpdate: { affected: number; raw: Array<{ attempts: number }> };
  let jwtService: any;
  let configService: any;
  let mailService: any;
  let smsService: any;

  const mockUser: User = {
    id: 'user-uuid-1',
    email: 'customer@fixhome.vn',
    passwordHash: '',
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
  };

  beforeEach(async () => {
    mockUser.passwordHash = await bcrypt.hash('SecurePassword123!', 10);

    userRepository = {
      findOne: vi.fn(),
      create: vi.fn().mockImplementation((data) => ({ ...mockUser, ...data })),
      save: vi
        .fn()
        .mockImplementation((data) =>
          Promise.resolve({ ...mockUser, ...data }),
        ),
    };

    refreshTokenRepository = {
      findOne: vi.fn(),
      create: vi
        .fn()
        .mockImplementation((data) => ({ id: 'token-uuid', ...data })),
      save: vi
        .fn()
        .mockImplementation((data) =>
          Promise.resolve({ id: 'token-uuid', ...data }),
        ),
      update: vi.fn().mockResolvedValue({ affected: 1 }),
    };

    // Spending an OTP attempt is one conditional UPDATE ... RETURNING attempts.
    otpAttemptUpdate = { affected: 1, raw: [{ attempts: 1 }] };
    const otpUpdateChain: Record<string, unknown> = {};
    for (const step of ['update', 'set', 'where', 'returning']) otpUpdateChain[step] = vi.fn(() => otpUpdateChain);
    otpUpdateChain.execute = vi.fn(async () => otpAttemptUpdate);
    otpRepository = {
      createQueryBuilder: vi.fn(() => otpUpdateChain),
      findOne: vi.fn(),
      create: vi
        .fn()
        .mockImplementation((data) => ({ id: 'otp-uuid', ...data })),
      save: vi
        .fn()
        .mockImplementation((data) =>
          Promise.resolve({ id: 'otp-uuid', ...data }),
        ),
      update: vi.fn().mockResolvedValue({ affected: 1 }),
    };

    mailService = {
      sendRegisterOtp: vi.fn().mockResolvedValue(undefined),
      sendPasswordResetOtp: vi.fn().mockResolvedValue(undefined),
      sendVerifyEmailOtp: vi.fn().mockResolvedValue(undefined),
    };

    smsService = {
      sendOtp: vi.fn().mockResolvedValue(undefined),
      checkOtp: vi.fn().mockResolvedValue(true),
    };

    jwtService = {
      decode: vi
        .fn()
        .mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 604800 }),
      sign: vi.fn().mockReturnValue('mocked-jwt-token'),
      verify: vi
        .fn()
        .mockReturnValue({
          sub: mockUser.id,
          exp: Math.floor(Date.now() / 1000) + 604800,
        }),
    };

    configService = {
      get: vi.fn((key: string) => {
        if (key === 'JWT_ACCESS_SECRET') return 'test-access-secret';
        if (key === 'JWT_REFRESH_SECRET') return 'test-refresh-secret';
        if (key === 'JWT_ACCESS_EXPIRES_IN') return '15m';
        if (key === 'JWT_REFRESH_EXPIRES_IN') return '7d';
        return undefined;
      }),
    };

    configService.getOrThrow = configService.get;
    const manager = {
      getRepository: (entity: unknown) => {
        if (entity === User) return userRepository;
        if (entity === RefreshToken) return refreshTokenRepository;
        return otpRepository;
      },
    };
    userRepository.manager = {
      transaction: (fn: (m: typeof manager) => unknown) => fn(manager),
    };

    authService = new AuthService(
      userRepository,
      otpRepository,
      jwtService,
      configService,
      mailService,
      undefined,
      smsService,
    );
  });

  describe('register', () => {
    it('registers a new Customer successfully and triggers OTP email', async () => {
      userRepository.findOne.mockResolvedValue(null);
      otpRepository.findOne.mockResolvedValue(null);

      const result = await authService.register({
        email: 'customer@fixhome.vn',
        password: 'SecurePassword123!',
        fullName: 'Nguyen Van A',
        role: Role.CUSTOMER,
      });

      expect(result.email).toBe('customer@fixhome.vn');
      expect(result.expiresInMinutes).toBe(5);
      expect(result.message).toContain('thành công');
      expect(mailService.sendRegisterOtp).toHaveBeenCalledWith(
        'customer@fixhome.vn',
        expect.any(String),
        'Nguyen Van A',
      );
    });

    it('registers a new Technician successfully and creates technician profile', async () => {
      const result = await authService.register({
        email: 'tech@fixhome.vn',
        password: 'SecurePassword123!',
        fullName: 'Tran Van Tech',
        role: Role.TECHNICIAN,
      });

      expect(result).toHaveProperty('email', 'tech@fixhome.vn');
      expect(result).toHaveProperty('expiresInMinutes');
    });

    it('rejects registration with duplicate email when already active', async () => {
      userRepository.findOne.mockResolvedValueOnce({
        ...mockUser,
        status: AccountStatus.ACTIVE,
      });

      await expect(
        authService.register({
          email: 'customer@fixhome.vn',
          password: 'Password123!',
          fullName: 'Nguyen Van A',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('re-register while pending verification', () => {
    const pending = () => ({
      ...mockUser,
      status: AccountStatus.PENDING_VERIFICATION,
      isEmailVerified: false,
    });

    it('rejects a phone number owned by another account', async () => {
      userRepository.findOne
        .mockResolvedValueOnce(pending())
        .mockResolvedValueOnce({ id: 'someone-else' });
      await expect(
        authService.register({
          email: 'customer@fixhome.vn',
          password: 'Password123!',
          fullName: 'Nguyen Van A',
          phoneNumber: '0901234567',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('updates the role when the user re-registers with another role', async () => {
      const user = { ...pending(), role: Role.TECHNICIAN };
      otpRepository.delete = vi.fn();
      userRepository.findOne.mockResolvedValueOnce(user);
      await authService.register({
        email: 'customer@fixhome.vn',
        password: 'Password123!',
        fullName: 'Nguyen Van A',
        role: Role.CUSTOMER,
      });
      expect(user.role).toBe(Role.CUSTOMER);
    });
  });

  describe('checkAvailability', () => {
    it('flags verified email taken, pending email re-usable, other-owned phone taken', async () => {
      userRepository.findOne
        .mockResolvedValueOnce({ ...mockUser, status: AccountStatus.ACTIVE });
      expect(
        await authService.checkAvailability({ email: 'a@b.vn' }),
      ).toEqual({ emailTaken: true, emailPending: false, phoneTaken: false });

      userRepository.findOne
        .mockResolvedValueOnce({
          ...mockUser,
          status: AccountStatus.PENDING_VERIFICATION,
          isEmailVerified: false,
        })
        .mockResolvedValueOnce({ id: 'someone-else' });
      expect(
        await authService.checkAvailability({
          email: 'a@b.vn',
          phoneNumber: '0901234567',
        }),
      ).toEqual({ emailTaken: false, emailPending: true, phoneTaken: true });
    });
  });

  describe('verifyRegisterOtp', () => {
    it('activates account and returns JWT tokens on correct OTP', async () => {
      const pendingUser = {
        ...mockUser,
        status: AccountStatus.PENDING_VERIFICATION,
        isEmailVerified: false,
      };
      userRepository.findOne.mockResolvedValue(pendingUser);

      const otp = '123456';
      const codeHash = createHash('sha256').update(otp).digest('hex');
      otpRepository.findOne.mockResolvedValue({
        id: 'otp-uuid',
        email: mockUser.email,
        codeHash,
        purpose: OtpPurpose.REGISTER,
        expiresAt: new Date(Date.now() + 300000),
        attempts: 0,
        maxAttempts: 5,
        isUsed: false,
      });

      const result = await authService.verifyRegisterOtp({
        email: mockUser.email,
        otp,
      });

      expect(result.accessToken).toBe('mocked-jwt-token');
      expect(result.refreshToken).toBe('mocked-jwt-token');
      expect(result.user.status).toBe(AccountStatus.ACTIVE);
      expect(result.user.isEmailVerified).toBe(true);
    });

    it('throws BadRequestException on incorrect OTP', async () => {
      const pendingUser = {
        ...mockUser,
        status: AccountStatus.PENDING_VERIFICATION,
        isEmailVerified: false,
      };
      userRepository.findOne.mockResolvedValue(pendingUser);

      const codeHash = createHash('sha256').update('123456').digest('hex');
      otpRepository.findOne.mockResolvedValue({
        id: 'otp-uuid',
        email: mockUser.email,
        codeHash,
        purpose: OtpPurpose.REGISTER,
        expiresAt: new Date(Date.now() + 300000),
        attempts: 0,
        maxAttempts: 5,
        isUsed: false,
      });

      await expect(
        authService.verifyRegisterOtp({
          email: mockUser.email,
          otp: '999999',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('login', () => {
    it('logs in user successfully with correct credentials', async () => {
      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await authService.login({
        email: 'customer@fixhome.vn',
        password: 'SecurePassword123!',
      });

      expect(result.accessToken).toBe('mocked-jwt-token');
      expect(result.refreshToken).toBe('mocked-jwt-token');
      expect(result.user.email).toBe('customer@fixhome.vn');
    });

    it('throws ForbiddenException when account is PENDING_VERIFICATION', async () => {
      const pendingUser = {
        ...mockUser,
        status: AccountStatus.PENDING_VERIFICATION,
      };
      userRepository.findOne.mockResolvedValue(pendingUser);

      await expect(
        authService.login({
          email: 'customer@fixhome.vn',
          password: 'SecurePassword123!',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ForbiddenException when account is LOCKED', async () => {
      const lockedUser = { ...mockUser, status: AccountStatus.LOCKED };
      userRepository.findOne.mockResolvedValue(lockedUser);

      await expect(
        authService.login({
          email: 'customer@fixhome.vn',
          password: 'SecurePassword123!',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('forgotPassword & resetPassword', () => {
    it('sends password reset OTP when email exists and is active', async () => {
      userRepository.findOne.mockResolvedValue(mockUser);
      otpRepository.findOne.mockResolvedValue(null);

      const result = await authService.forgotPassword({
        email: mockUser.email,
      });

      expect(result.message).toContain('Nếu email tồn tại');
      expect(mailService.sendPasswordResetOtp).toHaveBeenCalledWith(
        mockUser.email,
        expect.any(String),
        mockUser.fullName,
      );
    });

    it('resets password successfully when OTP is valid', async () => {
      userRepository.findOne.mockResolvedValue({ ...mockUser });

      const otp = '654321';
      const codeHash = createHash('sha256').update(otp).digest('hex');
      otpRepository.findOne.mockResolvedValue({
        id: 'otp-uuid-reset',
        email: mockUser.email,
        codeHash,
        purpose: OtpPurpose.RESET_PASSWORD,
        expiresAt: new Date(Date.now() + 300000),
        attempts: 0,
        maxAttempts: 5,
        isUsed: false,
      });

      const result = await authService.resetPassword({
        email: mockUser.email,
        otp,
        newPassword: 'NewSecurePassword456!',
      });

      expect(result.message).toContain('thành công');
      expect(refreshTokenRepository.update).toHaveBeenCalledWith(
        { userId: mockUser.id, isRevoked: false },
        { isRevoked: true },
      );
    });

    it('SEC-01: an email OTP reset proves the email, so it becomes verified and old sessions end', async () => {
      const user = { ...mockUser, isEmailVerified: false, isPhoneVerified: true };
      userRepository.findOne.mockResolvedValue(user);
      const otp = '112233';
      otpRepository.findOne.mockResolvedValue({
        id: 'otp-uuid-reset-2', email: mockUser.email,
        codeHash: createHash('sha256').update(otp).digest('hex'),
        purpose: OtpPurpose.RESET_PASSWORD, expiresAt: new Date(Date.now() + 300000),
        attempts: 0, maxAttempts: 5, isUsed: false,
      });

      await authService.resetPassword({ email: mockUser.email, otp, newPassword: 'NewSecurePassword456!' });

      expect(user.isEmailVerified).toBe(true);
      expect(user.passwordHash).not.toBe(mockUser.passwordHash);
      expect(refreshTokenRepository.update).toHaveBeenCalledWith(
        { userId: mockUser.id, isRevoked: false },
        { isRevoked: true },
      );
    });
  });

  describe('refresh token rotation', () => {
    it('rotates refresh token and returns new tokens', async () => {
      const tokenRecord: RefreshToken = {
        id: 'token-uuid',
        userId: mockUser.id,
        user: mockUser,
        tokenHash: 'hashed_token',
        expiresAt: new Date(Date.now() + 1000000),
        isRevoked: false,
        deviceInfo: 'test',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      refreshTokenRepository.findOne.mockResolvedValue(tokenRecord);
      userRepository.findOne.mockResolvedValue(mockUser);

      const result = await authService.refresh({
        refreshToken: 'valid-refresh-token',
      });

      expect(result.accessToken).toBe('mocked-jwt-token');
      expect(result.refreshToken).toBe('mocked-jwt-token');
      expect(refreshTokenRepository.update).toHaveBeenCalledWith(
        { id: 'token-uuid', isRevoked: false },
        { isRevoked: true },
      );
    });
  });

  describe('logout', () => {
    it('invalidates refresh tokens on logout', async () => {
      const result = await authService.logout(mockUser.id);
      expect(result.loggedOut).toBe(true);
      expect(refreshTokenRepository.update).toHaveBeenCalledWith(
        { userId: mockUser.id, isRevoked: false },
        { isRevoked: true },
      );
    });
  });

  describe('getMe', () => {
    it('returns current user profile', async () => {
      userRepository.findOne.mockResolvedValue(mockUser);

      const profile = await authService.getMe(mockUser.id);
      expect(profile.id).toBe(mockUser.id);
      expect(profile.email).toBe(mockUser.email);
    });
  });

  describe('account and OTP safety', () => {
    it('refuses to re-register a suspended or locked account and never touches its password', async () => {
      for (const status of [AccountStatus.SUSPENDED, AccountStatus.LOCKED, AccountStatus.ACTIVE]) {
        userRepository.findOne.mockResolvedValueOnce({ ...mockUser, status, isEmailVerified: true });
        userRepository.save.mockClear();
        await expect(authService.register({ email: mockUser.email, password: 'NewPass123!', fullName: 'Kẻ Lạ', role: 'customer' } as never)).rejects.toThrow('Email is already registered');
        expect(userRepository.save).not.toHaveBeenCalled();
      }
    });

    it('does not let the register OTP reactivate a suspended account', async () => {
      userRepository.findOne.mockResolvedValue({ ...mockUser, status: AccountStatus.SUSPENDED, isEmailVerified: true });
      await expect(authService.verifyRegisterOtp({ email: mockUser.email, otp: '123456' } as never)).rejects.toThrow('tạm khoá');
    });

    it('locks the OTP when no attempt is left, even if the guess is right', async () => {
      userRepository.findOne.mockResolvedValue({ ...mockUser, status: AccountStatus.PENDING_VERIFICATION, isEmailVerified: false });
      const codeHash = createHash('sha256').update('123456').digest('hex');
      otpRepository.findOne.mockResolvedValue({ id: 'otp-uuid', email: mockUser.email, codeHash, purpose: OtpPurpose.REGISTER, expiresAt: new Date(Date.now() + 300000), attempts: 4, maxAttempts: 5, isUsed: false });
      otpAttemptUpdate = { affected: 0, raw: [] };
      await expect(authService.verifyRegisterOtp({ email: mockUser.email, otp: '123456' } as never)).rejects.toThrow('khóa');
    });
  });

  describe('SMS OTP', () => {
    const pendingUser = () => ({
      ...mockUser,
      status: AccountStatus.PENDING_VERIFICATION,
      isEmailVerified: false,
    });

    it('registers with the SMS channel: texts the phone, sends no email', async () => {
      userRepository.findOne.mockResolvedValue(null);

      const result = await authService.register({
        email: 'sms@fixhome.vn',
        password: 'SecurePassword123!',
        fullName: 'Nguyen Van A',
        phoneNumber: '0394060729',
        verifyChannel: OtpChannel.SMS,
      } as never);

      expect(result.channel).toBe(OtpChannel.SMS);
      expect(smsService.sendOtp).toHaveBeenCalledWith('0394060729');
      expect(mailService.sendRegisterOtp).not.toHaveBeenCalled();
    });

    it('refuses the SMS channel without a phone number', async () => {
      userRepository.findOne.mockResolvedValue(null);
      await expect(
        authService.register({
          email: 'sms@fixhome.vn',
          password: 'SecurePassword123!',
          fullName: 'Nguyen Van A',
          verifyChannel: OtpChannel.SMS,
        } as never),
      ).rejects.toThrow(BadRequestException);
      expect(smsService.sendOtp).not.toHaveBeenCalled();
    });

    it('activates the account on a correct SMS code and marks only the phone verified', async () => {
      userRepository.findOne.mockResolvedValue(pendingUser());

      const result = await authService.verifyRegisterOtp({
        email: mockUser.email,
        otp: '123456',
        channel: OtpChannel.SMS,
      });

      expect(smsService.checkOtp).toHaveBeenCalledWith('0912345678', '123456');
      expect(result.user.status).toBe(AccountStatus.ACTIVE);
      expect(result.user.isPhoneVerified).toBe(true);
      expect(result.user.isEmailVerified).toBe(false);
    });

    it('rejects a wrong SMS code and leaves the account pending', async () => {
      userRepository.findOne.mockResolvedValue(pendingUser());
      smsService.checkOtp.mockResolvedValue(false);

      await expect(
        authService.verifyRegisterOtp({
          email: mockUser.email,
          otp: '000000',
          channel: OtpChannel.SMS,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(userRepository.save).not.toHaveBeenCalled();
    });

    /** One stored account; the conditional UPDATE matches it on id and normalised phone, as PostgreSQL does. */
    function storedAccount(phoneNumber: string) {
      const row = { ...mockUser, phoneNumber, isPhoneVerified: false };
      userRepository.findOne.mockImplementation(async () => ({ ...row }));
      userRepository.update = vi.fn(async (_id: string, set: object) => { Object.assign(row, set); return { affected: 1 }; });
      userRepository.createQueryBuilder = vi.fn(() => {
        let set = {};
        let match: { userId?: string; phone?: string } = {};
        const chain = {
          update: () => chain,
          set: (value: object) => { set = value; return chain; },
          where: (_sql: string, params: typeof match) => { match = params; return chain; },
          execute: async () => {
            const hit = match.userId === row.id && match.phone === row.phoneNumber.replace(/^\+84/, '0');
            if (hit) Object.assign(row, set);
            return { affected: hit ? 1 : 0 };
          },
        };
        return chain;
      });
      return row;
    }

    it('verifies the phone from the profile, also when it is stored with +84', async () => {
      for (const phone of ['0912345678', '+84912345678']) {
        const row = storedAccount(phone);
        const result = await authService.confirmPhoneVerification(mockUser.id, { otp: '123456' });
        expect(result.isPhoneVerified).toBe(true);
        expect(row.isPhoneVerified).toBe(true);
      }
    });

    it('a code for the old number never verifies the number the customer changed to meanwhile (B-NEW-01)', async () => {
      const row = storedAccount('0912345678');
      smsService.checkOtp.mockImplementationOnce(async () => {
        Object.assign(row, { phoneNumber: '0987654321', isPhoneVerified: false });
        return true;
      });

      const refused = await authService.confirmPhoneVerification(mockUser.id, { otp: '123456' }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ConflictException);
      expect(String((refused as Error).message)).not.toContain('123456');
      expect(row).toMatchObject({ phoneNumber: '0987654321', isPhoneVerified: false });

      // The new number is verified by its own code.
      await expect(authService.confirmPhoneVerification(mockUser.id, { otp: '654321' })).resolves.toMatchObject({ isPhoneVerified: true });
      expect(smsService.checkOtp).toHaveBeenLastCalledWith('0987654321', '654321');
      expect(row.isPhoneVerified).toBe(true);
    });

    it('a wrong, expired or used code verifies nothing', async () => {
      const row = storedAccount('0912345678');
      smsService.checkOtp.mockResolvedValue(false);
      await expect(authService.confirmPhoneVerification(mockUser.id, { otp: '000000' })).rejects.toThrow(BadRequestException);
      expect(row.isPhoneVerified).toBe(false);
    });

    it('verifies the email from the profile with its own OTP purpose', async () => {
      userRepository.findOne.mockResolvedValue({ ...mockUser, isEmailVerified: false });
      userRepository.update = vi.fn().mockResolvedValue({ affected: 1 });
      const codeHash = createHash('sha256').update('123456').digest('hex');
      otpRepository.findOne.mockResolvedValue({
        id: 'otp-uuid',
        email: mockUser.email,
        codeHash,
        purpose: OtpPurpose.VERIFY_EMAIL,
        expiresAt: new Date(Date.now() + 300000),
        attempts: 0,
        maxAttempts: 5,
        isUsed: false,
      });

      const result = await authService.confirmEmailVerification(mockUser.id, { otp: '123456' });

      expect(otpRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ purpose: OtpPurpose.VERIFY_EMAIL }) }),
      );
      expect(result.isEmailVerified).toBe(true);
      expect(userRepository.update).toHaveBeenCalledWith(mockUser.id, { isEmailVerified: true });
    });

    it('refuses to verify an already verified phone', async () => {
      userRepository.findOne.mockResolvedValue({ ...mockUser, isPhoneVerified: true });
      await expect(authService.sendPhoneVerification(mockUser.id)).rejects.toThrow('đã được xác thực');
    });
  });
});
