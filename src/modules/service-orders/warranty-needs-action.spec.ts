import { describe, expect, it } from 'vitest';
import { AccountStatus, WarrantyClaimStatus, WarrantyCustomerPrompt } from '../../shared/enums';
import {
  CLOSED_SQL,
  FOLLOWING_SQL,
  NEEDS_ACTION_REASON_SQL,
  NEEDS_ACTION_SINCE_SQL,
  NEEDS_ACTION_SQL,
  WARRANTY_NEEDS_ACTION_REASONS,
  WARRANTY_NEEDS_ACTION_RULES,
  WARRANTY_NEEDS_ACTION_SINCE_SUBMISSION,
  warrantyNeedsAction,
} from './warranty-needs-action';
import { FORMER_DECLINE_WAITING_SQL } from './warranty-former-decline';
import { NEEDS_ACTION_SQL as MANAGER_NEEDS_ACTION_SQL } from './warranty-claims-manager.service';

const SUBMITTED_AT = new Date('2026-12-01T01:00:00.000Z');
const UPDATED_AT = new Date('2026-12-05T01:00:00.000Z');
const DECLINED_AT = new Date('2026-12-03T01:00:00.000Z');
const RESPONDED_AT = new Date('2026-12-04T01:00:00.000Z');
const UNFIXABLE_AT = new Date('2026-12-02T01:00:00.000Z');

type Claim = Parameters<typeof warrantyNeedsAction>[0];
const claim = (overrides: Partial<Claim> = {}): Claim => ({
  status: WarrantyClaimStatus.ACCEPTED,
  declineReview: null,
  declineReasonCode: null,
  declinedAt: null,
  unfixableReportedAt: null,
  technicianId: 'tech-1',
  technician: { status: AccountStatus.ACTIVE, isActive: true },
  customerResponse: null,
  customerRespondedAt: null,
  awaitingPrompt: null,
  submittedAt: SUBMITTED_AT,
  updatedAt: UPDATED_AT,
  ...overrides,
});
const pendingDecline = (code: string, extra: Partial<Claim> = {}) => claim({ declineReview: 'pending', declineReasonCode: code, declinedAt: DECLINED_AT, ...extra });

