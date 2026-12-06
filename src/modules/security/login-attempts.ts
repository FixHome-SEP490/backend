import { HttpException, HttpStatus } from '@nestjs/common';
import { normalizeIdentifier, securityMonitor } from './security-monitor';

const MINUTE = 60_000;
const WINDOW_MS = 15 * MINUTE;
const LOCK_MS = 15 * MINUTE;
/** Wrong passwords for one account from one address before that pair waits. */
export const PAIR_LIMIT = 5;
/** Wrong passwords for one account from anywhere before the account waits. */
export const ACCOUNT_LIMIT = 20;
/** Wrong passwords from one address after which the web asks for a captcha. */
export const CAPTCHA_AFTER = 3;

type Scope = 'login' | 'forgot' | 'reset';

const vnTime = (ms: number) =>
  new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });

/**
 * Guessing passwords, per account (05/12/2026).
 *
 * Counted per account and address together, so one person typing wrong in a
 * room that shares one Wi-Fi does not lock the others out, and per account
 * across every address, so spreading the guesses over many addresses does not
 * help either. An account that does not exist is counted the same way, so the
 * answer never tells whether it exists.
 */
export class LoginAttempts {
  private failures = new Map<string, number[]>();

  /** Tests start each case from nothing. */
  reset(): void {
    this.failures.clear();
  }

  private keys(scope: Scope, identifier: string, ip: string) {
    const id = normalizeIdentifier(identifier);
    return { id, pair: `${scope}:${id}|${ip}`, account: `${scope}:${id}` };
  }

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Throws 429 while the pair or the account is waiting. */
  assertAllowed(scope: Scope, identifier: string, ip: string, now = Date.now()): void {
    const { pair, account } = this.keys(scope, identifier, ip);
    const block =
      securityMonitor.activeBlock(`login:${pair}`, 'login', now) ??
      securityMonitor.activeBlock(`login:${account}`, 'login', now);
    if (!block) return;
    throw new HttpException(
      {
        message:
          scope === 'login'
            ? `Bạn nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ${vnTime(block.until)}.`
            : `Bạn thử quá nhiều lần. Vui lòng thử lại sau ${vnTime(block.until)}.`,
        code: 'LOGIN_LOCKED',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  failed(scope: Scope, identifier: string, ip: string, now = Date.now()): void {
    const { id, pair, account } = this.keys(scope, identifier, ip);
    const pairList = this.recent(pair, now);
    pairList.push(now);
    this.failures.set(pair, pairList);
    const accountList = this.recent(account, now);
    accountList.push(now);
    this.failures.set(account, accountList);
    if (scope === 'login') {
      securityMonitor.count('loginFailed', now);
      securityMonitor.event('login_failed', `ip:${ip}`, { detail: id }, now);
    }

    const limit = scope === 'login' ? PAIR_LIMIT : 5;
    if (pairList.length >= limit && !securityMonitor.activeBlock(`login:${pair}`, 'login', now)) {
      securityMonitor.block(`login:${pair}`, 'login', `${scope}: sai ${pairList.length} lần từ một địa chỉ`, LOCK_MS, pairList.length, now);
      securityMonitor.loginLocked(`ip:${ip}`, { scope, identifier: id, failures: pairList.length, level: 'pair' }, now);
      this.failures.delete(pair);
    }
    if (scope === 'login' && accountList.length >= ACCOUNT_LIMIT && !securityMonitor.activeBlock(`login:${account}`, 'login', now)) {
      securityMonitor.block(`login:${account}`, 'login', `login: sai ${accountList.length} lần từ nhiều địa chỉ`, LOCK_MS, accountList.length, now);
      securityMonitor.loginLocked(`ip:${ip}`, { scope, identifier: id, failures: accountList.length, level: 'account' }, now);
      this.failures.delete(account);
    }
  }

  succeeded(scope: Scope, identifier: string, ip: string, now = Date.now()): void {
    const { pair } = this.keys(scope, identifier, ip);
    this.failures.delete(pair);
    if (scope === 'login') securityMonitor.count('loginOk', now);
  }

  /** Recent wrong passwords for this pair; the web shows a captcha from CAPTCHA_AFTER on. */
  recentFailures(scope: Scope, identifier: string, ip: string, now = Date.now()): number {
    return this.recent(this.keys(scope, identifier, ip).pair, now).length;
  }
}

export const loginAttempts = new LoginAttempts();
