import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

type Raw = { obj: Record<string, unknown>; key: string };

// The form arrives as multipart, where everything is text: an emptied field
// is '' (clear it) and a switch is 'true' / 'false'.
const trimmed = ({ obj, key }: Raw) => {
  const v = obj[key];
  return typeof v === 'string' ? v.trim() : v;
};
const emptyToNull = (raw: Raw) => {
  const v = trimmed(raw);
  return v === '' ? null : v;
};
const toBoolean = ({ obj, key }: Raw) => {
  const v = obj[key];
  return v === 'true' ? true : v === 'false' ? false : v;
};

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** https://…, tel:+91…, or a page inside the app (/business/…). */
const LINK = /^(https?:\/\/[^\s]+|tel:\+?\d{5,15}|\/(?![/\\])[^\s]*)$/i;

export class CreatePopupAdDto {
  @ApiProperty({ example: 'Saify Caterers' })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty({ message: 'Enter the advertiser name' })
  @MaxLength(120)
  advertiser: string;

  @ApiPropertyOptional({ description: 'Where a tap goes' })
  @IsOptional()
  @Transform(emptyToNull)
  @MaxLength(500)
  @Matches(LINK, { message: 'That link is not valid' })
  linkUrl?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ example: '2026-12-20', description: 'First day' })
  @IsOptional()
  @Transform(emptyToNull)
  @Matches(DAY, { message: 'The start date is not valid' })
  startsOn?: string | null;

  @ApiPropertyOptional({ example: '2027-01-19', description: 'Last day' })
  @IsOptional()
  @Transform(emptyToNull)
  @Matches(DAY, { message: 'The end date is not valid' })
  endsOn?: string | null;
}

export class UpdatePopupAdDto extends PartialType(CreatePopupAdDto) {}
