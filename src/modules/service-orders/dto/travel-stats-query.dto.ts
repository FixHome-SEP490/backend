import { IsString, Matches } from 'class-validator';

/** A period of Vietnam calendar dates (from and to both included), as the earnings screen sends it. */
export class TravelStatsQueryDto {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) from: string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) to: string;
}
