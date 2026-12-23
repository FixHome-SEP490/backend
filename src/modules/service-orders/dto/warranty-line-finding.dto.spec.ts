import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { WarrantyLineFindingDto } from './warranty-claim.dto';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const bad = (o: object) => validateSync(plainToInstance(WarrantyLineFindingDto, { kind: 'part', id: ID, reason: 'Tụ bị phồng rõ rệt', evidenceRefs: ['a'], ...o })).map(e => e.property);

describe('WarrantyLineFindingDto', () => {
  it('needs a reason of 10+ characters and at most 3 photos', () => {
    expect(bad({})).toEqual([]);
    expect(bad({ reason: 'ngắn' })).toContain('reason');
    expect(bad({ evidenceRefs: ['a', 'b', 'c', 'd'] })).toContain('evidenceRefs');
    expect(bad({ evidenceRefs: 'a' })).toContain('evidenceRefs');
    expect(bad({ evidenceRefs: [1] })).toContain('evidenceRefs');
    expect(bad({ kind: 'invoice' })).toContain('kind');
  });

  // PO 23/12/2026: photos are optional for a labour line. Whether a part has its 1 to 3 photos, and that every
  // photo sent is a real uploaded link, is decided by the service (lineFindingPhotos), where the line kind is known.
  it('takes a labour line without photos, absent or empty', () => {
    const labor = (o: object = {}) => validateSync(plainToInstance(WarrantyLineFindingDto, { kind: 'labor', id: ID, reason: 'Mối nối bị lỏng do lắp chưa chặt', ...o })).map(e => e.property);
    expect(labor()).toEqual([]);
    expect(labor({ evidenceRefs: [] })).toEqual([]);
    expect(labor({ evidenceRefs: ['a', 'b', 'c', 'd'] })).toContain('evidenceRefs');
  });
});
