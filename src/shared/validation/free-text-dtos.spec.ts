import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { CreateBookingDto, ScheduleBookingDto } from '../../modules/bookings/booking.dto';
import { CreateReviewDto } from '../../modules/reviews/review.dto';
import { NotUsedPartDto, PatchPartDeclarationDto } from '../../modules/service-orders/part-records.dto';
import { UpdateSkillPricingDto } from '../../modules/technicians/dto/update-skill-pricing.dto';
import { CreateGeneralSupportCaseDto, CreateHistoricalAppealDto } from '../../modules/support-cases/dto/scoped-support-case.dto';
import { HandoverUpdateRequestDto } from '../../modules/service-orders/order-command.dto';
import { CreateCostItemDto } from '../../modules/quotations/quotation.dto';
import { CostItemType } from '../enums';
import { textLength } from './text.validators';

const errorsOf = async <T extends object>(cls: new () => T, body: object, field: string) => {
  const errors: ValidationError[] = await validate(plainToInstance(cls, body) as object);
  return errors.filter(e => e.property === field).flatMap(e => Object.values(e.constraints ?? {}));
};
const ENGLISH = /\b(must|should|property|longer|shorter|equal)\b/i;
const booking = { serviceId: '11111111-1111-4111-8111-111111111111', addressId: '22222222-2222-4222-8222-222222222222' };
const uuid = '7de9bf22-54ed-4a7f-af84-641706aac559';

describe('bug 379: free text needs a letter or a digit', () => {
  it('booking description and note: emoji or symbols only are refused in Vietnamese', async () => {
    for (const field of ['description', 'customerNote']) {
      const messages = await errorsOf(CreateBookingDto, { ...booking, [field]: '😀😀 !!! ⭐' }, field);
      expect(messages.length).toBeGreaterThan(0);
      messages.forEach(m => expect(m).not.toMatch(ENGLISH));
    }
    expect(await errorsOf(ScheduleBookingDto, { description: '🔥🔥' }, 'description')).not.toHaveLength(0);
  });

  it('booking description and note: real text, text with emoji, empty and missing are accepted', async () => {
    for (const value of ['Máy lạnh không mát', 'Máy kêu to 😢', 'Tầng 3', '', '   ', undefined]) {
      expect(await errorsOf(CreateBookingDto, { ...booking, description: value, customerNote: value }, 'description')).toEqual([]);
      expect(await errorsOf(CreateBookingDto, { ...booking, description: value, customerNote: value }, 'customerNote')).toEqual([]);
    }
  });

  it('booking text over the limit is refused in Vietnamese', async () => {
    const [m] = await errorsOf(CreateBookingDto, { ...booking, customerNote: 'a'.repeat(1001) }, 'customerNote');
    expect(m).toBe('Ghi chú tối đa 1000 ký tự.');
  });

  it('review comment: emoji only is refused, a real comment or none is accepted', async () => {
    expect(await errorsOf(CreateReviewDto, { rating: 5, comment: '👍👍👍' }, 'comment')).toEqual(['Nhận xét cần có chữ hoặc số, không chỉ emoji hay ký hiệu.']);
    expect(await errorsOf(CreateReviewDto, { rating: 5, comment: 'Thợ làm nhanh 👍' }, 'comment')).toEqual([]);
    expect(await errorsOf(CreateReviewDto, { rating: 5, comment: '' }, 'comment')).toEqual([]);
    expect(await errorsOf(CreateReviewDto, { rating: 5 }, 'comment')).toEqual([]);
    const rating = await errorsOf(CreateReviewDto, { rating: 9 }, 'rating');
    expect(rating).toEqual(['Số sao phải từ 1 đến 5.']);
  });

  it('part serial: symbols, emoji or invisible characters are refused; a serial, empty or null clears it', async () => {
    expect(await errorsOf(PatchPartDeclarationDto, { serial: '###' }, 'serial')).not.toHaveLength(0);
    expect(await errorsOf(PatchPartDeclarationDto, { serial: '⚡⚡' }, 'serial')).not.toHaveLength(0);
    expect(await errorsOf(PatchPartDeclarationDto, { serial: 'AB\u200B12' }, 'serial')).toEqual(['Số serial không được chứa ký tự điều khiển hay ký tự vô hình.']);
    for (const ok of ['SN-12345/A', '', null, undefined]) expect(await errorsOf(PatchPartDeclarationDto, { serial: ok }, 'serial')).toEqual([]);
    expect(await errorsOf(NotUsedPartDto, { reason: '???' }, 'reason')).toEqual(['Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.']);
    expect(await errorsOf(NotUsedPartDto, { reason: '   ' }, 'reason')).toEqual(['Vui lòng nhập lý do.']);
  });
});

