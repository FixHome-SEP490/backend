import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { QueryRunner } from 'typeorm';
import { TechnicianLiveSecurityHold1799200000010 } from '../../src/database/migrations/1799200000010-TechnicianLiveSecurityHold';
import { applyUat25Activation, UAT25_ACTIVATION_ACTION, UAT25_ACTIVATION_VALUES } from '../../src/database/uat25-activation-dev-gate';

const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

// FH-13 and contract 10B section 7. Applied for real by test/technician-cooperation.e2e-spec.ts in CI.
describe('TechnicianLiveSecurityHold1799200000010', () => {
  it('only makes the one-HELD-hold index per technician and ledger', async () => {
    const runner = { query: vi.fn(async (_sql: string) => []) };
    await new TechnicianLiveSecurityHold1799200000010().up(runner as unknown as QueryRunner);
    const sql = runner.query.mock.calls.map((call) => String(call[0])).join('\n');
    expect(sql).toMatch(/CREATE UNIQUE INDEX uq_technician_security_holds_active ON technician_security_holds \(technician_id, ledger\) WHERE state = 'HELD'/);
    expect(sql).not.toMatch(/system_configs|UPDATE|DELETE|DROP TABLE|DROP COLUMN/);
  });

  it('is released before the KYC preflight; the older hold release no longer refuses a database with live on', () => {
    const ci = read('.github/workflows/ci.yml');
    const release = ci.indexOf('technician-live-security-hold-dev-release.js');
    expect(release).toBeGreaterThan(ci.indexOf('technician-security-holds-dev-release.js'));
    expect(release).toBeLessThan(ci.indexOf('kyc-profile-review-dev-release.js'));
    expect(ci).toContain('TECHNICIAN_LIVE_SECURITY_HOLD_DEV_RELEASE=1');
    expect(read('test/app.e2e-spec.ts')).toContain("'TechnicianLiveSecurityHold1799200000010'");
    expect(read('src/database/technician-security-holds-dev-release.ts')).not.toContain('cooperation_reserve_live');
  });
});

describe('UAT25 DEV activation', () => {
  const seeded = (): Record<string, string> => ({
    'booking_guarantee.enabled': 'false', 'booking_guarantee.cohort': 'high_risk', 'booking_guarantee.amount_vnd': '50000',
    'booking_guarantee.technician_share_bps': '9000', 'invitation_contact.enabled': 'false', 'technician.cooperation_exit_enabled': 'off',
    'technician.cooperation_reserve_live': 'off', 'technician.cooperation_reserve_sandbox': 'off', 'wallet.technician_cooperation_security_reserve_vnd': '0',
  });
  function database(config: Record<string, string>) {
    const audits: unknown[][] = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
      if (sql.startsWith('SELECT 1 FROM audit_logs')) return audits.length ? [{}] : [];
      if (sql.startsWith('INSERT INTO audit_logs') || sql.includes('INSERT INTO audit_logs')) { audits.push(params); return []; }
      if (sql.startsWith('UPDATE system_configs')) { config[params[0] as string] = params[1] as string; return []; }
      if (sql.includes('FROM system_configs')) {
        return (params[0] as string[]).filter((key) => key in config).map((key) => ({ key, value: config[key], updatedAt: null }));
      }
      return [];
    });
    return { config, audits, query };
  }

  it('sets every key in the format its reader expects, audits before and after, and runs once', async () => {
    const db = database(seeded());
    const { applied, values } = await applyUat25Activation(db as never);
    expect(applied).toBe(true);
    expect(values).toEqual({ ...UAT25_ACTIVATION_VALUES, 'booking_guarantee.technician_share_bps': '9000' });
    // PO 26/12/2026: the retired exit reserve is left as it was.
    expect(db.config).toMatchObject({ 'technician.cooperation_reserve_live': 'off', 'wallet.technician_cooperation_security_reserve_vnd': '0' });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0][0]).toBe(UAT25_ACTIVATION_ACTION);
    db.config['booking_guarantee.enabled'] = 'false'; // an admin switches it off afterwards
    await expect(applyUat25Activation(db as never)).resolves.toMatchObject({ applied: false, values: { 'booking_guarantee.enabled': 'false' } });
    expect(db.config['booking_guarantee.enabled']).toBe('false');
  });

  it('never switches the retired exit reserve on', async () => {
    const db = database(seeded());
    await applyUat25Activation(db as never);
    expect(db.config['technician.cooperation_reserve_live']).toBe('off');
    expect(UAT25_ACTIVATION_VALUES).not.toHaveProperty('technician.cooperation_reserve_live');
  });

  it('refuses when a key is absent or the guarantee would stay off, and writes no marker', async () => {
    const absent = seeded();
    delete absent['invitation_contact.enabled'];
    const first = database(absent);
    await expect(applyUat25Activation(first as never)).rejects.toThrow('missing config keys invitation_contact.enabled');
    expect(first.config).toEqual(absent);
    const second = database({ ...seeded(), 'booking_guarantee.technician_share_bps': '-1' });
    await expect(applyUat25Activation(second as never)).rejects.toThrow('readback failed');
    expect([...first.audits, ...second.audits]).toEqual([]);
  });

  it('never touches the inspection fee or custody, and runs in the DEV deploy only, after the new container is up', () => {
    expect(Object.keys(UAT25_ACTIVATION_VALUES).filter((key) => /inspection|custody|payment/.test(key))).toEqual([]);
    const ci = read('.github/workflows/ci.yml');
    expect(ci.match(/UAT25_DEV_ACTIVATION=1/g)).toHaveLength(1);
    expect(ci.indexOf('uat25-activation-dev-release.js')).toBeGreaterThan(ci.indexOf('up -d --no-build backend'));
    expect(read('src/database/uat25-activation-dev-release.ts')).toContain("process.env.UAT25_DEV_ACTIVATION !== '1'");
  });
});
