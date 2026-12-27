import { Role, SupportCaseType } from '../../../shared/enums';
import type { SupportCase } from '../entities/support-case.entity';
import type { SupportChatChannel, SupportChatSenderRole } from '../entities/support-case-message.entity';
import { isFinalCase } from '../public-case-text';

export const SUPPORT_CHAT_CHANNELS: readonly SupportChatChannel[] = ['customer', 'technician'];
export const SUPPORT_CHAT_MAX_LENGTH = 2000;
export const SUPPORT_CHAT_PREVIEW_LENGTH = 120;

/** SM-04: stored as the text of a photo message, so every preview and any older app shows words instead of nothing. */
export const SUPPORT_CHAT_IMAGE_TEXT = 'Đã gửi ảnh';

/** What a customer or technician sees instead of the manager behind a message. */
export const SUPPORT_CHAT_MANAGER_LABEL = 'FixHome';

// technician_replaced (SM R2 B01/B03) is added only; old clients treat an unknown reason as plain read-only.
export type SupportChatReadOnlyReason = 'case_closed' | 'technician_replaced' | 'unclaimed' | 'not_your_case' | 'admin_read_only';

export interface SupportChatViewer {
  id: string;
  role: string;
  /** Service manager or admin: reads every thread of the case. */
  staff: boolean;
}

type CaseFacts = Pick<SupportCase, 'status' | 'caseType' | 'customerId' | 'technicianId' | 'assignedManagerId'>;

export function isSupportChatStaff(role: string): boolean {
  return role === Role.SERVICE_MANAGER || role === Role.ADMIN;
}

export function isSupportChatChannel(value: unknown): value is SupportChatChannel {
  return value === 'customer' || value === 'technician';
}

/**
 * Threads a case has. A technician-delay case is hidden from both parties (GET mine), so it has none.
 * The technician thread belongs to the case's technicianId, which is written when the case is created and
 * never updated afterwards: a replaced technician keeps reading the old (closed) case, the new one never sees it.
 */
export function supportChatChannels(supportCase: CaseFacts): SupportChatChannel[] {
  if (supportCase.caseType === SupportCaseType.TECHNICIAN_DELAY) return [];
  const channels: SupportChatChannel[] = [];
  if (supportCase.customerId) channels.push('customer');
  if (supportCase.technicianId) channels.push('technician');
  return channels;
}

/** The one customer or technician on a thread. */
export function supportChatParty(supportCase: CaseFacts, channel: SupportChatChannel): string | null {
  return (channel === 'customer' ? supportCase.customerId : supportCase.technicianId) ?? null;
}

/** The thread a customer or technician may use on their own case, or null when the case is not theirs. */
export function partyChannelFor(supportCase: CaseFacts, viewer: SupportChatViewer): SupportChatChannel | null {
  const channel: SupportChatChannel | null =
    viewer.role === Role.CUSTOMER ? 'customer' : viewer.role === Role.TECHNICIAN ? 'technician' : null;
  if (!channel) return null;
  if (supportChatParty(supportCase, channel) !== viewer.id) return null;
  return supportChatChannels(supportCase).includes(channel) ? channel : null;
}

/** Why this viewer may read but not write, or null when they may write. Closing always wins. */
export function supportChatReadOnlyReason(
  supportCase: CaseFacts, viewer: SupportChatViewer, channel?: SupportChatChannel, technicianReplaced = false,
): SupportChatReadOnlyReason | null {
  if (isFinalCase(supportCase)) return 'case_closed';
  // Since the customer agreed to stop the order, the old technician's thread is history, for them and for FixHome.
  if (channel === 'technician' && technicianReplaced) return 'technician_replaced';
  if (!viewer.staff) return null;
  if (viewer.role === Role.ADMIN) return 'admin_read_only';
  if (!supportCase.assignedManagerId) return 'unclaimed';
  if (supportCase.assignedManagerId !== viewer.id) return 'not_your_case';
  return null;
}

export function senderRoleOf(viewer: SupportChatViewer): SupportChatSenderRole {
  if (viewer.staff) return 'manager';
  return viewer.role === Role.TECHNICIAN ? 'technician' : 'customer';
}
