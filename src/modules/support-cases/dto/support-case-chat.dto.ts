import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { SUPPORT_CHAT_MAX_LENGTH } from '../chat/support-case-chat.policy';

const trimString = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

/** B7: one text message on a support case thread. */
export class SendSupportChatMessageDto {
  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxLength(SUPPORT_CHAT_MAX_LENGTH)
  content: string;

  /** Required: a retry with the same id returns the stored message instead of a second one. */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/, { message: 'clientMessageId must be 1-64 letters, digits, dash or underscore' })
  clientMessageId: string;
}

/** SM-04: the multipart field that travels with a photo; the photo itself is the `file` part. */
export class SendSupportChatImageDto {
  /** Required: a retry with the same id returns the stored photo instead of a second one. */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/, { message: 'clientMessageId must be 1-64 letters, digits, dash or underscore' })
  clientMessageId: string;
}

export class ListSupportChatMessagesQueryDto {
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /** Id of the oldest message already shown; the page holds messages strictly older. */
  @IsOptional()
  @IsUUID()
  before?: string;
}

/** Optional body of the read commands: with it, the thread is read only up to the newest message the reader actually saw. */
export class MarkSupportChatReadDto {
  @IsOptional()
  @IsUUID()
  throughMessageId?: string;
}
