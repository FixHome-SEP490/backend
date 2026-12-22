import { describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { AdminTechniciansService } from './admin-technicians.service';

function setup(profile: unknown) {
  const manager = { query: vi.fn(async (sql: string) => (sql.startsWith('SELECT') ? (profile ? [profile] : []) : [])) };
  const audit = { logWithManager: vi.fn() };
  const dataSource = { transaction: (work: (m: typeof manager) => unknown) => work(manager) };
  return { service: new AdminTechniciansService(dataSource as never, audit as never), manager, audit };
}

describe('AdminTechniciansService.clearJobBan', () => {
  it('clears the ban and audits who lifted it and what it was', async () => {
    const until = new Date('2030-01-01T00:00:00Z');
    const s = setup({ id: 'p1', until });
    await expect(s.service.clearJobBan('u1', { id: 'admin', role: 'admin' })).resolves.toEqual({ newJobBannedUntil: null });
    expect(s.manager.query).toHaveBeenCalledWith(expect.stringContaining('SET "new_job_banned_until" = NULL'), ['p1']);
    expect(s.audit.logWithManager).toHaveBeenCalledWith(s.manager, expect.objectContaining({ action: 'TECHNICIAN_JOB_BAN_CLEARED', actorUserId: 'admin', before: { newJobBannedUntil: until } }));
  });
  it('404s for a user without a technician profile', async () => {
    await expect(setup(null).service.clearJobBan('u1', { id: 'admin', role: 'admin' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
