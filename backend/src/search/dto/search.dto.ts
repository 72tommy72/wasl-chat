import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, IsUUID, Length, ValidateIf } from 'class-validator';

import { PageInfoDto, PageQueryDto } from '../../common/pagination/cursor';
import { ConversationDto } from '../../conversations/dto/conversation.dto';
import { MessageDto } from '../../messages/dto/message.dto';
import { PublicUserDto } from '../../users/dto/user.dto';

const normalise = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/g, ' ') : value;

export class SearchQueryDto {
  @ApiProperty({ minLength: 1, maxLength: 100, description: 'Matched as a literal substring' })
  @Transform(normalise)
  @IsString()
  @Length(1, 100)
  q!: string;
}

export class MessageSearchQueryDto extends PageQueryDto {
  @ApiProperty({
    minLength: 1,
    maxLength: 100,
    description: 'At least 3 characters, or 2 within one conversation',
  })
  @Transform(normalise)
  @IsString()
  @Length(1, 100)
  q!: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only this conversation' })
  @ValidateIf((_dto: object, value: unknown) => value !== undefined)
  @IsUUID('all')
  conversationId?: string;
}

export class MessageSearchPageDto {
  @ApiProperty({ type: [MessageDto] })
  data!: MessageDto[];

  @ApiProperty({ type: PageInfoDto })
  page!: PageInfoDto;
}

export class UserSearchResultDto {
  @ApiProperty({ type: [PublicUserDto] })
  data!: PublicUserDto[];
}

export class ConversationSearchResultDto {
  @ApiProperty({ type: [ConversationDto] })
  data!: ConversationDto[];
}
