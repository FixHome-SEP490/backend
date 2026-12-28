import { HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { AccountStatus, OtpPurpose, Role, SupportCaseStatus } from '../../shared/enums';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AuthService } from '../auth/auth.service';
import { Notification } from '../notifications/entities/notification.entity';
import { freshServiceManagerPermissions, hasFreshAdminPermissions } from '../rbac/fresh-account-permissions';
import { loginAttempts } from '../security/login-attempts';
import { maskEmail, maskPhone } from '../technicians/service-manager-directory.service';
import { User } from '../users/entities/user.entity';
import type { AccountHelpPasswordResetDto, AccountHelpProfileDto } from './dto/account-help.dto';
import { SupportCase } from './entities/support-case.entity';

/** All of them, read fresh in the transaction. */
export const ACCOUNT_HELP_CODES = ['support:resolve', 'support:read_all', 'user:read_all'] as const;
/** An admin helps only on a case a service manager escalated and that still waits for the admin (UAT 27/12/2026). */
export const ADMIN_ACCOUNT_HELP_CODES = ['support:admin_respond', 'support:read_all', 'user:read_all'] as const;
const AUDIT = { PASSWORD_RESET_SENT: 'SUPPORT_ACCOUNT_PASSWORD_RESET_SENT', PROFILE_UPDATED: 'SUPPORT_ACCOUNT_PROFILE_UPDATED' } as const;
type HelpAction = keyof typeof AUDIT;
const HISTORY_SHOWN = 20;

type Actor = { id: string; role: string };
interface PersonRow {
  id: string; role: string; status: string; isActive: boolean; fullName: string; email: string | null; phone: string | null;
  emailVerified: boolean; phoneVerified: boolean; hasPassword: boolean; hasGoogle: boolean; identity: string | null; identityVerified: boolean;
}
interface AuditRow { action: string; resourceId: string; actorUserId: string; before: Record<string, any> | null; after: Record<string, any>; at: Date; byName: string | null }

export interface AccountHelpView {
  person: {
    userId: string; role: string; fullName: string; emailMasked: string | null; phoneMasked: string | null;
    emailVerified: boolean | null; phoneVerified: boolean | null; status: string; signInMethods: Array<'password' | 'google'>;
    /** Null when the reader may not see identity checks (technician:verify). */
    identityStatus: string | null;
  };
  actions: {
    /** `retryAt`: another code can only be asked for after this moment; null when it can be now. A time, never a code. */
    passwordReset: { available: boolean; reason: string | null; lastRequestedAt: string | null; lastSentTo: string | null; retryAt: string | null };
    profileUpdate: { available: boolean; reason: string | null; fields: string[] };
  };
  history: Array<{ at: string; action: HelpAction; byName: string | null; summary: string }>;
}

const unavailable = (message: string) => new BusinessException(ErrorCodes.SUPPORT_ACTION_UNAVAILABLE, message);
const reused = () => new BusinessException(ErrorCodes.SUPPORT_COMMAND_REUSED, 'Mã yêu cầu đã được dùng cho một thao tác khác. Vui lòng tải lại.');

/** Whose account the case is about: the customer or technician who opened it or called, else the customer, else the technician. */
export function personOfCase(item: Pick<SupportCase, 'customerId' | 'technicianId' | 'createdByUserId' | 'contactSource'>): string | null {
  if (item.technicianId && (item.createdByUserId === item.technicianId || item.contactSource === 'technician_call')) return item.technicianId;
  return item.customerId ?? item.technicianId ?? null;
}

/**
 * FH-12 (PO 25/12/2026): account help from a support case, for the service manager in charge of it. Restoring a sign-in is
 * the public forgot-password flow started for that person: the code goes only to their email and this service never reads
 * it. The audit log is both the history and the idempotency record. Lock order: person (profile only) → staff → case.
 */
@Injectable()
export class AccountHelpService {
  private readonly logger = new Logger(AccountHelpService.name);

  constructor(private readonly dataSource: DataSource, private readonly auth: AuthService, private readonly auditLogService: AuditLogService) {}

  async read(caseId: string, actor: Actor): Promise<AccountHelpView> {
    return this.run(async (tx) => {
      const { supportCase, person, granted } = await this.open(tx, caseId, actor, false);
      return this.view(tx, supportCase, person, granted, actor);
    });
  }

