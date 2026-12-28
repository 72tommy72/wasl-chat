import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** Longest session description or ICE candidate accepted (real ones are a few KB). */
export const MAX_SDP_LENGTH = 20_000;
export const MAX_CANDIDATE_LENGTH = 2_000;

/** `call.invite`: ring the other person of a direct conversation. */
export class WsCallInviteDto {
  @IsUUID('all')
  conversationId!: string;

  /** Chosen by the caller; every later event of the call carries it. */
  @IsUUID('all')
  callId!: string;

  @IsBoolean()
  video!: boolean;
}

export class WsSessionDescriptionDto {
  @IsIn(['offer', 'answer'])
  type!: 'offer' | 'answer';

  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_SDP_LENGTH)
  sdp!: string;
}

export class WsIceCandidateDto {
  @IsString()
  @MaxLength(MAX_CANDIDATE_LENGTH)
  candidate!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sdpMid?: string;

  @IsOptional()
  @IsInt()
  sdpMLineIndex?: number;
}

/** `call.signal`: WebRTC negotiation data, relayed to the other person untouched. */
export class WsCallSignalDto {
  @IsUUID('all')
  conversationId!: string;

  @IsUUID('all')
  callId!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => WsSessionDescriptionDto)
  description?: WsSessionDescriptionDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => WsIceCandidateDto)
  candidate?: WsIceCandidateDto;
}

export const CALL_ACTIONS = ['accept', 'decline', 'cancel', 'end', 'busy'] as const;
export type CallAction = (typeof CALL_ACTIONS)[number];

/** `call.respond`: answer, refuse, give up ringing or hang up. */
export class WsCallRespondDto {
  @IsUUID('all')
  conversationId!: string;

  @IsUUID('all')
  callId!: string;

  @IsIn(CALL_ACTIONS)
  action!: CallAction;
}
