import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ProposeWarrantyInspectionDto } from './dto/warranty-claim.dto';

const LINE = '11111111-1111-4111-8111-111111111111';
const check = (body: object) => validate(plainToInstance(ProposeWarrantyInspectionDto, body));

describe('propose inspection payload', () => {
  it('accepts a part fault with the faulty parts named (the service checks they belong to the order)', async () => {
    expect(await check({ result: 'covered_part', findings: 'Lỗi linh kiện bạc đạn', faultyPartIds: [LINE] })).toEqual([]);
  });

  it('refuses faulty part ids that are not ids', async () => {
    expect(await check({ result: 'covered_part', findings: 'Lỗi linh kiện bạc đạn', faultyPartIds: ['not-an-id'] })).not.toEqual([]);
  });

  it('accepts not covered without photo links too (the service decides whether links are needed)', async () => {
    expect(await check({ result: 'not_covered', notCoveredReasonCode: 'other_component', findings: 'Không thuộc phạm vi bảo hành' })).toEqual([]);
  });

  it('still checks the links when they are sent', async () => {
    expect(await check({ result: 'covered_workmanship', findings: 'Lỗi do công sửa chữa', evidenceRefs: 'not-an-array' })).not.toEqual([]);
  });
});
