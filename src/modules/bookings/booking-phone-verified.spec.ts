import { describe, expect, it } from 'vitest';
import { BookingsService } from './bookings.service';

const make = (isPhoneVerified: boolean, flag: number) =>
  Object.assign(Object.create(BookingsService.prototype), {
    configService: { getInt: async () => flag },
    userRepo: { findOneBy: async () => ({ id: 'c', isPhoneVerified }) },
  }) as BookingsService;
const dto = { serviceId: 's', addressId: 'a', description: 'x', mode: 'scheduled', date: '2030-10-15', slot: 'morning' } as never;

describe('auth.require_phone_verified', () => {
  it('blocks an unverified customer when the key is on', async () => {
    await expect(make(false, 1).create(dto, { id: 'c', role: 'customer' })).rejects.toMatchObject({ response: expect.anything() });
    await expect(make(false, 1).create(dto, { id: 'c', role: 'customer' })).rejects.toThrow(/xác thực số điện thoại/);
  });
});
