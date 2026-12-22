import { describe, expect, it } from 'vitest';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateAdditionalCostDto } from './quotation.dto';

// PO 21/12/2026: a customer's missing-parts report is answered with an extra that carries parts only.
const part = { name: 'Tụ khởi động', quantity: 1, source: 'customer_supplied' };

describe('CreateAdditionalCostDto', () => {
  it('accepts no labour rows (the service still demands one for a quotation or a parts-less extra)', async () => {
    const dto = plainToInstance(CreateAdditionalCostDto, { reason: 'Khách báo thiếu', items: [], partDeclarations: [part] });
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    expect(errors.filter(e => e.property === 'items')).toEqual([]);
  });
});
