import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { WarrantyClaimsTechnicianService } from './warranty-claims-technician.service';
import { PartSealStatus } from '../../shared/enums';

const A = '11111111-1111-4111-8111-111111111111';
const B_ = '22222222-2222-4222-8222-222222222222';

const make = (installed: unknown[]) => {
  const service = Object.create(WarrantyClaimsTechnicianService.prototype) as any;
  service.claimRepo = { manager: { find: vi.fn(async () => installed) } };
  return (checks?: unknown[]) => service.partChecksOf('order', { partChecks: checks });
};
const check = (declarationId: string, sealStatus: PartSealStatus, observedSerial?: string) => ({ declarationId, sealStatus, observedSerial, photoRef: 'ref' });

describe('warranty part checks', () => {
  it('needs nothing when no part was installed, and refuses checks for parts that were not', async () => {
    const run = make([]);
    await expect(run()).resolves.toBeNull();
    await expect(run([check(A, PartSealStatus.INTACT)])).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
  });

  it('needs a check for every installed part, no more and no repeats', async () => {
    const run = make([{ id: A, serial: 'SN-1', noSerial: false }, { id: B_, serial: null, noSerial: true }]);
    await expect(run()).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    await expect(run([check(A, PartSealStatus.INTACT, 'SN-1')])).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    await expect(run([check(A, PartSealStatus.INTACT, 'SN-1'), check(A, PartSealStatus.INTACT, 'SN-1')])).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    await expect(run([check(A, PartSealStatus.INTACT, 'SN-1'), check('33333333-3333-4333-8333-333333333333', PartSealStatus.INTACT)])).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
  });

  it('compares the serial seen with the one recorded and keeps the seal state', async () => {
    const run = make([{ id: A, serial: 'SN-1', noSerial: false }, { id: B_, serial: null, noSerial: true }]);
    await expect(run([check(A, PartSealStatus.BROKEN, ' sn-2 '), check(B_, PartSealStatus.INTACT)])).resolves.toEqual([
      { declarationId: A, sealStatus: 'broken', observedSerial: 'sn-2', serialMatches: false, photoRef: 'ref' },
      { declarationId: B_, sealStatus: 'intact', observedSerial: null, serialMatches: null, photoRef: 'ref' },
    ]);
  });
});
