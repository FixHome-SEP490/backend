import { NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCodes } from '../../shared/constants';
import { WalletTransactionType } from '../../shared/enums';
import { Wallet } from './entities/wallet.entity';
import { WalletTransaction } from './entities/wallet-transaction.entity';

export interface WalletEntry {
  walletId: string;
  type: WalletTransactionType;
  amount: number;
  referenceType?: string | null;
  referenceId?: string | null;
  idempotencyKey: string;
  description?: string | null;
  allowNegative?: boolean;
  /** ADJUSTMENT only: take the amount off instead of adding it. */
  debit?: boolean;
}

/**
 * Posts one entry on a technician wallet inside the caller's transaction: idempotency check, row lock, new balance,
 * immutable ledger row. WalletService.mutateBalance is this plus its notices; code with only a transaction at hand
 * (booking guarantees, settled by many ending paths) calls it directly. `duplicate` means nothing was written.
 */
export async function postWalletEntry(manager: EntityManager, entry: WalletEntry): Promise<{
  wallet: Wallet; transaction: WalletTransaction; duplicate: boolean; balanceBefore: number; balanceAfter: number;
}> {
  const { type, amount } = entry;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Giao dịch ví yêu cầu số tiền nguyên dương hợp lệ');
  }
  const walletRepo = manager.getRepository(Wallet);
  const txRepo = manager.getRepository(WalletTransaction);

  // 1. Check idempotency
  const existingTx = await txRepo.findOne({ where: { idempotencyKey: entry.idempotencyKey } });
  if (existingTx) {
    const wallet = await walletRepo.findOneByOrFail({ id: entry.walletId });
    return { wallet, transaction: existingTx, duplicate: true, balanceBefore: Number(wallet.balance), balanceAfter: Number(wallet.balance) };
  }

  // 2. Lock wallet row exclusively
  const wallet = await walletRepo.findOne({ where: { id: entry.walletId }, lock: { mode: 'pessimistic_write' } });
  if (!wallet) throw new NotFoundException('Ví không tồn tại');

  const balanceBefore = Number(wallet.balance);
  let balanceAfter = balanceBefore;
  switch (type) {
    case WalletTransactionType.TOP_UP:
    case WalletTransactionType.ONLINE_EARNING:
    case WalletTransactionType.WITHDRAW_REFUND:
    case WalletTransactionType.GUARANTEE_COMPENSATION:
      balanceAfter = balanceBefore + amount;
      break;
    case WalletTransactionType.WITHDRAW:
    case WalletTransactionType.PLATFORM_FEE:
      balanceAfter = balanceBefore - amount;
      break;
    case WalletTransactionType.ADJUSTMENT:
      // The amount is always positive; the direction shows in balanceBefore/After.
      balanceAfter = entry.debit ? balanceBefore - amount : balanceBefore + amount;
      break;
    default:
      throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Loại giao dịch ví không được hỗ trợ');
  }
  if (!entry.allowNegative && balanceAfter < 0) {
    throw new BusinessException(ErrorCodes.VALIDATION_FAILED, 'Số dư ví không đủ để thực hiện giao dịch này');
  }

  wallet.balance = balanceAfter;
  const updatedWallet = await walletRepo.save(wallet);
  const transaction = await txRepo.save(txRepo.create({
    walletId: wallet.id,
    type,
    amount,
    balanceBefore,
    balanceAfter,
    referenceType: entry.referenceType ?? null,
    referenceId: entry.referenceId ?? null,
    idempotencyKey: entry.idempotencyKey,
    description: entry.description ?? null,
  }));
  return { wallet: updatedWallet, transaction, duplicate: false, balanceBefore, balanceAfter };
}

/** Credits a technician's wallet, opening it when this is their first entry. A credit may leave an old debt below zero. */
export async function creditTechnician(manager: EntityManager, technicianId: string, entry: Omit<WalletEntry, 'walletId' | 'allowNegative' | 'debit'>) {
  await manager.query('INSERT INTO wallets (technician_id, balance) VALUES ($1, 0) ON CONFLICT (technician_id) DO NOTHING', [technicianId]);
  const wallet = await manager.getRepository(Wallet).findOneOrFail({ where: { technicianId } });
  return postWalletEntry(manager, { ...entry, walletId: wallet.id, allowNegative: true });
}
