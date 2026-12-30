// src/modules/auth/auth.service.ts
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { createHash, randomInt, randomUUID } from 'crypto';
import { User } from '../users/entities/user.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { OtpVerification } from './entities/otp-verification.entity';
import {
  Role,
  AccountStatus,
  OtpPurpose,
  OtpChannel,
  AuthProvider,
} from '../../shared/enums';
import type { GoogleProfile } from './google-identity.service';

/**
 * Mã bàn giao của luồng Google dùng chung khoá ký với access token, nên nó
 * phải tự khai mục đích để không bị nhầm lẫn với một access token thường.
 */
const GOOGLE_HANDOFF_PURPOSE = 'google_handoff';
import { normalizePhone } from '../../shared/validation/input.transforms';
import { RbacService } from '../rbac/rbac.service';
import { MailService } from '../mail/mail.service';
import { SmsService } from '../sms/sms.service';
import {
  RegisterDto,
  LoginDto,
  RefreshTokenDto,
  AuthResponseDto,
  TokenRefreshResponseDto,
  UserProfileDto,
  RegisterResponseDto,
  VerifyOtpDto,
  ResendOtpDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  ConfirmOtpDto,
} from './dto';


/** Roles a stranger can create by self-registration (SEC-01). Staff accounts are made by an admin. */
const SELF_REGISTERED_ROLES: string[] = [Role.CUSTOMER, Role.TECHNICIAN];
@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private readonly userRepository: Repository<User>,
    @InjectRepository(OtpVerification)
    private readonly otpRepository: Repository<OtpVerification>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    @Optional() private readonly rbacService?: RbacService,
    @Optional() private readonly smsService?: SmsService,
  ) {}

  private async getPermissions(role: string, userId?: string): Promise<string[]> {
    if (!this.rbacService) return [];
    return this.rbacService.getPermissionsForUser(role, userId);
  }

  private async generateAndSendOtp(
    email: string,
    purpose: OtpPurpose,
    fullName?: string,
    manager?: EntityManager,
  ): Promise<{ resendAvailableAt: Date }> {
    const otpRepo = manager
      ? manager.getRepository(OtpVerification)
      : this.otpRepository;

    const latestOtp = await otpRepo.findOne({
      where: { email, purpose, isUsed: false },
      order: { createdAt: 'DESC' },
    });

    const now = new Date();
    if (
      latestOtp &&
      latestOtp.resendAvailableAt > now &&
      latestOtp.expiresAt > now
    ) {
      const waitSeconds = Math.ceil(
        (latestOtp.resendAvailableAt.getTime() - now.getTime()) / 1000,
      );
      throw new BadRequestException(
        `Vui lòng đợi ${waitSeconds} giây trước khi yêu cầu mã OTP mới`,
      );
    }

    // Invalidate previous active OTPs for this email and purpose
    await otpRepo.update({ email, purpose, isUsed: false }, { isUsed: true });

    // Generate 6-digit OTP code
    const rawOtp = randomInt(100000, 1000000).toString();
    const codeHash = createHash('sha256').update(rawOtp).digest('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes
    const resendAvailableAt = new Date(Date.now() + 60 * 1000); // 60s cooldown

    await otpRepo.save(
      otpRepo.create({
        email,
        codeHash,
        purpose,
        expiresAt,
        resendAvailableAt,
        attempts: 0,
        maxAttempts: 5,
        isUsed: false,
      }),
    );

    // Send email asynchronously
    if (purpose === OtpPurpose.REGISTER) {
      await this.mailService.sendRegisterOtp(email, rawOtp, fullName);
    } else if (purpose === OtpPurpose.RESET_PASSWORD) {
      await this.mailService.sendPasswordResetOtp(email, rawOtp, fullName);
    } else if (purpose === OtpPurpose.VERIFY_EMAIL) {
      await this.mailService.sendVerifyEmailOtp(email, rawOtp, fullName);
    }

    return { resendAvailableAt };
  }

  private get sms(): SmsService {
    if (!this.smsService)
      throw new ServiceUnavailableException('SMS chưa được cấu hình');
    return this.smsService;
  }

  /** The registration OTP goes to the chosen channel; SMS codes live at Twilio. */
  private async sendRegisterOtp(
    user: { email: string; fullName: string; phoneNumber?: string | null },
    channel: OtpChannel,
    manager?: EntityManager,
  ): Promise<void> {
    if (channel === OtpChannel.SMS) {
      if (!user.phoneNumber)
        throw new BadRequestException('Cần số điện thoại để nhận OTP qua SMS');
      await this.sms.sendOtp(user.phoneNumber);
      return;
    }
    await this.generateAndSendOtp(
      user.email,
      OtpPurpose.REGISTER,
      user.fullName,
      manager,
    );
  }

  /** Mirrors the conflict rules of {@link register}, without writing anything. */
  async checkAvailability(q: {
    email?: string;
    phoneNumber?: string;
  }): Promise<{
    emailTaken: boolean;
    emailPending: boolean;
    phoneTaken: boolean;
  }> {
    const email = q.email?.toLowerCase().trim();
    const phone = q.phoneNumber ? normalizePhone(q.phoneNumber) : null;
    const byEmail = email
      ? await this.userRepository.findOne({ where: { email } })
      : null;
    const byPhone = phone
      ? await this.userRepository.findOne({ where: { phoneNumber: phone } })
      : null;
    // A pending, unverified account may be registered again.
    const emailPending =
      !!byEmail &&
      byEmail.status === AccountStatus.PENDING_VERIFICATION &&
      !byEmail.isEmailVerified &&
      !byEmail.isPhoneVerified;
    return {
      emailTaken: !!byEmail && !emailPending,
      emailPending,
      phoneTaken: !!byPhone && byPhone.id !== byEmail?.id,
    };
  }

  async register(dto: RegisterDto): Promise<RegisterResponseDto> {
    const role = dto.role ?? Role.CUSTOMER;
    if (role !== Role.CUSTOMER && role !== Role.TECHNICIAN)
      throw new BadRequestException(
        'Only Customer and Technician accounts can self-register.',
      );
    const email = dto.email.toLowerCase().trim();
    const phoneNumber = dto.phoneNumber
      ? normalizePhone(dto.phoneNumber)
      : null;
    const channel = dto.verifyChannel ?? OtpChannel.EMAIL;
    if (channel === OtpChannel.SMS && !phoneNumber)
      throw new BadRequestException('Cần số điện thoại để nhận OTP qua SMS');
    const message =
      channel === OtpChannel.SMS
        ? 'Đăng ký tài khoản thành công. Vui lòng kiểm tra tin nhắn SMS để lấy mã OTP xác thực.'
        : 'Đăng ký tài khoản thành công. Vui lòng kiểm tra email để lấy mã OTP xác thực.';

    const existingUser = await this.userRepository.findOne({ where: { email } });
    if (existingUser) {
      // Only an account still waiting for its email OTP may be registered
      // again. A suspended or locked account is taken: re-registering it used
      // to overwrite the password before any OTP and then reactivate it, which
      // let a banned user unban themselves and a stranger take the account.
      if (
        existingUser.status !== AccountStatus.PENDING_VERIFICATION ||
        existingUser.isEmailVerified ||
        existingUser.isPhoneVerified
      ) {
        throw new ConflictException('Email is already registered');
      }
      // Still pending verification: update info and resend OTP
      if (phoneNumber) {
        const phoneOwner = await this.userRepository.findOne({
          where: { phoneNumber },
        });
        if (phoneOwner && phoneOwner.id !== existingUser.id)
          throw new ConflictException('Phone number is already registered');
      }
      const passwordHash = await bcrypt.hash(dto.password, 12);
      existingUser.fullName = dto.fullName.trim();
      existingUser.phoneNumber = phoneNumber ?? existingUser.phoneNumber;
      existingUser.passwordHash = passwordHash;
      const roleChanged = existingUser.role !== role;
      existingUser.role = role;
      await this.userRepository.manager.transaction(async (manager) => {
        await manager.getRepository(User).save(existingUser);
        if (!roleChanged) return;
        // Keep the technician profile in step with the (re-chosen) role.
        const { TechnicianProfile } = await import(
          '../technicians/entities/technician-profile.entity'
        );
        const profiles = manager.getRepository(TechnicianProfile);
        if (role === Role.TECHNICIAN) {
          if (!(await profiles.findOne({ where: { userId: existingUser.id } })))
            await profiles.save(
              profiles.create({ userId: existingUser.id, isAvailable: false }),
            );
        } else {
          await profiles.delete({ userId: existingUser.id });
        }
      });
      await this.sendRegisterOtp(existingUser, channel);
      return { message, email, expiresInMinutes: 5, channel };
    }

    if (
      phoneNumber &&
      (await this.userRepository.findOne({ where: { phoneNumber } }))
    )
      throw new ConflictException('Phone number is already registered');

    const passwordHash = await bcrypt.hash(dto.password, 12);
    await this.userRepository.manager.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const user = await users.save(
        users.create({
          email,
          phoneNumber,
          passwordHash,
          fullName: dto.fullName.trim(),
          role,
          status: AccountStatus.PENDING_VERIFICATION,
          isActive: true,
          isEmailVerified: false,
          isPhoneVerified: false,
        }),
      );

      // Auto-create TechnicianProfile for TECHNICIAN registrations
      if (role === Role.TECHNICIAN) {
        const { TechnicianProfile } = await import(
          '../technicians/entities/technician-profile.entity'
        );
        const profileRepo = manager.getRepository(TechnicianProfile);
        await profileRepo.save(
          profileRepo.create({
            userId: user.id,
            isAvailable: false, // not available until onboarding completes
          }),
        );
      }

      await this.sendRegisterOtp(user, channel, manager);
    });

    return { message, email, expiresInMinutes: 5, channel };
  }

  /**
   * Take one attempt from an OTP if any are left, in a single conditional
   * UPDATE. Returns the attempts used after this one, or null when none were
   * left.
   */
  private async spendOtpAttempt(otp: OtpVerification): Promise<number | null> {
    const result = await this.otpRepository
      .createQueryBuilder()
      .update(OtpVerification)
      .set({ attempts: () => 'attempts + 1' })
      .where('id = :id AND attempts < max_attempts', { id: otp.id })
      .returning(['attempts'])
      .execute();
    if (!result.affected) return null;
    const row = (result.raw as Array<{ attempts?: number | string }> | undefined)?.[0];
    return row?.attempts !== undefined ? Number(row.attempts) : otp.attempts + 1;
  }

  /**
   * Check an emailed OTP: latest unused code, not expired, attempt spent
   * atomically, hash equal. Returns the record so the caller can mark it used.
   */
  private async assertEmailOtp(
    email: string,
    purpose: OtpPurpose,
    code: string,
  ): Promise<OtpVerification> {
    const otpRecord = await this.otpRepository.findOne({
      where: { email, purpose, isUsed: false },
      order: { createdAt: 'DESC' },
    });

    if (!otpRecord) {
      throw new BadRequestException('Mã OTP không hợp lệ hoặc đã được sử dụng');
    }

    if (otpRecord.expiresAt < new Date()) {
      throw new BadRequestException(
        'Mã OTP đã hết hạn. Vui lòng yêu cầu gửi lại mã mới.',
      );
    }

    // One attempt is spent atomically before comparing, so parallel guesses
    // each take their own attempt and the cap holds whatever the concurrency.
    const attemptsUsed = await this.spendOtpAttempt(otpRecord);
    if (attemptsUsed === null) {
      throw new BadRequestException(
        'Mã OTP đã bị khóa do nhập sai quá nhiều lần. Vui lòng yêu cầu gửi lại mã mới.',
      );
    }

    const inputHash = createHash('sha256').update(code.trim()).digest('hex');
    if (inputHash !== otpRecord.codeHash) {
      const remaining = otpRecord.maxAttempts - attemptsUsed;
      if (remaining <= 0) {
        throw new BadRequestException(
          'Mã OTP đã bị khóa do nhập sai quá 5 lần. Vui lòng bấm gửi lại mã mới.',
        );
      }
      throw new BadRequestException(
        `Mã OTP không chính xác. Bạn còn ${remaining} lần thử.`,
      );
    }
    return otpRecord;
  }

  private async assertSmsOtp(phone: string, code: string): Promise<void> {
    if (!(await this.sms.checkOtp(phone, code)))
      throw new BadRequestException(
        'Mã OTP không đúng hoặc đã hết hạn. Vui lòng yêu cầu gửi lại mã mới.',
      );
  }

  async verifyRegisterOtp(dto: VerifyOtpDto): Promise<AuthResponseDto> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) {
      throw new NotFoundException('Không tìm thấy tài khoản với email này');
    }
    if (
      user.status === AccountStatus.ACTIVE &&
      (user.isEmailVerified || user.isPhoneVerified)
    ) {
      throw new BadRequestException(
        'Tài khoản này đã được kích hoạt trước đó. Vui lòng đăng nhập.',
      );
    }
    // The register OTP activates an account that has never been active. It
    // must not lift a suspension or a lock an admin put on.
    if (user.status !== AccountStatus.PENDING_VERIFICATION) {
      throw new BadRequestException(
        'Tài khoản này đang bị tạm khoá. Vui lòng liên hệ FixHome để được hỗ trợ.',
      );
    }

    const channel = dto.channel ?? OtpChannel.EMAIL;
    let otpRecord: OtpVerification | null = null;
    if (channel === OtpChannel.SMS) {
      if (!user.phoneNumber)
        throw new BadRequestException('Tài khoản này chưa có số điện thoại để nhận OTP');
      await this.assertSmsOtp(user.phoneNumber, dto.otp);
    } else {
      otpRecord = await this.assertEmailOtp(email, OtpPurpose.REGISTER, dto.otp);
    }

    return this.userRepository.manager.transaction(async (manager) => {
      if (otpRecord)
        await manager
          .getRepository(OtpVerification)
          .update(otpRecord.id, { isUsed: true });

      user.status = AccountStatus.ACTIVE;
      if (channel === OtpChannel.SMS) user.isPhoneVerified = true;
      else user.isEmailVerified = true;
      user.isActive = true;
      await manager.getRepository(User).save(user);

      const tokens = await this.issueTokens(
        user,
        manager,
        'Registration Verify Session',
      );
      const permissions = await this.getPermissions(user.role, user.id);
      return { ...tokens, user: UserProfileDto.fromUser(user, permissions) };
    });
  }

  async resendRegisterOtp(
    dto: ResendOtpDto,
  ): Promise<{ message: string; resendAvailableAt: Date }> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) {
      throw new NotFoundException('Không tìm thấy tài khoản với email này');
    }
    if (
      user.status === AccountStatus.ACTIVE &&
      (user.isEmailVerified || user.isPhoneVerified)
    ) {
      throw new BadRequestException(
        'Tài khoản này đã được kích hoạt. Vui lòng đăng nhập.',
      );
    }

    if (dto.channel === OtpChannel.SMS) {
      if (!user.phoneNumber)
        throw new BadRequestException('Tài khoản này chưa có số điện thoại để nhận OTP');
      await this.sms.sendOtp(user.phoneNumber);
      return {
        message: 'Mã OTP mới đã được gửi qua SMS.',
        resendAvailableAt: new Date(Date.now() + 60 * 1000),
      };
    }

    const { resendAvailableAt } = await this.generateAndSendOtp(
      email,
      OtpPurpose.REGISTER,
      user.fullName,
    );

    return {
      message: 'Mã OTP mới đã được gửi đến email của bạn.',
      resendAvailableAt,
    };
  }

  // ----- Verify email / phone from the profile (user already signed in)

  private async getVerifiable(userId: string): Promise<User> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('Không tìm thấy tài khoản');
    return user;
  }

  async sendEmailVerification(userId: string): Promise<{ resendAvailableAt: Date }> {
    const user = await this.getVerifiable(userId);
    if (user.isEmailVerified)
      throw new BadRequestException('Email này đã được xác thực');
    return this.generateAndSendOtp(
      user.email,
      OtpPurpose.VERIFY_EMAIL,
      user.fullName,
    );
  }

  async confirmEmailVerification(
    userId: string,
    dto: ConfirmOtpDto,
  ): Promise<{ isEmailVerified: boolean; isPhoneVerified: boolean }> {
    const user = await this.getVerifiable(userId);
    if (user.isEmailVerified)
      throw new BadRequestException('Email này đã được xác thực');
    const otp = await this.assertEmailOtp(user.email, OtpPurpose.VERIFY_EMAIL, dto.otp);
    await this.otpRepository.update(otp.id, { isUsed: true });
    await this.userRepository.update(userId, { isEmailVerified: true });
    return { isEmailVerified: true, isPhoneVerified: user.isPhoneVerified };
  }

  async sendPhoneVerification(userId: string): Promise<{ resendAvailableAt: Date }> {
    const user = await this.getVerifiable(userId);
    if (!user.phoneNumber)
      throw new BadRequestException('Bạn chưa có số điện thoại. Hãy cập nhật số điện thoại trước.');
    if (user.isPhoneVerified)
      throw new BadRequestException('Số điện thoại này đã được xác thực');
    await this.sms.sendOtp(user.phoneNumber);
    return { resendAvailableAt: new Date(Date.now() + 60 * 1000) };
  }

  async confirmPhoneVerification(
    userId: string,
    dto: ConfirmOtpDto,
  ): Promise<{ isEmailVerified: boolean; isPhoneVerified: boolean }> {
    const user = await this.getVerifiable(userId);
    if (!user.phoneNumber)
      throw new BadRequestException('Bạn chưa có số điện thoại. Hãy cập nhật số điện thoại trước.');
    if (user.isPhoneVerified)
      throw new BadRequestException('Số điện thoại này đã được xác thực');
    await this.assertSmsOtp(user.phoneNumber, dto.otp);
    // The check above calls the SMS provider: the customer may have changed the number meanwhile, and this code proves only the old one.
    const verified = await this.userRepository
      .createQueryBuilder()
      .update(User)
      .set({ isPhoneVerified: true })
      .where(`id = :userId AND regexp_replace(btrim(phone_number), '^\\+84', '0') = :phone`, {
        userId,
        phone: normalizePhone(user.phoneNumber),
      })
      .execute();
    if (!verified.affected)
      throw new ConflictException('Số điện thoại vừa được thay đổi. Vui lòng gửi mã OTP đến số mới để xác thực.');
    return { isEmailVerified: user.isEmailVerified, isPhoneVerified: true };
  }

  async login(dto: LoginDto): Promise<AuthResponseDto> {
    if (
      dto.email &&
      dto.identifier &&
      dto.email.trim() !== dto.identifier.trim()
    )
      throw new BadRequestException('Use one login identifier');
    const identifier = (dto.identifier ?? dto.email)?.trim();
    if (!identifier)
      throw new BadRequestException('Login identifier is required');
    const user = await this.userRepository.findOne({
      where: [
        { email: identifier.toLowerCase() },
        { phoneNumber: normalizePhone(identifier) },
      ],
      select: ['id', 'passwordHash', 'status', 'isActive', 'authProvider'],
    });

    // Tài khoản tạo ra từ Google không có mật khẩu nào cả. Gọi thẳng
    // bcrypt.compare với NULL sẽ ném lỗi và nổi lên thành HTTP 500, nên phải
    // chặn trước. Câu trả lời nói rõ phải bấm nút nào, vì nếu chỉ trả "sai mật
    // khẩu" thì người dùng sẽ thử lại mãi một thứ họ chưa từng đặt.
    if (user && !user.passwordHash) {
      throw new UnauthorizedException(
        'Tài khoản này đăng nhập bằng Google. Vui lòng dùng nút "Đăng nhập với Google".',
      );
    }

    if (
      !user ||
      !user.passwordHash ||
      !(await bcrypt.compare(dto.password, user.passwordHash))
    )
      throw new UnauthorizedException('Invalid email or password');

    if (user.status === AccountStatus.PENDING_VERIFICATION) {
      throw new ForbiddenException(
        'Tài khoản chưa được kích hoạt. Vui lòng xác thực mã OTP gửi về email để hoàn tất đăng ký.',
      );
    }

    return this.userRepository.manager.transaction(async (manager) => {
      const current = await this.lockActiveUser(manager, user.id);
      const tokens = await this.issueTokens(current, manager, dto.deviceInfo);
      const permissions = await this.getPermissions(current.role, current.id);
      return { ...tokens, user: UserProfileDto.fromUser(current, permissions) };
    });
  }

  /**
   * Biến một hồ sơ Google đã xác thực thành phiên đăng nhập FixHome.
   *
   * Ba tình huống, xử lý khác nhau:
   *
   * Đã từng đăng nhập Google — tìm thấy theo `googleId`. Đây là đường thường
   * gặp nhất. Tra theo `googleId` chứ không theo email, vì người dùng đổi được
   * địa chỉ Gmail còn `sub` thì không đổi.
   *
   * Email đã có tài khoản mật khẩu — **tự động liên kết** theo quyết định của
   * PO. An toàn vì Google đã xác minh email đó là của họ, và
   * `GoogleIdentityService` đã chặn mọi hồ sơ có `email_verified` khác true.
   * Tài khoản giữ nguyên `authProvider` LOCAL vì mật khẩu cũ vẫn dùng được.
   *
   * Chưa có gì — tạo tài khoản CUSTOMER mới, không mật khẩu, trạng thái ACTIVE
   * luôn. Không bắt xác thực OTP nữa vì Google đã làm đúng việc đó rồi; bắt
   * thêm một lần nữa chỉ làm phiền người dùng mà không thêm bảo đảm nào.
   *
   * Vai trò luôn là CUSTOMER, đúng luật tự đăng ký hiện hành: tài khoản
   * TECHNICIAN do Service Manager hoặc Admin tạo.
   */
  private async resolveGoogleUser(profile: GoogleProfile): Promise<string> {
    const existing =
      (await this.userRepository.findOne({
        where: { googleId: profile.googleId },
      })) ??
      (await this.userRepository.findOne({ where: { email: profile.email } }));

    if (existing) {
      if (
        existing.status !== AccountStatus.ACTIVE ||
        !existing.isActive
      ) {
        // Dùng đúng câu của luồng đăng nhập thường, để một tài khoản bị khoá
        // không thể lách qua bằng cách đổi sang nút Google.
        throw new ForbiddenException('Account is locked or suspended');
      }

      return this.userRepository.manager.transaction(async (manager) => {
        const users = manager.getRepository(User);
        const user = await this.lockActiveUser(manager, existing.id);

        // Gắn google_id lần đầu tiên nếu tài khoản này vốn là tài khoản mật
        // khẩu. Nếu đã có google_id khác thì có gì đó rất sai — cùng một email
        // không thể thuộc hai tài khoản Google — nên dừng lại thay vì ghi đè.
        if (user.googleId && user.googleId !== profile.googleId) {
          throw new ConflictException(
            'Email này đã được liên kết với một tài khoản Google khác',
          );
        }
        if (!user.googleId) {
          user.googleId = profile.googleId;
        }
        // SEC-01: email chưa từng được chứng minh (tài khoản tự đăng ký, kích
        // hoạt bằng OTP SMS) thì mật khẩu trên đó do một người chưa chứng minh
        // sở hữu email đặt ra, có thể là kẻ đăng ký chiếm trước. Chủ email thật
        // vừa chứng minh qua Google: mật khẩu cũ và mọi phiên đang mở bị thu hồi.
        if (!user.isEmailVerified && SELF_REGISTERED_ROLES.includes(user.role)) {
          await this.dropUnprovenPassword(manager, user);
        }
        user.isEmailVerified = true;
        if (!user.avatarUrl && profile.avatarUrl) {
          user.avatarUrl = profile.avatarUrl;
        }
        await users.save(user);
        return user.id;
      });
    }

    return this.userRepository.manager.transaction(async (manager) => {
      const users = manager.getRepository(User);
      const created = await users.save(
        users.create({
          email: profile.email,
          passwordHash: null,
          googleId: profile.googleId,
          authProvider: AuthProvider.GOOGLE,
          fullName: profile.fullName,
          avatarUrl: profile.avatarUrl,
          role: Role.CUSTOMER,
          status: AccountStatus.ACTIVE,
          isActive: true,
          isEmailVerified: true,
        }),
      );
      return created.id;
    });
  }

  /** Cấp phiên cho một tài khoản đã xác định, dùng chung cho mọi lối vào. */
  private async issueSessionForUser(
    userId: string,
    deviceInfo?: string,
  ): Promise<AuthResponseDto> {
    return this.userRepository.manager.transaction(async (manager) => {
      const user = await this.lockActiveUser(manager, userId);
      const tokens = await this.issueTokens(user, manager, deviceInfo);
      const permissions = await this.getPermissions(user.role, user.id);
      return { ...tokens, user: UserProfileDto.fromUser(user, permissions) };
    });
  }

  /** Lối vào của web: đã có ID token trong tay, trả luôn phiên. */
  async loginWithGoogle(
    profile: GoogleProfile,
    deviceInfo?: string,
  ): Promise<AuthResponseDto> {
    const userId = await this.resolveGoogleUser(profile);
    return this.issueSessionForUser(userId, deviceInfo);
  }

  /**
   * Lối vào của mobile, bước một.
   *
   * Không trả token thật ở đây, vì kết quả sẽ đi qua thanh địa chỉ của trình
   * duyệt để về lại app — mà URL thì bị ghi vào lịch sử duyệt web và log. Thay
   * vào đó trả một mã bàn giao sống 60 giây, dùng đúng một lần để đổi lấy
   * phiên thật qua POST. Kể cả có lộ, nó hết hạn trước khi ai kịp dùng.
   */
  async createGoogleHandoffCode(profile: GoogleProfile): Promise<string> {
    const userId = await this.resolveGoogleUser(profile);
    return this.jwtService.signAsync(
      { sub: userId, purpose: GOOGLE_HANDOFF_PURPOSE, jti: randomUUID() },
      {
        secret: this.handoffSecret(),
        expiresIn: '60s',
        algorithm: 'HS256',
      },
    );
  }

  /**
   * The hand-off code is signed with a key derived for this purpose only, so
   * it can never pass as an access token, and each code is spent once.
   */
  private handoffSecret(): string {
    return `${this.configService.getOrThrow<string>('JWT_ACCESS_SECRET')}:${GOOGLE_HANDOFF_PURPOSE}`;
  }

  /** jti -> expiry (ms) of hand-off codes already exchanged. Codes live 60s. */
  private readonly spentHandoffCodes = new Map<string, number>();

  private spendHandoffCode(jti: string, expiresAtSec: number | undefined): boolean {
    const now = Date.now();
    for (const [key, until] of this.spentHandoffCodes) if (until <= now) this.spentHandoffCodes.delete(key);
    if (this.spentHandoffCodes.has(jti)) return false;
    this.spentHandoffCodes.set(jti, (expiresAtSec ? expiresAtSec * 1000 : now + 60_000));
    return true;
  }

  /** Lối vào của mobile, bước hai: đổi mã bàn giao lấy phiên thật. */
  async exchangeGoogleHandoffCode(
    code: string,
    deviceInfo?: string,
  ): Promise<AuthResponseDto> {
    let payload: { sub?: string; purpose?: string; jti?: string; exp?: number };
    try {
      payload = await this.jwtService.verifyAsync(code, {
        secret: this.handoffSecret(),
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Mã đăng nhập đã hết hạn hoặc không hợp lệ');
    }
    if (payload.purpose !== GOOGLE_HANDOFF_PURPOSE || !payload.sub || !payload.jti) {
      throw new UnauthorizedException('Mã đăng nhập không hợp lệ');
    }
    if (!this.spendHandoffCode(payload.jti, payload.exp)) {
      throw new UnauthorizedException('Mã đăng nhập đã được sử dụng');
    }
    return this.issueSessionForUser(payload.sub, deviceInfo);
  }

  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({ where: { email } });

    if (!user || user.status !== AccountStatus.ACTIVE) {
      return {
        message:
          'Nếu email tồn tại trong hệ thống, mã OTP đặt lại mật khẩu đã được gửi đến hộp thư của bạn.',
      };
    }

    await this.generateAndSendOtp(
      email,
      OtpPurpose.RESET_PASSWORD,
      user.fullName,
    );

    return {
      message:
        'Nếu email tồn tại trong hệ thống, mã OTP đặt lại mật khẩu đã được gửi đến hộp thư của bạn.',
    };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const email = dto.email.toLowerCase().trim();
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) {
      throw new BadRequestException('Yêu cầu không hợp lệ');
    }

    const otpRecord = await this.otpRepository.findOne({
      where: { email, purpose: OtpPurpose.RESET_PASSWORD, isUsed: false },
      order: { createdAt: 'DESC' },
    });

    if (!otpRecord) {
      throw new BadRequestException('Mã OTP không hợp lệ hoặc đã được sử dụng');
    }

    const now = new Date();
    if (otpRecord.expiresAt < now) {
      throw new BadRequestException(
        'Mã OTP đã hết hạn. Vui lòng yêu cầu gửi lại mã.',
      );
    }

    // One attempt is spent atomically before comparing, so parallel guesses
    // each take their own attempt and the cap holds whatever the concurrency.
    const attemptsUsed = await this.spendOtpAttempt(otpRecord);
    if (attemptsUsed === null) {
      throw new BadRequestException(
        'Mã OTP đã bị khóa do nhập sai quá nhiều lần. Vui lòng yêu cầu gửi lại mã mới.',
      );
    }

    const inputHash = createHash('sha256')
      .update(dto.otp.trim())
      .digest('hex');
    if (inputHash !== otpRecord.codeHash) {
      const remaining = otpRecord.maxAttempts - attemptsUsed;
      if (remaining <= 0) {
        throw new BadRequestException(
          'Mã OTP đã bị khóa do nhập sai quá 5 lần. Vui lòng bấm gửi lại mã mới.',
        );
      }
      throw new BadRequestException(
        `Mã OTP không chính xác. Bạn còn ${remaining} lần thử.`,
      );
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 12);

    await this.userRepository.manager.transaction(async (manager) => {
      await manager
        .getRepository(OtpVerification)
        .update(otpRecord.id, { isUsed: true });

      // SEC-01: OTP về email vừa chứng minh chủ email. Mật khẩu cũ bị thay và
      // mọi phiên bị thu hồi ngay dưới đây, nên kẻ chiếm trước mất quyền vào.
      user.isEmailVerified = true;
      user.passwordHash = passwordHash;
      // Người chỉ từng đăng nhập bằng Google vẫn được đặt mật khẩu qua đường
      // này, vì OTP gửi về chính email mà Google đã xác minh. Sau bước đó họ có
      // hai cách vào, nên `authProvider` chuyển về LOCAL đúng với nghĩa "tài
      // khoản này có mật khẩu"; `googleId` giữ nguyên nên nút Google vẫn chạy.
      user.authProvider = AuthProvider.LOCAL;
      await manager.getRepository(User).save(user);

      await manager
        .getRepository(RefreshToken)
        .update({ userId: user.id, isRevoked: false }, { isRevoked: true });
    });

    return {
      message:
        'Đặt lại mật khẩu thành công. Vui lòng đăng nhập với mật khẩu mới.',
    };
  }

  /**
   * SEC-01: the email owner just proved the email through Google on a self-registered account
   * whose email was never verified. Its password may have been set by a stranger who registered
   * first with this email and activated it by SMS, so the password and every live session go.
   * The owner can set a password again with "forgot password". The caller saves the user.
   */
  private async dropUnprovenPassword(manager: EntityManager, user: User): Promise<void> {
    user.passwordHash = null;
    user.authProvider = AuthProvider.GOOGLE;
    await manager
      .getRepository(RefreshToken)
      .update({ userId: user.id, isRevoked: false }, { isRevoked: true });
  }

  async refresh(dto: RefreshTokenDto): Promise<TokenRefreshResponseDto> {
    let payload: { sub: string; exp: number };
    try {
      payload = this.jwtService.verify(dto.refreshToken, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        algorithms: ['HS256'],
      });
      if (typeof payload.sub !== 'string' || !Number.isFinite(payload.exp))
        throw new Error();
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    const tokenHash = this.hashToken(dto.refreshToken);
    return this.userRepository.manager.transaction(async (manager) => {
      const user = await this.lockActiveUser(manager, payload.sub);
      const sessions = manager.getRepository(RefreshToken);
      const record = await sessions.findOne({
        where: { tokenHash, userId: user.id, isRevoked: false },
      });
      if (!record || record.expiresAt.getTime() <= Date.now())
        throw new UnauthorizedException('Refresh token is expired or revoked');
      const consumed = await sessions.update(
        { id: record.id, isRevoked: false },
        { isRevoked: true },
      );
      if (consumed.affected !== 1)
        throw new UnauthorizedException('Refresh token has already been used');
      return this.issueTokens(user, manager, record.deviceInfo);
    });
  }

  async logout(
    userId: string,
    refreshToken?: string,
  ): Promise<{ loggedOut: boolean }> {
    await this.userRepository.manager.transaction(async (manager) => {
      await manager
        .getRepository(User)
        .findOne({
          where: { id: userId },
          lock: { mode: 'pessimistic_write' },
        });
      await manager
        .getRepository(RefreshToken)
        .update(
          refreshToken
            ? { userId, tokenHash: this.hashToken(refreshToken) }
            : { userId, isRevoked: false },
          { isRevoked: true },
        );
    });
    return { loggedOut: true };
  }

  async getMe(userId: string): Promise<UserProfileDto> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User does not exist');
    const permissions = await this.getPermissions(user.role, user.id);
    return UserProfileDto.fromUser(user, permissions);
  }

  private async lockActiveUser(
    manager: EntityManager,
    id: string,
  ): Promise<User> {
    const user = await manager
      .getRepository(User)
      .findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!user) throw new UnauthorizedException('User does not exist');
    if (user.status !== AccountStatus.ACTIVE || !user.isActive)
      throw new ForbiddenException('Account is locked or suspended');
    return user;
  }

  private async issueTokens(
    user: User,
    manager: EntityManager,
    deviceInfo?: string,
  ): Promise<TokenRefreshResponseDto> {
    const accessToken = this.jwtService.sign(
      { sub: user.id, role: user.role },
      {
        secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
        expiresIn: this.configService.getOrThrow<string>(
          'JWT_ACCESS_EXPIRES_IN',
        ),
        algorithm: 'HS256',
      },
    );
    const refreshToken = this.jwtService.sign(
      { sub: user.id },
      {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: this.configService.getOrThrow<string>(
          'JWT_REFRESH_EXPIRES_IN',
        ),
        algorithm: 'HS256',
        jwtid: randomUUID(),
      },
    );
    const { exp } = this.jwtService.decode(refreshToken) as { exp: number };
    const sessions = manager.getRepository(RefreshToken);
    await sessions.save(
      sessions.create({
        userId: user.id,
        tokenHash: this.hashToken(refreshToken),
        expiresAt: new Date(exp * 1000),
        isRevoked: false,
        deviceInfo: deviceInfo || null,
      }),
    );
    return { accessToken, refreshToken };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
