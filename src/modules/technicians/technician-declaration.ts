import { BadRequestException } from '@nestjs/common';
import { ageInYearsOnVnToday } from '../../shared/utils/vn-time';

export const TECHNICIAN_DECLARATION_VERSION = '2026-12-11';
export const TECHNICIAN_DECLARATION_TEXT = 'Tôi cam kết các thông tin cá nhân, giấy tờ và thông tin nghề nghiệp đã cung cấp là chính xác, trung thực. Tôi hiểu rằng FixHome có quyền từ chối hồ sơ hoặc xử lý vi phạm nếu phát hiện thông tin sai sự thật theo chính sách của nền tảng.';

export function birthDate(value: unknown): string | null {
  const text = value instanceof Date && Number.isFinite(value.getTime())
    ? value.toISOString().slice(0, 10) : value;
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

export function maxExperienceYears(value: unknown, now = new Date()): number | null {
  const date = birthDate(value);
  if (!date) return null;
  const age = ageInYearsOnVnToday(date, now);
  return age >= 18 ? Math.max(0, age - 15) : null;
}

export function assertExperience(years: number, date: unknown): void {
  const max = maxExperienceYears(date);
  if (max === null) throw new BadRequestException('Ngày sinh trong hồ sơ xác minh chưa hợp lệ. Vui lòng kiểm tra lại thông tin CCCD.');
  if (!Number.isInteger(years) || years < 0 || years > max) {
    throw new BadRequestException(`Số năm kinh nghiệm phải là số nguyên từ 0 đến ${max}, tính từ năm 15 tuổi theo ngày sinh trên CCCD.`);
  }
}

/** Overall experience is derived; it never changes any declared/verified skill level. */
export function experienceLevel(years: number): string | null {
  if (!Number.isInteger(years) || years < 0) return null;
  return years === 0 ? 'Cơ bản' : years < 3 ? 'Có kinh nghiệm' : years < 7 ? 'Giàu kinh nghiệm' : 'Kinh nghiệm lâu năm';
}

export function assertDeclaration(dto?: { declarationAccepted?: boolean; declarationVersion?: string }): void {
  if (dto?.declarationAccepted !== true || dto.declarationVersion !== TECHNICIAN_DECLARATION_VERSION) {
    throw new BadRequestException('Vui lòng đọc và đồng ý với cam kết thông tin trung thực hiện hành.');
  }
}
