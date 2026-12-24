export enum WalletTransactionType {
  TOP_UP = 'TOP_UP',
  WITHDRAW = 'WITHDRAW',
  /** Money returned to the wallet because a withdrawal payout failed. */
  WITHDRAW_REFUND = 'WITHDRAW_REFUND',
  ONLINE_EARNING = 'ONLINE_EARNING',
  PLATFORM_FEE = 'PLATFORM_FEE',
  ADJUSTMENT = 'ADJUSTMENT',
  /** The technician's share of a booking guarantee a service manager decided to keep (PO 24/12/2026). */
  GUARANTEE_COMPENSATION = 'guarantee_compensation',
}