describe('L05 warranty needs-action rules', () => {
  it.each<[string, Claim, string | null, Date | null]>([
    ['disputed, since the customer answered', claim({ status: WarrantyClaimStatus.DISPUTED, customerRespondedAt: RESPONDED_AT }), 'disputed', RESPONDED_AT],
    ['disputed without an answer time, since the last change', claim({ status: WarrantyClaimStatus.DISPUTED }), 'disputed', UPDATED_AT],
    ['inspected without an inspected visit (old data), since the last change', claim({ status: WarrantyClaimStatus.INSPECTED }), 'inspected', UPDATED_AT],
    ['flagged no-show', pendingDecline('no_show'), 'no_show', DECLINED_AT],
    ['flagged no response', pendingDecline('no_response'), 'no_response', DECLINED_AT],
    ['technician busy is a refusal, not "no response"', pendingDecline('busy'), 'declined', DECLINED_AT],
    ['technician on leave', pendingDecline('on_leave'), 'declined', DECLINED_AT],
    ['technician out of area', pendingDecline('out_of_area'), 'declined', DECLINED_AT],
    ['technician other reason', pendingDecline('other'), 'declined', DECLINED_AT],
    ['refusal without a decline time, since the last change', pendingDecline('busy', { declinedAt: null }), 'declined', UPDATED_AT],
    ['reported unfixable', claim({ status: WarrantyClaimStatus.IN_PROGRESS, unfixableReportedAt: UNFIXABLE_AT }), 'unfixable', UNFIXABLE_AT],
    ['no technician, since submission', claim({ status: WarrantyClaimStatus.SUBMITTED, technicianId: null, technician: null }), 'no_technician', SUBMITTED_AT],
    ['locked technician, since submission', claim({ status: WarrantyClaimStatus.IN_PROGRESS, technician: { status: AccountStatus.LOCKED, isActive: true } }), 'technician_locked', SUBMITTED_AT],
    ['inactive technician, since submission', claim({ status: WarrantyClaimStatus.SUBMITTED, technician: { status: AccountStatus.ACTIVE, isActive: false } }), 'technician_locked', SUBMITTED_AT],
    ['legacy: customer agreed, no prompt left', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed', customerRespondedAt: RESPONDED_AT }), 'customer_agreed', RESPONDED_AT],
    ['legacy without an answer time', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed' }), 'customer_agreed', UPDATED_AT],
    ['agreed but a prompt is still set (a sweep or the customer moves it)', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, customerResponse: 'agreed', awaitingPrompt: WarrantyCustomerPrompt.CONCLUSION }), null, null],
    ['awaiting the customer, no answer yet', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, awaitingPrompt: WarrantyCustomerPrompt.CONCLUSION }), null, null],
    ['awaiting the customer, no answer and no prompt', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER }), null, null],
    ['accepted with an active technician', claim(), null, null],
    ['in progress, nothing reported', claim({ status: WarrantyClaimStatus.IN_PROGRESS }), null, null],
    ['a judged decline does not wait', claim({ declineReview: 'valid', declineReasonCode: 'busy' }), null, null],
    ['locked technician after the work is concluded does not wait', claim({ status: WarrantyClaimStatus.AWAITING_CUSTOMER, awaitingPrompt: WarrantyCustomerPrompt.COMPLETION, technician: { status: AccountStatus.LOCKED, isActive: false } }), null, null],
    ['technician relation not loaded is not guessed as locked', claim({ technician: undefined }), null, null],
  ])('%s', (_label, input, reason, since) => {
    const result = warrantyNeedsAction(input);
    expect(result).toEqual({ needsAction: reason !== null, reason, since });
  });

  it('never puts a closed claim in the queue, whatever flag it still carries', () => {
    for (const status of [WarrantyClaimStatus.RESOLVED, WarrantyClaimStatus.REJECTED]) {
      for (const flags of [
        pendingDecline('no_show'), pendingDecline('busy'), claim({ unfixableReportedAt: UNFIXABLE_AT }), claim({ technicianId: null, technician: null }),
        claim({ technician: { status: AccountStatus.LOCKED, isActive: false } }), claim({ customerResponse: 'agreed' }),
      ]) {
        expect(warrantyNeedsAction({ ...flags, status })).toEqual({ needsAction: false, reason: null, since: null });
      }
    }
    // One exception: the reason an earlier technician left behind, whose advance waits on the verdict.
    expect(warrantyNeedsAction(pendingDecline('busy', { status: WarrantyClaimStatus.RESOLVED }), { formerDecline: { declinedAt: RESPONDED_AT } }))
      .toEqual({ needsAction: true, reason: 'declined', since: RESPONDED_AT });
    const [former, ...own] = [...WARRANTY_NEEDS_ACTION_RULES].reverse();
    expect(former.where).toBe(FORMER_DECLINE_WAITING_SQL);
    for (const rule of own) expect(rule.where.startsWith(`(claim.status NOT IN ('resolved', 'rejected') AND `)).toBe(true);
  });

  it('shows the first matching rule: dispute before a pending decline, no-show before a plain refusal, unfixable before a locked technician', () => {
    expect(warrantyNeedsAction(pendingDecline('busy', { status: WarrantyClaimStatus.DISPUTED })).reason).toBe('disputed');
    expect(warrantyNeedsAction(pendingDecline('no_show', { status: WarrantyClaimStatus.INSPECTED })).reason).toBe('inspected');
    expect(warrantyNeedsAction(pendingDecline('no_response', { status: WarrantyClaimStatus.SUBMITTED, technicianId: null, technician: null })).reason).toBe('no_response');
    expect(warrantyNeedsAction(claim({ status: WarrantyClaimStatus.IN_PROGRESS, unfixableReportedAt: UNFIXABLE_AT, technician: { status: AccountStatus.LOCKED, isActive: true } })).reason).toBe('unfixable');
    // Last comes the reason an earlier technician left behind (A-NEW-03), told with the same word as the current one's.
    const formerDecline = { declinedAt: DECLINED_AT };
    expect(warrantyNeedsAction(claim(), { formerDecline })).toEqual({ needsAction: true, reason: 'declined', since: DECLINED_AT });
    expect(warrantyNeedsAction(claim({ status: WarrantyClaimStatus.INSPECTED }), { formerDecline }).reason).toBe('inspected');
    expect(WARRANTY_NEEDS_ACTION_RULES.map((r) => r.reason)).toEqual([...WARRANTY_NEEDS_ACTION_REASONS, 'declined']);
    expect(WARRANTY_NEEDS_ACTION_REASONS).toEqual(['disputed', 'inspected', 'no_show', 'no_response', 'declined', 'unfixable', 'no_technician', 'technician_locked', 'customer_agreed']);
  });

  it('builds the predicate, the reason CASE and the since CASE from the same rules in the same order', () => {
    const positions = (sql: string, parts: string[]) => {
      let from = 0;
      return parts.map((part) => {
        const index = sql.indexOf(part, from);
        expect(index, `${part} missing or out of order`).toBeGreaterThanOrEqual(0);
        from = index + part.length;
        return index;
      });
    };
    positions(NEEDS_ACTION_SQL, WARRANTY_NEEDS_ACTION_RULES.map((r) => r.where));
    positions(NEEDS_ACTION_REASON_SQL, WARRANTY_NEEDS_ACTION_RULES.map((r) => `WHEN ${r.where} THEN '${r.reason}'`));
    positions(NEEDS_ACTION_SINCE_SQL, WARRANTY_NEEDS_ACTION_RULES.map((r) => `WHEN ${r.where} THEN ${r.since}`));
    expect(NEEDS_ACTION_SQL.match(/\n {2}OR /g)).toHaveLength(WARRANTY_NEEDS_ACTION_RULES.length - 1);
    expect(NEEDS_ACTION_REASON_SQL.match(/ WHEN /g)).toHaveLength(WARRANTY_NEEDS_ACTION_RULES.length);
    expect(NEEDS_ACTION_SINCE_SQL.match(/ WHEN /g)).toHaveLength(WARRANTY_NEEDS_ACTION_RULES.length);
  });

  it('keeps every earlier branch and adds only the legacy agreed one', () => {
    for (const branch of [
      `claim.status = 'inspected'`, `claim.status = 'disputed'`, `claim.decline_review = 'pending'`,
      `(claim.status = 'in_progress' AND claim.unfixable_reported_at IS NOT NULL)`,
      `(claim.status = 'submitted' AND claim.technician_id IS NULL)`,
      `(claim.status IN ('submitted', 'accepted', 'in_progress') AND technician.id IS NOT NULL AND (technician.status <> 'active' OR NOT technician.is_active))`,
      `(claim.status = 'awaiting_customer' AND claim.customer_response = 'agreed' AND claim.awaiting_prompt IS NULL)`,
    ]) expect(NEEDS_ACTION_SQL).toContain(branch);
    // Not every claim awaiting the customer: only the legacy one with no prompt left.
    expect(NEEDS_ACTION_SQL).not.toMatch(/claim\.status = 'awaiting_customer'\)/);
  });

  it('uses only columns the entity has', () => {
    const columns = new Set([...[NEEDS_ACTION_SQL, NEEDS_ACTION_SINCE_SQL, FOLLOWING_SQL, CLOSED_SQL].join(' ').matchAll(/\b(claim|technician)\.([a-z_]+)/g)].map((m) => `${m[1]}.${m[2]}`));
    expect([...columns].sort()).toEqual([
      'claim.awaiting_prompt', 'claim.customer_responded_at', 'claim.customer_response', 'claim.decline_reason_code', 'claim.decline_review',
      'claim.declined_at', 'claim.handover_count', 'claim.id', 'claim.status', 'claim.submitted_at', 'claim.technician_id', 'claim.unfixable_reported_at', 'claim.updated_at',
      'technician.id', 'technician.is_active', 'technician.status',
    ]);
  });

  it('is the predicate the manager service re-exports for the inbox badge', () => {
    expect(MANAGER_NEEDS_ACTION_SQL).toBe(NEEDS_ACTION_SQL);
  });

  it('splits open claims into needs_action and following with a NULL-safe negation, closed apart', () => {
    expect(FOLLOWING_SQL).toBe(`(claim.status NOT IN ('resolved', 'rejected') AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`);
    expect(CLOSED_SQL).toBe(`(claim.status IN ('resolved', 'rejected') AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`);
  });
});

