import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsString, IsUUID, Length } from 'class-validator';

export const CONTACT_REVEAL_FIELDS = ['phone', 'email'] as const;
export type ContactRevealField = (typeof CONTACT_REVEAL_FIELDS)[number];

/** D4 (PO approved scope, SM UAT closure 23/12/2026): one field of one person, with a reason. */
export class ContactRevealDto {
  @ApiProperty({ format: 'uuid', description: 'Identifies this request in the audit log. Every answer with a value is audited, a repeat included.' })
  @IsUUID() requestId: string;
  @ApiProperty({ enum: CONTACT_REVEAL_FIELDS }) @IsIn(CONTACT_REVEAL_FIELDS) field: ContactRevealField;
  @ApiProperty({ minLength: 10, maxLength: 300, description: 'Why the contact is needed. No phone number or email in it.' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString() @Length(10, 300) reason: string;
}
