import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { BookingStatus, Role } from '../../shared/enums';
import { QUOTE_REJECTED_REASON } from '../finance/inspection-fee-terms';
import { CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS, CUSTOMER_RISK_EXCLUDED_FROM_STATUSES } from '../customer-risk/customer-risk-rules';
import { SUPPORT_REBOOK_CONSENT_REASON as REEXPORTED } from '../technician-assignment/close-for-rebook';
import { DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON, SYSTEM_CANCEL_REASONS } from './cancel-reasons';
import { ServiceOrdersService } from './service-orders.service';

// Stored cancellations keep the text they were written with. Changing a value leaves old rows unmatched by every
// rule that leaves them out (customer-risk, counts, Priority Boost): add a new value next to the old one instead.
describe('fixed cancellation reasons', () => {
  it('keep the values already stored in cancellations.reason', () => {
    expect(QUOTE_REJECTED_REASON).toBe('Official quotation rejected; no agreement');
    expect(DELAY_NOTICE_CANCEL_REASON).toBe('Khách hủy vì kỹ thuật viên báo trễ');
    expect(DELAY_NOTICE_VISIT_CANCEL_REASON).toBe('Khách hủy cả lượt vì kỹ thuật viên báo trễ');
    expect(SUPPORT_REBOOK_CONSENT_REASON).toBe('SUPPORT_REBOOK_CONSENT');
    expect(REEXPORTED).toBe(SUPPORT_REBOOK_CONSENT_REASON);
  });

  it('the writers use the constants, never a copy of the sentence', () => {
    const read = (path: string) => readFileSync(join(__dirname, path), 'utf8');
    const orders = read('service-orders.service.ts');
    expect(orders).toContain('reason: DELAY_NOTICE_CANCEL_REASON');
    expect(orders).toContain('reason: DELAY_NOTICE_VISIT_CANCEL_REASON');
    expect(orders).not.toContain(`'${DELAY_NOTICE_CANCEL_REASON}'`);
    expect(orders).not.toContain(`'${DELAY_NOTICE_VISIT_CANCEL_REASON}'`);
    expect(read('../quotations/quotations.service.ts')).toContain('QUOTE_REJECTED_REASON');
    expect(read('../technician-assignment/rebook-proposal.service.ts')).toContain('reason: SUPPORT_REBOOK_CONSENT_REASON');
  });

  it.each(['cancel', 'cancelVisit'] as const)('%s refuses them from a person: they would pass for a cancel that is not the customer\'s doing', async command => {
    const read = () => { throw new Error('nothing may be read'); };
    const service = Object.assign(Object.create(ServiceOrdersService.prototype), { dataSource: { get manager() { return read(); }, transaction: read } }) as ServiceOrdersService;
    expect(SYSTEM_CANCEL_REASONS).toEqual([DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON]);
    for (const reason of SYSTEM_CANCEL_REASONS) {
      await expect(service[command]('id-1', { reason: ` ${reason} ` }, { id: 'c1', role: Role.CUSTOMER })).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    }
  });

  it('customer-risk leaves out exactly these cancellations and closed bookings', () => {
    expect([...CUSTOMER_RISK_EXCLUDED_CANCEL_REASONS].sort()).toEqual([
      QUOTE_REJECTED_REASON, DELAY_NOTICE_CANCEL_REASON, DELAY_NOTICE_VISIT_CANCEL_REASON, SUPPORT_REBOOK_CONSENT_REASON,
    ].sort());
    expect(CUSTOMER_RISK_EXCLUDED_FROM_STATUSES).toEqual([BookingStatus.CLOSED]);
  });
});
