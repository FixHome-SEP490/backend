import { describe, expect, it, vi } from 'vitest';
import { ReviewsService } from './reviews.service';
import { TechnicianProfile } from '../technicians/entities/technician-profile.entity';
import { Review } from './entities/review.entity';

vi.mock('../service-orders/order-access', () => ({ authorizeOrder: vi.fn().mockResolvedValue({ status: 'completed' }) }));

function fixture() {
  const reviews: Review[] = [];
  const profile = { averageRating: 0, ratingCount: 0 };
  const manager = {
    findOne: vi.fn(async (entity) => entity === TechnicianProfile ? profile : null),
    findOneBy: vi.fn(async (_entity, where) => reviews.find((r) => r.serviceOrderId === where.serviceOrderId) ?? null),
    create: vi.fn((_entity, data) => ({ id: `r-${reviews.length}`, ...data })),
    save: vi.fn(async (value) => { if ('serviceOrderId' in value) reviews.push(value); return value; }),
    find: vi.fn(async () => reviews),
  };
  let queue = Promise.resolve<unknown>(undefined);
  const source = { transaction: (work: (m: typeof manager) => unknown) => {
    const result = queue.then(() => work(manager)); queue = result.catch(() => undefined); return result;
  } };
  const service = new ReviewsService(
    { findOneBy: vi.fn(async ({ serviceOrderId }) => reviews.find((r) => r.serviceOrderId === serviceOrderId) ?? null) } as never,
    { findOneBy: vi.fn(async ({ id }) => ({ id, bookingId: id, status: 'completed' })) } as never,
    { findOneBy: vi.fn(async () => ({ customerId: 'customer' })) } as never,
    { findOne: vi.fn(async () => ({ technicianId: 'technician' })) } as never,
    {} as never, source as never, { logWithManager: vi.fn() } as never, { createNotification: vi.fn() } as never,
  );
  const submit = (id: string, rating: number) => service.createReview(id, { rating }, { id: 'customer', role: 'customer' });
  return { submit, reviews, profile, manager };
}

describe('real reviews never include initial presentation stars', () => {
  it('calculates 4 then 4.5 then 4 without an artificial review', async () => {
    const f = fixture();
    await f.submit('one', 4);
    expect(f.profile).toEqual({ averageRating: 4, ratingCount: 1 });
    await f.submit('two', 5);
    expect(f.profile).toEqual({ averageRating: 4.5, ratingCount: 2 });
    await f.submit('three', 3);
    expect(f.profile).toEqual({ averageRating: 4, ratingCount: 3 });
    expect(f.reviews).toHaveLength(3);
  });
  it('serializes the existing rating lock and refuses duplicate reviews', async () => {
    const f = fixture();
    const outcomes = await Promise.allSettled([f.submit('one', 4), f.submit('one', 4), f.submit('two', 5)]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(f.profile).toEqual({ averageRating: 4.5, ratingCount: 2 });
    expect(f.manager.findOne).toHaveBeenCalledWith(TechnicianProfile, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    expect(f.manager.find).toHaveBeenCalledWith(Review, { where: { technicianId: 'technician' } });
  });
});