describe('L05 wait start does not move with unrelated writes', () => {
  const INSPECTED_AT = new Date('2026-12-02T05:00:00.000Z');
  const LATER = new Date('2026-12-20T01:00:00.000Z');

  it('an inspected claim waits from its inspection report, not from the claim\'s last change', () => {
    const inspected = claim({ status: WarrantyClaimStatus.INSPECTED });
    expect(warrantyNeedsAction(inspected, { inspectedAt: INSPECTED_AT }).since).toEqual(INSPECTED_AT);
    // The technician then reports it unfixable: the claim row changes, the wait start does not.
    expect(warrantyNeedsAction({ ...inspected, unfixableReportedAt: LATER, updatedAt: LATER }, { inspectedAt: INSPECTED_AT }))
      .toEqual({ needsAction: true, reason: 'inspected', since: INSPECTED_AT });
  });

  it('a claim held by a locked technician keeps its place when a sweep reminder writes to it', () => {
    for (const status of [WarrantyClaimStatus.SUBMITTED, WarrantyClaimStatus.ACCEPTED, WarrantyClaimStatus.IN_PROGRESS]) {
      const locked = claim({ status, technician: { status: AccountStatus.LOCKED, isActive: false } });
      // sweepRemind writes techRemindedAt (submitted), sweepStalled lastReminderAt (in progress): both move updated_at.
      expect(warrantyNeedsAction({ ...locked, updatedAt: LATER }).since).toEqual(warrantyNeedsAction(locked).since);
      expect(warrantyNeedsAction(locked).since).toEqual(SUBMITTED_AT);
    }
  });

  it('reads the steady times in SQL too, and names the reasons counted from submission', () => {
    const since = (reason: string) => WARRANTY_NEEDS_ACTION_RULES.find((r) => r.reason === reason)?.since;
    expect(since('inspected')).toBe(
      `COALESCE((SELECT v.updated_at FROM warranty_visits v WHERE v.warranty_claim_id = claim.id AND v.status = 'inspected' ORDER BY v.created_at DESC LIMIT 1), claim.updated_at)`,
    );
    expect(since('technician_locked')).toBe('claim.submitted_at');
    expect(since('no_technician')).toBe('claim.submitted_at');
    expect([...WARRANTY_NEEDS_ACTION_SINCE_SUBMISSION]).toEqual(
      WARRANTY_NEEDS_ACTION_RULES.filter((r) => r.since === 'claim.submitted_at').map((r) => r.reason),
    );
  });
});

