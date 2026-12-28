import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { PartDeclarationInputDto } from './quotation.dto';

const errs = (o: object) => validateSync(plainToInstance(PartDeclarationInputDto, { name: 'Tụ', quantity: 1, ...o })).flatMap(e => Object.keys(e.constraints ?? {}).map(() => e.property));

describe('PartDeclarationInputDto.warrantyDays', () => {
  it('is required for a part the technician buys, 0 allowed', () => {
    expect(errs({ source: 'technician_bought', referencePriceVnd: 1 })).toContain('warrantyDays');
    expect(errs({ source: 'technician_bought', referencePriceVnd: 1, warrantyDays: 0 })).toEqual([]);
    expect(errs({ source: 'technician_bought', referencePriceVnd: 1, warrantyDays: 3651 })).toContain('warrantyDays');
  });
  it('is not asked for a customer-supplied part', () => {
    expect(errs({ source: 'customer_supplied' })).toEqual([]);
  });
});