  async sendPasswordReset(caseId: string, dto: AccountHelpPasswordResetDto, actor: Actor, ip: string):
  Promise<{ sentTo: string | null; requestedAt: string; retryAt: string | null }> {
    return this.run(async (tx) => {
      const { supportCase, person } = await this.open(tx, caseId, actor, true);
      const earlier = await this.earlier(tx, dto.requestId, caseId, actor, 'PASSWORD_RESET_SENT');
      if (earlier) return { sentTo: earlier.after.sentTo ?? null, requestedAt: earlier.after.requestedAt, retryAt: await this.retryAt(tx, person.email) };
      const refusal = this.passwordRefusal(supportCase, person, actor);
      if (refusal) throw unavailable(refusal);
      const email = person.email!;
      // The same counter as the public flow, so a case cannot be used to send more codes to one person.
      loginAttempts.assertAllowed('forgot', email, ip);
      loginAttempts.failed('forgot', email, ip);
      const sentTo = maskEmail(email);
      const requestedAt = new Date().toISOString();
      // Written first: without the audit row no code goes out, and a failed send takes the row back.
      await this.audit(tx, actor, 'PASSWORD_RESET_SENT', caseId, null, { requestId: dto.requestId, userId: person.id, sentTo, requestedAt });
      try {
        await this.auth.forgotPassword({ email });
      } catch (error) {
        if (error instanceof HttpException) throw error; // Already a sentence to show (cooldown, mail not configured).
        // The mail server's own message may carry the address: only the kind of error is logged.
        this.logger.warn(`password reset mail failed: ${error instanceof Error ? error.name : 'unknown error'}`);
        throw new ServiceUnavailableException('Chưa gửi được email đặt lại mật khẩu. Vui lòng thử lại sau một phút.');
      }
      return { sentTo, requestedAt, retryAt: await this.retryAt(tx, email) };
    });
  }

  async updateProfile(caseId: string, dto: AccountHelpProfileDto, actor: Actor): Promise<AccountHelpView> {
    return this.run(async (tx) => {
      const { supportCase, person, granted } = await this.open(tx, caseId, actor, true, true);
      const earlier = await this.earlier(tx, dto.requestId, caseId, actor, 'PROFILE_UPDATED');
      if (earlier) {
        if (earlier.after.fullName !== dto.fullName || earlier.after.reason !== dto.reason) throw reused();
        return this.view(tx, supportCase, person, granted, actor);
      }
      const refusal = this.profileRefusal(supportCase, person, actor);
      if (refusal) throw unavailable(refusal);
      if (!dto.fullName || dto.fullName === person.fullName) {
        throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Nhập họ tên mới, khác họ tên hiện tại.');
      }
      await tx.update(User, { id: person.id }, { fullName: dto.fullName });
      await this.audit(tx, actor, 'PROFILE_UPDATED', caseId, { fullName: person.fullName },
        { requestId: dto.requestId, userId: person.id, fullName: dto.fullName, reason: dto.reason });
      await tx.insert(Notification, { userId: person.id, title: 'Họ tên tài khoản đã được sửa',
        message: `FixHome đã đổi họ tên trên tài khoản của bạn thành ${dto.fullName} theo yêu cầu hỗ trợ. Nếu chưa đúng, hãy nhắn trong yêu cầu hỗ trợ này.`,
        type: 'SUPPORT_PROFILE_UPDATED', referenceType: 'SUPPORT_CASE', referenceId: caseId, isRead: false });
      return this.view(tx, supportCase, { ...person, fullName: dto.fullName }, granted, actor);
    });
  }

