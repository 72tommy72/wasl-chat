import type { Page } from '../common/pagination/cursor';
import type { ConversationDto } from '../conversations/dto/conversation.dto';
import type { MessageDto } from '../messages/dto/message.dto';
import type { PublicUserDto } from '../users/dto/user.dto';

export interface MessageSearch {
  query: string;
  conversationId?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

/**
 * Search, behind an interface (ADR-0007). The PostgreSQL implementation uses trigram indexes;
 * a dedicated engine (OpenSearch, Meilisearch) can replace it without touching callers. Every
 * implementation must apply the same visibility rules: only the caller's conversations, no
 * deleted or expired messages, no users across a block.
 */
export abstract class SearchService {
  abstract messages(userId: string, search: MessageSearch): Promise<Page<MessageDto>>;

  abstract users(userId: string, query: string): Promise<PublicUserDto[]>;

  abstract conversations(userId: string, query: string): Promise<ConversationDto[]>;
}

/** Escapes LIKE wildcards so user input matches literally: `50%_off` is not a pattern. */
export function likePattern(query: string, mode: 'contains' | 'prefix'): string {
  const escaped = query.replace(/[\\%_]/g, (char) => `\\${char}`);
  return mode === 'prefix' ? `${escaped}%` : `%${escaped}%`;
}