describe('bug 446: listed labour price matches the app limit', () => {
  it('accepts 0 and 999.999.999, refuses 1.000.000.000 and 9.999.999.999 in Vietnamese', async () => {
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: 999999999 }, 'listedLaborPrice')).toEqual([]);
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: 0 }, 'listedLaborPrice')).toEqual([]);
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: null }, 'listedLaborPrice')).toEqual([]);
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: 1000000000 }, 'listedLaborPrice')).toEqual(['Giá công tối đa 999.999.999đ.']);
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: 9999999999 }, 'listedLaborPrice')).toEqual(['Giá công tối đa 999.999.999đ.']);
    expect(await errorsOf(UpdateSkillPricingDto, { listedLaborPrice: -1 }, 'listedLaborPrice')).toEqual(['Giá công không được âm.']);
  });
});

describe('bug 447: general support message', () => {
  const body = (message: unknown) => ({ requestId: uuid, category: 'account_login', message });

  it('counts characters after trimming, an emoji as one', async () => {
    expect(textLength('  😀😀😀  ')).toBe(3);
    // 9 letters + 1 emoji = 10 characters (11 UTF-16 units): accepted.
    expect(await errorsOf(CreateGeneralSupportCaseDto, body('Cần hỗ tr😀'), 'message')).toEqual([]);
    // 9 characters padded with spaces: refused, the spaces do not count.
    expect(await errorsOf(CreateGeneralSupportCaseDto, body('   Cần hỗ tr   '), 'message')).toEqual(['Nội dung cần từ 10 đến 2000 ký tự.']);
    expect(await errorsOf(CreateGeneralSupportCaseDto, body('a'.repeat(2001)), 'message')).toEqual(['Nội dung cần từ 10 đến 2000 ký tự.']);
    expect(await errorsOf(CreateGeneralSupportCaseDto, body('a'.repeat(2000)), 'message')).toEqual([]);
  });

  it('refuses emoji only in Vietnamese, whatever its length', async () => {
    const six = await errorsOf(CreateGeneralSupportCaseDto, body('😀😀😀😀😀😀'), 'message');
    expect(six).toContain('Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.');
    six.forEach(m => expect(m).not.toMatch(ENGLISH));
    expect(await errorsOf(CreateGeneralSupportCaseDto, body('😀'.repeat(12)), 'message')).toEqual(['Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.']);
    expect(await errorsOf(CreateGeneralSupportCaseDto, body(42), 'message')).not.toHaveLength(0);
  });

  it('historical appeal reason follows the same rule', async () => {
    const appeal = (reason: string) => ({ requestId: uuid, serviceOrderId: uuid, reason });
    expect(await errorsOf(CreateHistoricalAppealDto, appeal('!!!!!!!!!!!!'), 'reason')).toEqual(['Lý do cần có chữ hoặc số, không chỉ emoji hay ký hiệu.']);
    expect(await errorsOf(CreateHistoricalAppealDto, appeal('Tôi đã tới đúng giờ'), 'reason')).toEqual([]);
  });
});

describe('C27: handover update note is measured after trimming', () => {
  it('refuses a short note padded with spaces and accepts ten real characters', async () => {
    expect(await errorsOf(HandoverUpdateRequestDto, { note: '   thiếu    ' }, 'note')).toEqual(['Nội dung cần ít nhất 10 ký tự.']);
    expect(await errorsOf(HandoverUpdateRequestDto, { note: '  Thiếu tụ điện  ' }, 'note')).toEqual([]);
    expect(await errorsOf(HandoverUpdateRequestDto, { note: '..........!!' }, 'note')).toEqual(['Nội dung cần có chữ hoặc số, không chỉ emoji hay ký hiệu.']);
  });
});

describe('bug 408: cost item messages are Vietnamese', () => {
  it('says what is wrong with a line in Vietnamese', async () => {
    const line = { type: CostItemType.LABOR, description: 'Thay tụ', quantity: 0, unitPrice: 1000000000 };
    expect(await errorsOf(CreateCostItemDto, line, 'quantity')).toEqual(['Số lượng ít nhất là 1.']);
    expect(await errorsOf(CreateCostItemDto, line, 'unitPrice')).toEqual(['Đơn giá tối đa 999.999.999đ.']);
    expect(await errorsOf(CreateCostItemDto, { ...line, quantity: 1, unitPrice: 100000 }, 'unitPrice')).toEqual([]);
  });
});
