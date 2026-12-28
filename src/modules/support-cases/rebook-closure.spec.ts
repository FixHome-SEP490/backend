import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { assertGenericRebookClosureAllowed, rebookClosureOutcome } from './rebook-closure';
import { canCloseAdminIncident } from './admin-closure';
import type { SupportCase } from './entities/support-case.entity';
import { Role, SupportCaseStatus } from '../../shared/enums';
import { mineProgress } from './mine-progress';
import type { RebookConsentState } from './rebook-consent';

describe('consent closure boundaries', () => {
  it('never concludes not-rebooked after consent, whether a new order is linked or not', () => {
    expect(rebookClosureOutcome('PENDING', null)).toBeNull();
    expect(rebookClosureOutcome('ACCEPTED', null)).toBeNull();
    expect(rebookClosureOutcome('ACCEPTED', 'new-order')).toBe('REBOOKED');
    expect(rebookClosureOutcome('DECLINED', null)).toBe('NOT_REBOOKED');
    expect(rebookClosureOutcome('DECLINED', 'new-order')).toBeNull();
  });

  it('blocks generic closure while any pending or accepted consent remains', async () => {
    const count = vi.fn().mockResolvedValue(1);
    const manager = { count } as unknown as EntityManager;
    await expect(assertGenericRebookClosureAllowed(manager, 'case')).rejects.toThrow();
    count.mockResolvedValue(0);
    await expect(assertGenericRebookClosureAllowed(manager, 'case')).resolves.toBeUndefined();
  });

  it('retains the terminal new-order step for the customer, never the old technician', () => {
    const item = { id: 'case', status: SupportCaseStatus.RESOLVED } as SupportCase;
    const consent = { status: 'ACCEPTED', rebooked: true, rebookServiceOrderId: 'new-order' } as RebookConsentState;
    expect(mineProgress(item, Role.CUSTOMER, false, consent)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_NEW_ORDER' });
    expect(mineProgress(item, Role.TECHNICIAN, false, consent)).toEqual({ waitingOn: 'none', nextStep: 'VIEW_RESULT' });
  });

  it('only enables public Admin-result closure for the owner after explicit hold release', () => {
    const item = { status: SupportCaseStatus.IN_REVIEW, resolutionCode: 'admin_responded',
      assignedManagerId: 'owner', reasonClass: 'technician_skill_gap', holdCompletion: false } as SupportCase;
    expect(canCloseAdminIncident(item, 'owner')).toBe(true);
    expect(canCloseAdminIncident(item, 'other')).toBe(false);
    expect(canCloseAdminIncident({ ...item, holdCompletion: true }, 'owner')).toBe(false);
    expect(canCloseAdminIncident({ ...item, resolutionCode: 'escalate_admin' }, 'owner')).toBe(false);
  });
});
