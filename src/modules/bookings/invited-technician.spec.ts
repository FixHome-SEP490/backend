import { describe, expect, it, vi } from 'vitest';
import { InvitationStatus } from '../../shared/enums';
import { toBookingInvitationResponse } from './booking-privacy.dto';
import { withInvitedTechnicians } from './invited-technician';

const invitation = (technicianId: string, status = InvitationStatus.PENDING) => ({ id: `i-${technicianId}`, bookingId: 'b', technicianId, priorityOrder: 1, status }) as never;

describe('FH-08 invited technician in the customer booking', () => {
  it('reads every technician of the booking once and shows only what the candidate list already did', async () => {
    const manager = { query: vi.fn(async (_sql: string, _params: unknown[]) => [
      { id: 't1', fullName: 'Thợ Một', avatarUrl: null, averageRating: '4.5', ratingCount: 2, trades: ['Điện lạnh'] },
      { id: 't2', fullName: 'Thợ Hai', avatarUrl: 'https://x/a.png', averageRating: '0', ratingCount: 0, trades: null },
    ] as any) };
    const rows = (await withInvitedTechnicians(manager, [invitation('t1'), invitation('t2', InvitationStatus.STANDBY), invitation('gone')])).map(toBookingInvitationResponse);
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect(manager.query.mock.calls[0][0]).not.toMatch(/phone|email|address/i);
    expect(rows[0]).toMatchObject({ technicianId: 't1', status: InvitationStatus.PENDING,
      technician: { id: 't1', fullName: 'Thợ Một', avatarUrl: null, ratingAverage: 4.5, ratingCount: 2, trades: ['Điện lạnh'] } });
    expect(rows[1].technician).toEqual({ id: 't2', fullName: 'Thợ Hai', avatarUrl: 'https://x/a.png', ratingAverage: null, ratingCount: 0, trades: [] });
    expect(rows[2].technician).toBeNull();
  });

  it('reads nothing without invitations, and other readers keep the old shape', async () => {
    const manager = { query: vi.fn() };
    expect(await withInvitedTechnicians(manager, [])).toEqual([]);
    expect(manager.query).not.toHaveBeenCalled();
    expect(toBookingInvitationResponse(invitation('t1'))).not.toHaveProperty('technician');
  });
});