/**
 * A tiny three-valued (SQL NULL-aware) evaluator for the predicates above: = <> IN, NOT IN, IS [NOT] NULL|TRUE, AND, OR,
 * NOT, parentheses and CASE WHEN … THEN '…' END. Enough to run NEEDS_ACTION_SQL, FOLLOWING_SQL, CLOSED_SQL and
 * NEEDS_ACTION_REASON_SQL on a row the way PostgreSQL would, so the split is proven on the SQL itself, not on mocked counts.
 */
type Sql = string | boolean | null;
function evalSql(raw: string, row: Record<string, Sql>): Sql {
  // The one predicate read from another table is a fact of the row here; its SQL runs in warranty-handover-money.postgres.spec.ts.
  const sql = raw.replaceAll(FORMER_DECLINE_WAITING_SQL, 'claim.former_decline');
  const tokens = sql.match(/'[^']*'|[A-Za-z_][A-Za-z_0-9]*\.[a-z_]+|<>|[=(),]|[A-Za-z_]+/g) ?? [];
  let i = 0;
  const peek = (word?: string) => (word ? tokens[i]?.toUpperCase() === word : tokens[i]);
  const take = (word?: string) => {
    const token = tokens[i++];
    if (word && token?.toUpperCase() !== word) throw new Error(`expected ${word}, got ${token} in ${sql}`);
    return token;
  };
  const and3 = (a: Sql, b: Sql): Sql => (a === false || b === false ? false : a === null || b === null ? null : true);
  const or3 = (a: Sql, b: Sql): Sql => (a === true || b === true ? true : a === null || b === null ? null : false);
  const not3 = (a: Sql): Sql => (a === null ? null : !a);
  const eq3 = (a: Sql, b: Sql): Sql => (a === null || b === null ? null : a === b);
  const primary = (): Sql => {
    const token = take();
    if (token === '(') { const value = or(); take(')'); return value; }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token.toUpperCase() === 'CASE') {
      let result: Sql = null, done = false;
      while (peek('WHEN')) {
        take('WHEN'); const when = or(); take('THEN'); const then = or();
        if (!done && when === true) { result = then; done = true; }
      }
      take('END');
      return result;
    }
    if (!(token in row)) throw new Error(`unknown column ${token}`);
    return row[token];
  };
  const postfix = (): Sql => {
    const left = primary();
    if (peek('IS')) {
      take('IS'); const negate = !!peek('NOT') && !!take('NOT'); const what = take()?.toUpperCase();
      const value = what === 'NULL' ? left === null : left === true;
      return negate ? !value : value;
    }
    if (peek('=')) { take(); return eq3(left, primary()); }
    if (peek('<>')) { take(); return not3(eq3(left, primary())); }
    const negate = peek('NOT') && tokens[i + 1]?.toUpperCase() === 'IN';
    if (negate) take('NOT');
    if (peek('IN')) {
      take('IN'); take('(');
      let found: Sql = false;
      do { found = or3(found, eq3(left, primary())); } while (peek(',') && take(','));
      take(')');
      return negate ? not3(found) : found;
    }
    return left;
  };
  const not = (): Sql => (peek('NOT') ? (take('NOT'), not3(not())) : postfix());
  const and = (): Sql => { let value = not(); while (peek('AND')) { take('AND'); value = and3(value, not()); } return value; };
  const or = (): Sql => { let value = and(); while (peek('OR')) { take('OR'); value = or3(value, and()); } return value; };
  const value = or();
  if (i !== tokens.length) throw new Error(`unparsed ${tokens.slice(i).join(' ')} in ${sql}`);
  return value;
}

