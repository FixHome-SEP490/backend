import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { WarrantyLineFindingDto } from './warranty-claim.dto';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const bad = (o: object) => validateSync(plainToInstance(WarrantyLineFindingDto, { kind: 'part', id: ID, reason: 'Tụ bị phồng rõ rệt', evidenceRefs: ['a'], ...o })).map(e => e.property);

describe('WarrantyLineFindingDto', () => {
  it('needs a reason of 10+ characters and 1 to 3 photos', () => {
    expect(bad({})).toEqual([]);
    expect(bad({ reason: 'ngắn' })).toContain('reason');
    expect(bad({ evidenceRefs: [] })).toContain('evidenceRefs');
    expect(bad({ evidenceRefs: ['a', 'b', 'c', 'd'] })).toContain('evidenceRefs');
    expect(bad({ kind: 'invoice' })).toContain('kind');
  });
});
