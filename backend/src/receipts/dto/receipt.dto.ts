import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';

import { MAX_SEQ } from '../../messages/messages.service';

export class MarkPositionDto {
  @ApiProperty({
    minimum: 0,
    description:
      'Everything up to and including this seq. Values beyond the latest message are capped; ' +
      'positions never move backwards.',
  })
  @IsInt()
  @Min(0)
  @Max(MAX_SEQ)
  seq!: number;
}

export class ReadStateDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty()
  lastReadSeq!: number;

  @ApiProperty()
  lastDeliveredSeq!: number;

  @ApiProperty()
  unreadCount!: number;
}

export class ReceiptUserDto {
  @ApiProperty({ format: 'uuid' })
  userId!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When this member last advanced their read position (not per message)',
  })
  lastReadAt!: Date | null;
}

export class MessageReceiptsDto {
  @ApiProperty({ type: [ReceiptUserDto], description: 'Members who have read the message' })
  read!: ReceiptUserDto[];

  @ApiProperty({ type: [ReceiptUserDto], description: 'Delivered to a device, not read yet' })
  delivered!: ReceiptUserDto[];

  @ApiProperty({ type: [ReceiptUserDto], description: 'Not delivered to any device yet' })
  pending!: ReceiptUserDto[];
}
