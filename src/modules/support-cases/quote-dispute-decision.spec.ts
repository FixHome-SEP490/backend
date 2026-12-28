import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { EntityManager } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { SupportCaseStatus } from '../../shared/enums';
import { allowedDecisions, assertNoGuaranteeDecisionPending, QuoteDisputeDecisionDto } from './quote-dispute-decision';

/** Contract 09B section 4: what a manager may conclude, from the state of the dispute, the quotation, the order and the guarantee. */
describe('quote dispute decisions', () => {
  const allowed = (values: { caseStatus?: SupportCaseStatus; dispute?: string | null; quote?: string; order?: string; guarantee?: { status: string; supportCaseId: string | null } | null; stopped?: boolean }) =>
    allowedDecisions({ id: 's1', status: values.caseStatus ?? SupportCaseStatus.IN_REVIEW }, {
      dispute: values.dispute === null ? null : { status: values.dispute ?? 'OPEN' }, quote: values.dispute === null ? null : { status: values.quote ?? 'sent' },
      order: { status: values.order ?? 'en_route' }, booking: {}, guarantee: values.guarantee ?? null, stopped: values.stopped ?? false } as never);

  it('before the customer decides, another quotation may be asked for; after that, not', () => {
    expect(allowed({})).toEqual(['REASONABLE', 'UNREASONABLE', 'REQUEST_REVISION']);
    expect(allowed({ quote: 'rejected', order: 'cancelled' })).toEqual(['REASONABLE', 'UNREASONABLE']);
    expect(allowed({ quote: 'superseded', order: 'cancelled' })).toEqual(['REASONABLE', 'UNREASONABLE']);
  });

  it('an order stopped at the customer\'s home gets no new quotation', () => {
    expect(allowed({ stopped: true })).toEqual(['REASONABLE', 'UNREASONABLE']);
  });

  it('a cancel after departure is released or kept, only in the case that reviews it', () => {
    expect(allowed({ dispute: null, guarantee: { status: 'REVIEW_PENDING', supportCaseId: 's1' } })).toEqual(['RELEASE', 'RETAIN']);
    expect(allowed({ dispute: null, guarantee: { status: 'REVIEW_PENDING', supportCaseId: 's2' } })).toEqual([]);
    expect(allowed({ dispute: null, guarantee: { status: 'HELD', supportCaseId: null } })).toEqual([]);
    expect(allowed({ dispute: null })).toEqual([]);
  });

  it('nothing is left to conclude once the dispute or the case has ended', () => {
    expect(allowed({ dispute: 'REASONABLE' })).toEqual([]);
    for (const caseStatus of [SupportCaseStatus.RESOLVED, SupportCaseStatus.REJECTED]) expect(allowed({ caseStatus })).toEqual([]);
  });

  it('the generic conclusion is refused while either still waits', async () => {
    const counting = (guarantees: number, disputes: number) => {
      const answers = [guarantees, disputes];
      return { count: async () => answers.shift() } as unknown as EntityManager;
    };
    await expect(assertNoGuaranteeDecisionPending(counting(1, 0), 's1')).rejects.toMatchObject({ status: 409, response: { code: 'GUARANTEE_DECISION_REQUIRED' } });
    await expect(assertNoGuaranteeDecisionPending(counting(0, 1), 's1')).rejects.toMatchObject({ response: { code: 'GUARANTEE_DECISION_REQUIRED' } });
    await expect(assertNoGuaranteeDecisionPending(counting(0, 0), 's1')).resolves.toBeUndefined();
  });

  it('the command needs an id, a known decision and a reason both sides can read', async () => {
    const errors = async (body: object) => (await validate(plainToInstance(QuoteDisputeDecisionDto, body))).map(e => e.property);
    const body = { requestId: '7b1f1f5e-6f0a-4c53-9a35-0c5f3f5f8a11', decision: 'REASONABLE', reason: 'Giá đúng bảng giá chung' };
    expect(await errors(body)).toEqual([]);
    expect(await errors({ ...body, decision: 'KEEP', reason: '  ngắn  ', requestId: '1' })).toEqual(expect.arrayContaining(['decision', 'reason', 'requestId']));
  });
});
