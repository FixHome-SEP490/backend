import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Role } from '../../shared/enums';
import type { WithdrawalRequest } from './entities';
import { ServiceManagerWalletController } from './service-manager-wallet.controller';
import { WalletService } from './wallet.service';

const PHONE = '0901112233', EMAIL = 'tho@example.test';
const technician = { id: 'tech-1', fullName: 'Thợ A', phoneNumber: PHONE, email: EMAIL, avatarUrl: null };
const withdrawal = { id: 'wd-1', walletId: 'w-1', technicianId: 'tech-1', amount: 50000, bankName: 'Vietcombank', bankAccountNumber: '0123456789',
  bankAccountName: 'THO A', status: 'SUCCESS', technician } as unknown as WithdrawalRequest;

function setup() {
  const where: { sql: string; params: Record<string, unknown> }[] = [];
  const qb: Record<string, any> = {};
  for (const method of ['leftJoinAndSelect', 'where', 'orderBy', 'skip', 'take']) qb[method] = vi.fn(() => qb);
  qb.andWhere = vi.fn((sql: string, params: Record<string, unknown>) => { where.push({ sql, params }); return qb; });
  qb.getManyAndCount = vi.fn(async () => [[{ id: 'w-1', technicianId: 'tech-1', balance: 1000, technician }], 1]);
  const service = Object.create(WalletService.prototype) as WalletService;
  Object.assign(service, { walletRepo: { createQueryBuilder: () => qb, manager: { find: async () => [] } }, getMinimumBalance: async () => 0,
    listWithdrawals: vi.fn(async () => ({ data: [withdrawal], total: 1 })) });
  const controller = new ServiceManagerWalletController(service, { reconcile: vi.fn(async () => withdrawal) } as never, {} as never);
  return { controller, where };
}

// D4 (DECISIONS_R4): a manager follows technicians' money without their full phone and email.
describe('D4 technician contact on the wallet and withdrawal lists', () => {
  it('a manager gets the masks under the same field names, on the lists and on a reconcile; bank details stay', async () => {
    const { controller } = setup();
    for (const role of [Role.SERVICE_MANAGER, undefined as never]) {
      const wallets = await controller.listWallets({}, role), withdrawals = await controller.listWithdrawals({}, role), one = await controller.reconcileWithdrawal('wd-1', role);
      for (const row of [wallets.data[0], withdrawals.data[0], one]) {
        expect(row.technician).toMatchObject({ id: 'tech-1', fullName: 'Thợ A', phoneNumber: '090••••233', email: 't***@example.test' });
        expect(JSON.stringify(row)).not.toMatch(new RegExp(`${PHONE}|${EMAIL}`));
      }
      expect(withdrawals.data[0]).toMatchObject({ bankName: 'Vietcombank', bankAccountName: 'THO A', bankAccountNumber: '••••6789' });
    }
  });

  it('an admin still gets them in full', async () => {
    const { controller } = setup();
    for (const row of [(await controller.listWallets({}, Role.ADMIN)).data[0], (await controller.listWithdrawals({}, Role.ADMIN)).data[0],
      await controller.reconcileWithdrawal('wd-1', Role.ADMIN)]) {
      expect(row.technician).toMatchObject({ phoneNumber: PHONE, email: EMAIL });
    }
  });

  it('a manager searches by name only, a whole number included; an admin by name, phone and email', async () => {
    for (const search of [PHONE, '1112', EMAIL]) {
      const manager = setup(), admin = setup();
      await manager.controller.listWallets({ search }, Role.SERVICE_MANAGER);
      await admin.controller.listWallets({ search }, Role.ADMIN);
      expect(manager.where).toHaveLength(1);
      expect(manager.where[0].sql).toContain('u.fullName');
      expect(manager.where[0].sql).not.toMatch(/phone|email/i);
      expect(admin.where[0].sql).toMatch(/u\.fullName[\s\S]*u\.phoneNumber[\s\S]*u\.email/);
    }
  });
});
