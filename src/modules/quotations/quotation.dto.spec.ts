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

describe('free text must carry letters or digits (bug 379)', () => {
  it('refuses an emoji-only reason or item description, accepts a real one', async () => {
    const bad = plainToInstance(CreateAdditionalCostDto, { reason: '😀😀', items: [], partDeclarations: [part] });
    expect((await validate(bad)).map(error => error.property)).toContain('reason');
    const good = plainToInstance(CreateAdditionalCostDto, { reason: 'Khách báo thiếu 😀', items: [], partDeclarations: [part] });
    expect((await validate(good)).map(error => error.property)).not.toContain('reason');
  });
});