  /**
   * Permission, the case and its person. The manager in charge of the case gets past this; so does an admin while the case
   * waits for the admin (escalated by its manager): the admin then sees who the case is about and can act, not only answer.
   */
  private async open(tx: EntityManager, caseId: string, actor: Actor, lock: boolean, lockPerson = false) {
    if (lockPerson) {
      const early = await tx.findOne(SupportCase, { where: { id: caseId } });
      const earlyPerson = early && personOfCase(early);
      if (earlyPerson) await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [earlyPerson]);
    }
    const isAdmin = actor.role === Role.ADMIN;
    const granted = isAdmin
      ? (await hasFreshAdminPermissions(tx, actor.id, ADMIN_ACCOUNT_HELP_CODES) ? new Set<string>(ADMIN_ACCOUNT_HELP_CODES) : null)
      : actor.role === Role.SERVICE_MANAGER ? await freshServiceManagerPermissions(tx, actor.id, { roleDefaults: true }) : null;
    if (!granted || !(isAdmin ? ADMIN_ACCOUNT_HELP_CODES : ACCOUNT_HELP_CODES).every((code) => granted.has(code))) {
      throw new BusinessException(ErrorCodes.RBAC_FORBIDDEN, 'Tài khoản chưa có quyền hỗ trợ tài khoản của khách hàng và kỹ thuật viên.');
    }
    const supportCase = await tx.findOne(SupportCase, { where: { id: caseId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}) });
    if (!supportCase) throw new NotFoundException('Không tìm thấy hồ sơ hỗ trợ.');
    if (isAdmin && (supportCase.status !== SupportCaseStatus.IN_REVIEW || supportCase.resolutionCode !== 'escalate_admin')) {
      throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Quản trị viên chỉ hỗ trợ tài khoản trên hồ sơ đang chờ quản trị viên xử lý.');
    }
    if (!isAdmin && supportCase.assignedManagerId !== actor.id) {
      throw new BusinessException(ErrorCodes.SUPPORT_CASE_NOT_OWNER, 'Chỉ quản lý đang phụ trách hồ sơ mới hỗ trợ được tài khoản này.');
    }
    const personId = personOfCase(supportCase);
    const person = personId ? await this.person(tx, personId) : null;
    if (!person) throw unavailable('Hồ sơ này không gắn với tài khoản khách hàng hoặc kỹ thuật viên nào.');
    return { supportCase, person, granted };
  }

  /** When the forgot-password flow accepts the next request for this email (60 seconds after a code). Reads the time only. */
  private async retryAt(tx: EntityManager, email: string | null): Promise<string | null> {
    if (!email) return null;
    const [row]: Array<{ retryAt: Date | string | null }> = await tx.query(
      `SELECT max(resend_available_at) AS "retryAt" FROM otp_verifications
        WHERE email = $1 AND purpose = $2 AND is_used = false AND expires_at > now() AND resend_available_at > now()`,
      [email.toLowerCase().trim(), OtpPurpose.RESET_PASSWORD]);
    return row?.retryAt ? new Date(row.retryAt).toISOString() : null;
  }

  /** The password hash is never read, only whether there is one. */
  private async person(tx: EntityManager, userId: string): Promise<PersonRow | null> {
    const [row]: PersonRow[] = await tx.query(
      `SELECT u.id, u.role::text AS role, u.status::text AS status, u.is_active AS "isActive", u.full_name AS "fullName", u.email, u.phone_number AS phone,
              u.is_email_verified AS "emailVerified", u.is_phone_verified AS "phoneVerified",
              u.password_hash IS NOT NULL AS "hasPassword", u.google_id IS NOT NULL AS "hasGoogle",
              latest.status AS identity, COALESCE(latest.status = 'verified', false) AS "identityVerified"
         FROM users u
         LEFT JOIN LATERAL (
           SELECT v.status FROM (
             SELECT cv.status::text AS status, cv.submitted_at FROM customer_verifications cv WHERE u.role::text = 'customer' AND cv.customer_id = u.id
             UNION ALL
             SELECT tv.status::text, tv.submitted_at FROM technician_verifications tv WHERE u.role::text = 'technician' AND tv.technician_id = u.id
           ) v ORDER BY (v.status = 'verified') DESC, v.submitted_at DESC LIMIT 1
         ) latest ON true
        WHERE u.id = $1 AND u.role::text IN ('customer', 'technician')`, [userId]);
    return row ?? null;
  }

  /** What to do next when an action is refused: a manager hands it to the admin, the admin is told where to go. */
  private nextStep(actor: Actor, forManager: string, forAdmin: string): string {
    return actor.role === Role.ADMIN ? forAdmin : forManager;
  }

  private caseRefusal(supportCase: SupportCase, person: PersonRow, actor: Actor): string | null {
    if (![SupportCaseStatus.OPEN, SupportCaseStatus.IN_REVIEW].includes(supportCase.status)) return 'Hồ sơ đã kết thúc nên không thao tác thêm được.';
    if (person.status !== AccountStatus.ACTIVE || person.isActive !== true) {
      return `Tài khoản đang bị khóa hoặc chưa kích hoạt. ${this.nextStep(actor, 'Hãy chuyển quản trị viên xử lý.',
        'Nếu đã đủ căn cứ, mở khóa trong hồ sơ người dùng rồi quay lại đây.')}`;
    }
    return null;
  }

  private passwordRefusal(supportCase: SupportCase, person: PersonRow, actor: Actor): string | null {
    return this.caseRefusal(supportCase, person, actor) ?? (person.email ? null : `Tài khoản chưa có email để nhận mã đặt lại mật khẩu. ${
      this.nextStep(actor, 'Hãy chuyển quản trị viên xử lý.', 'Trả kết quả cho quản lý để hướng dẫn người dùng đăng nhập bằng số điện thoại hoặc Google.')}`);
  }

  private profileRefusal(supportCase: SupportCase, person: PersonRow, actor: Actor): string | null {
    return this.caseRefusal(supportCase, person, actor)
      ?? (person.identityVerified ? `Họ tên đã được xác minh theo giấy tờ nên không sửa tại đây.${
        this.nextStep(actor, ' Hãy chuyển quản trị viên nếu thông tin bị sai.', ' Người dùng cần nộp lại giấy tờ nếu thông tin bị sai.')}` : null);
  }

  private async view(tx: EntityManager, supportCase: SupportCase, person: PersonRow, granted: Set<string>, actor: Actor): Promise<AccountHelpView> {
    const rows = (await this.auditRows(tx, `l.resource_type = 'support_case' AND l.resource_id = $2`, [supportCase.id]))
      .filter((row) => row.after?.userId === person.id);
    const lastReset = rows.find((row) => row.action === AUDIT.PASSWORD_RESET_SENT);
    const password = this.passwordRefusal(supportCase, person, actor);
    const profile = this.profileRefusal(supportCase, person, actor);
    return {
      person: {
        userId: person.id, role: person.role, fullName: person.fullName, emailMasked: maskEmail(person.email), phoneMasked: maskPhone(person.phone),
        emailVerified: person.email ? person.emailVerified : null, phoneVerified: person.phone ? person.phoneVerified : null, status: person.status,
        signInMethods: [...(person.hasPassword ? ['password' as const] : []), ...(person.hasGoogle ? ['google' as const] : [])],
        identityStatus: granted.has('technician:verify') ? person.identity ?? 'none' : null,
      },
      actions: {
        passwordReset: { available: !password, reason: password, lastRequestedAt: lastReset ? new Date(lastReset.after.requestedAt).toISOString() : null,
          lastSentTo: lastReset?.after.sentTo ?? null, retryAt: password ? null : await this.retryAt(tx, person.email) },
        profileUpdate: { available: !profile, reason: profile, fields: profile ? [] : ['fullName'] },
      },
      history: rows.slice(0, HISTORY_SHOWN).map((row) => ({
        at: new Date(row.at).toISOString(), byName: row.byName,
        ...(row.action === AUDIT.PASSWORD_RESET_SENT
          ? { action: 'PASSWORD_RESET_SENT' as const, summary: `Đã gửi mã đặt lại mật khẩu tới ${row.after.sentTo ?? 'email của tài khoản'}.` }
          : { action: 'PROFILE_UPDATED' as const, summary: `Đã đổi họ tên từ ${row.before?.fullName ?? '(trống)'} thành ${row.after.fullName}. Lý do: ${row.after.reason}` }),
      })),
    };
  }

  /** The earlier result of this requestId; the case lock makes a parallel retry wait for the first. */
  private async earlier(tx: EntityManager, requestId: string, caseId: string, actor: Actor, action: HelpAction): Promise<AuditRow | null> {
    const [row] = await this.auditRows(tx, `(l.actor_user_id = $2 OR (l.resource_type = 'support_case' AND l.resource_id = $3)) AND l.after->>'requestId' = $4`,
      [actor.id, caseId, requestId]);
    if (row && (row.action !== AUDIT[action] || row.resourceId !== caseId || row.actorUserId !== actor.id)) throw reused();
    return row ?? null;
  }

  private auditRows(tx: EntityManager, where: string, params: unknown[]): Promise<AuditRow[]> {
    return tx.query(
      `SELECT l.action, l.resource_id AS "resourceId", l.actor_user_id AS "actorUserId", l.before, l.after, l.created_at AS at, u.full_name AS "byName"
         FROM audit_logs l LEFT JOIN users u ON u.id = l.actor_user_id
        WHERE l.action = ANY($1::text[]) AND ${where} ORDER BY l.created_at DESC, l.id DESC LIMIT 100`, [Object.values(AUDIT), ...params]);
  }

  private audit(tx: EntityManager, actor: Actor, action: HelpAction, caseId: string, before: Record<string, unknown> | null, after: Record<string, unknown>) {
    return this.auditLogService.logWithManagerStrict(tx, { actorUserId: actor.id, actorRole: actor.role, action: AUDIT[action],
      resourceType: 'support_case', resourceId: caseId, before, after });
  }

  private async run<T>(work: (tx: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      const code = (error as { driverError?: { code?: string } })?.driverError?.code;
      if (error instanceof QueryFailedError && ['40P01', '40001', '55P03'].includes(String(code))) {
        throw new ServiceUnavailableException('Hệ thống đang bận, vui lòng thử lại.');
      }
      throw error;
    }
  }
}
