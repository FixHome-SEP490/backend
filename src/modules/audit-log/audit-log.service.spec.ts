// src/modules/audit-log/audit-log.service.spec.ts
import 'reflect-metadata';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { AuditLogService } from './audit-log.service';
import { AuditLog } from './entities/audit-log.entity';

describe('AuditLogService', () => {
  let auditLogService: AuditLogService;
  let mockAuditRepo: any;

  const makeLog = (overrides: Partial<AuditLog> = {}): AuditLog =>
    ({
      id: 'log-uuid-1',
      actorUserId: 'actor-uuid',
      actorRole: 'admin',
      action: 'CONFIG_UPDATE',
      resourceType: 'system_config',
      resourceId: 'commission.rate_bps',
      before: { value: '1000' },
      after: { value: '900' },
      ip: null,
      userAgent: null,
      createdAt: new Date(),
      ...overrides,
    }) as AuditLog;

  beforeEach(() => {
    const logs = [makeLog(), makeLog({ id: 'log-uuid-2', action: 'CREATE', resourceType: 'service' })];
    mockAuditRepo = {
      insert: vi.fn().mockResolvedValue(undefined),
      createQueryBuilder: vi.fn().mockReturnValue({
        leftJoinAndMapOne: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        andWhere: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        offset: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        getManyAndCount: vi.fn().mockResolvedValue([logs, logs.length]),
      }),
      findOneBy: vi.fn().mockImplementation(({ id }: { id: string }) =>
        Promise.resolve(logs.find((l) => l.id === id) ?? null),
      ),
    };

    auditLogService = new AuditLogService(mockAuditRepo);
  });

  describe('log', () => {
    it('inserts an audit log entry', async () => {
      await auditLogService.log({
        actorUserId: 'user-1',
        actorRole: 'admin',
        action: 'CONFIG_UPDATE',
        resourceType: 'system_config',
        resourceId: 'commission.rate_bps',
        before: { value: '1000' },
        after: { value: '900' },
      });
      expect(mockAuditRepo.insert).toHaveBeenCalledTimes(1);
    });

    it('does not throw when insert fails (append-only resilience)', async () => {
      mockAuditRepo.insert.mockRejectedValue(new Error('DB error'));
      // Should not propagate the error
      await expect(
        auditLogService.log({
          actorUserId: 'u1',
          actorRole: 'admin',
          action: 'TEST',
          resourceType: 'test',
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('logWithManager', () => {
    const entry = {
      actorUserId: 'admin-uuid-1',
      actorRole: 'admin',
      action: 'KYC_VERIFICATION_APPROVED',
      resourceType: 'technician_verification',
      resourceId: 'verif-uuid-1',
    };

    it('inserts via the provided transaction manager', async () => {
      const manager = { insert: vi.fn().mockResolvedValue(undefined) };

      await auditLogService.logWithManager(manager as any, entry);

      expect(manager.insert).toHaveBeenCalledTimes(1);
    });

    it('stays fail-open when the manager insert fails', async () => {
      const manager = {
        insert: vi.fn().mockRejectedValue(new Error('DB error')),
      };

      await expect(
        auditLogService.logWithManager(manager as any, entry),
      ).resolves.toBeUndefined();
    });
  });

  describe('logWithManagerStrict', () => {
    const entry = {
      actorUserId: 'admin-uuid-1',
      actorRole: 'admin',
      action: 'KYC_VERIFICATION_APPROVED',
      resourceType: 'technician_verification',
      resourceId: 'verif-uuid-1',
    };

    it('inserts via the provided transaction manager', async () => {
      const manager = { insert: vi.fn().mockResolvedValue(undefined) };

      await auditLogService.logWithManagerStrict(manager as any, entry);

      expect(manager.insert).toHaveBeenCalledWith(
        AuditLog,
        expect.objectContaining({
          action: 'KYC_VERIFICATION_APPROVED',
          resourceType: 'technician_verification',
          resourceId: 'verif-uuid-1',
        }),
      );
    });

    it('rethrows when the manager insert fails so the transaction aborts', async () => {
      const manager = {
        insert: vi.fn().mockRejectedValue(new Error('audit insert failed')),
      };

      await expect(
        auditLogService.logWithManagerStrict(manager as any, entry),
      ).rejects.toThrow('audit insert failed');
    });
  });

  describe('findAll', () => {
    it('excludes private SM legacy observations from the admin audit query even when explicitly filtered', async () => {
      await auditLogService.findAll({ page: 1, limit: 10, action: 'SM_LEGACY_PARTS_MANUAL_REVIEW' });
      expect(mockAuditRepo.createQueryBuilder().andWhere).toHaveBeenCalledWith(
        'log.action <> :privateAction', { privateAction: 'SM_LEGACY_PARTS_MANUAL_REVIEW' },
      );
    });
    it('adds the actor name and email from one joined query, never the actor object itself', async () => {
      const qb = mockAuditRepo.createQueryBuilder();
      qb.getManyAndCount.mockResolvedValueOnce([[{ ...makeLog(), actor: { id: 'actor-uuid', fullName: 'Admin FixHome', email: 'admin@example.test' } }, { ...makeLog(), actorUserId: null, actor: null }], 2]);
      const result = await auditLogService.findAll({ page: 1, limit: 10 });
      expect(qb.select).toHaveBeenCalledWith(['log', 'actor.id', 'actor.fullName', 'actor.email']);
      expect(result.data[0]).toMatchObject({ actorName: 'Admin FixHome', actorEmail: 'admin@example.test' });
      expect(result.data[0]).not.toHaveProperty('actor');
      expect(result.data[1]).toMatchObject({ actorName: null, actorEmail: null });
    });
    it('returns paginated results', async () => {
      const result = await auditLogService.findAll({ page: 1, limit: 10 });
      expect(result.data).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it('applies resourceType filter', async () => {
      await auditLogService.findAll({ page: 1, limit: 10, resourceType: 'system_config' });
      expect(mockAuditRepo.createQueryBuilder().andWhere).toHaveBeenCalled();
    });

    it('applies actorUserId filter', async () => {
      await auditLogService.findAll({ page: 1, limit: 10, actorUserId: 'actor-uuid' });
      expect(mockAuditRepo.createQueryBuilder().andWhere).toHaveBeenCalled();
    });

    it('applies action filter', async () => {
      await auditLogService.findAll({ page: 1, limit: 10, action: 'CONFIG_UPDATE' });
      expect(mockAuditRepo.createQueryBuilder().andWhere).toHaveBeenCalled();
    });
  });

  describe('findById', () => {
    it('does not expose private SM observation notes/evidence to admin by a known audit ID', async () => {
      mockAuditRepo.findOneBy.mockResolvedValue(makeLog({ action: 'SM_LEGACY_PARTS_MANUAL_REVIEW',
        after: { event: { reason: 'private observation', evidenceReferenceId: 'private-reference' } } }));
      expect(await auditLogService.findById('log-uuid-1')).toBeNull();
    });
    it('returns log when found', async () => {
      const result = await auditLogService.findById('log-uuid-1');
      expect(result?.id).toBe('log-uuid-1');
    });

    it('returns null when not found', async () => {
      const result = await auditLogService.findById('nonexistent-uuid');
      expect(result).toBeNull();
    });
  });
});
