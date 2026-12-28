import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

import { EditMessageDto, SendMessageDto } from '../../messages/dto/message.dto';
import { MarkPositionDto } from '../../receipts/dto/receipt.dto';

/** `message.send`: the HTTP body plus the conversation (the URL carries it over HTTP). */
export class WsSendMessageDto extends SendMessageDto {
  @IsUUID('all')
  conversationId!: string;
}

export class WsEditMessageDto extends EditMessageDto {
  @IsUUID('all')
  conversationId!: string;

  @IsUUID('all')
  messageId!: string;
}

export class WsMessageRefDto {
  @IsUUID('all')
  conversationId!: string;

  @IsUUID('all')
  messageId!: string;
}

export class WsConversationRefDto {
  @IsUUID('all')
  conversationId!: string;
}

export const MAX_PRESENCE_SUBSCRIPTIONS_PER_CALL = 200;

export class WsPresenceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PRESENCE_SUBSCRIPTIONS_PER_CALL)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  userIds!: string[];
}

export class WsMarkPositionDto extends MarkPositionDto {
  @IsUUID('all')
  conversationId!: string;
}
