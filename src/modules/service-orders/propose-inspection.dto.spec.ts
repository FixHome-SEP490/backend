import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ProposeWarrantyInspectionDto } from './dto/warranty-claim.dto';

const LINE = '11111111-1111-4111-8111-111111111111';
const check = (body: object) => validate(plainToInstance(ProposeWarrantyInspectionDto, body));

describe('propose inspection payload', () => {
  it('accepts a part fault without photo links: field-proof visits use private photos', async () => {
    expect(await check({ result: 'covered_part', findings: 'Lỗi linh kiện bạc đạn', faultyInvoiceItemIds: [LINE] })).toEqual([]);
  });

  it('accepts not covered without photo links too (the service decides whether links are needed)', async () => {
    expect(await check({ result: 'not_covered', notCoveredReasonCode: 'other_component', findings: 'Không thuộc phạm vi bảo hành' })).toEqual([]);
  });

  it('still checks the links when they are sent', async () => {
    expect(await check({ result: 'covered_workmanship', findings: 'Lỗi do công sửa chữa', evidenceRefs: 'not-an-array' })).not.toEqual([]);
  });
});
