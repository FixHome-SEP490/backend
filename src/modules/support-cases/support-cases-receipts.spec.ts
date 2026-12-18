import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { Role, SupportCaseType } from '../../shared/enums';
import type { OpenCaseFromOrderDto } from './dto';
import { SupportCasesService } from './support-cases.service';

const SM = { id: 'manager-1', role: Role.SERVICE_MANAGER };
const dto = { requestId: '22222222-2222-4222-8222-222222222222', serviceOrderId: '11111111-1111-4111-8111-111111111111',
  caseType: SupportCaseType.QUALITY, contactSource: 'customer_call', reason: 'Khách gọi báo máy vẫn chảy nước' } as OpenCaseFromOrderDto;

/** A02: the manager receipt returns the Console detail, so both permissions are checked in code before any write. */
function makeService(granted: string[]) {
  const transaction = vi.fn();
  const findOneBy = vi.fn(async () => null);
  const rbac = { hasPermission: vi.fn(async (_role: string, code: string) => granted.includes(code)) };
  const repository = { manager: { transaction, findOneBy } };
  const service = new SupportCasesService(repository as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { get: vi.fn(() => rbac) } as any);
  return { service, rbac, transaction, findOneBy };
}

describe('manager intake receipt permissions (A02)', () => {
  it('refuses before any read or write when the manager lacks the read or the write permission', async () => {
    for (const granted of [['support:resolve'], ['support:read_all'], []]) {
      const { service, transaction, findOneBy } = makeService(granted);
      await expect(service.openCaseFromOrder(dto, SM)).rejects.toBeInstanceOf(ForbiddenException);
      expect(transaction).not.toHaveBeenCalled();
      expect(findOneBy).not.toHaveBeenCalled();
    }
  });

  it('checks both permissions for the calling manager', async () => {
    const { service, rbac } = makeService(['support:resolve', 'support:read_all']);
    // Past the permission gate the intake runs; the fake order lookup answers nothing, so it stops at 404.
    await service.openCaseFromOrder(dto, SM).catch(() => undefined);
    expect(rbac.hasPermission).toHaveBeenCalledWith(Role.SERVICE_MANAGER, 'support:resolve', SM.id);
    expect(rbac.hasPermission).toHaveBeenCalledWith(Role.SERVICE_MANAGER, 'support:read_all', SM.id);
  });
});