describe('L05 views split every claim with no gap or overlap (truth table on the SQL)', () => {
  const technicians = {
    none: { technicianId: null, technician: null },
    gone: { technicianId: 'tech-1', technician: null }, // the user row is missing: the LEFT JOIN gives NULLs
    active: { technicianId: 'tech-1', technician: { status: AccountStatus.ACTIVE, isActive: true } },
    locked: { technicianId: 'tech-1', technician: { status: AccountStatus.LOCKED, isActive: true } },
    inactive: { technicianId: 'tech-1', technician: { status: AccountStatus.ACTIVE, isActive: false } },
  } as const;
  const states: Claim[] = [];
  for (const status of Object.values(WarrantyClaimStatus))
    for (const declineReview of [null, 'pending', 'valid'] as const)
      for (const declineReasonCode of [null, 'no_show', 'no_response', 'busy'])
        for (const unfixableReportedAt of [null, UNFIXABLE_AT])
          for (const tech of Object.values(technicians))
            for (const customerResponse of [null, 'agreed', 'disputed'] as const)
              for (const awaitingPrompt of [null, WarrantyCustomerPrompt.CONCLUSION])
                states.push(claim({ status, declineReview, declineReasonCode, unfixableReportedAt, ...tech, customerResponse, awaitingPrompt } as Partial<Claim>));

  const rowOf = (c: Claim, former = false): Record<string, Sql> => ({
    'claim.former_decline': former,
    'claim.status': c.status,
    'claim.decline_review': c.declineReview ?? null,
    'claim.decline_reason_code': c.declineReasonCode ?? null,
    'claim.unfixable_reported_at': c.unfixableReportedAt ? 'set' : null,
    'claim.technician_id': c.technicianId ?? null,
    'claim.customer_response': c.customerResponse ?? null,
    'claim.awaiting_prompt': c.awaitingPrompt ?? null,
    'technician.id': c.technician ? c.technicianId : null,
    'technician.status': c.technician?.status ?? null,
    'technician.is_active': c.technician ? c.technician.isActive : null,
  });

  it('puts each state in exactly one of needs_action, following and closed, as the loaded-claim rule does', () => {
    const seen = { needs_action: 0, following: 0, closed: 0 };
    const cases = states.flatMap((state) => [{ state, former: false }, { state, former: true }]);
    for (const { state, former } of cases) {
      const row = rowOf(state, former);
      const views = { needs_action: evalSql(NEEDS_ACTION_SQL, row), following: evalSql(FOLLOWING_SQL, row), closed: evalSql(CLOSED_SQL, row) };
      const hits = Object.entries(views).filter(([, v]) => v === true).map(([k]) => k as keyof typeof seen);
      expect(hits, JSON.stringify(row)).toHaveLength(1);
      seen[hits[0]] += 1;
      const loaded = warrantyNeedsAction(state, { formerDecline: former ? { declinedAt: DECLINED_AT } : null });
      expect(views.needs_action === true, JSON.stringify(row)).toBe(loaded.needsAction);
      expect(evalSql(NEEDS_ACTION_REASON_SQL, row), JSON.stringify(row)).toBe(loaded.reason);
    }
    // Every view is reachable, so the check above is not vacuous; the all count is their sum by construction of the split.
    expect(seen.needs_action).toBeGreaterThan(0);
    expect(seen.following).toBeGreaterThan(0);
    expect(seen.closed).toBeGreaterThan(0);
    expect(seen.needs_action + seen.following + seen.closed).toBe(cases.length);
  });

  it('needs the NULL-safe negation: a plain NOT would leave NULL rows in no view', () => {
    const naive = FOLLOWING_SQL.replace(`AND ${NEEDS_ACTION_SQL} IS NOT TRUE)`, `AND NOT ${NEEDS_ACTION_SQL})`);
    expect(naive).not.toBe(FOLLOWING_SQL);
    const lost = states.filter((state) => {
      const row = rowOf(state);
      return evalSql(NEEDS_ACTION_SQL, row) !== true && evalSql(naive, row) !== true && evalSql(CLOSED_SQL, row) !== true;
    });
    expect(lost.length).toBeGreaterThan(0);
  });
});
