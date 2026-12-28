import { messageTypeOf } from './messages.service';
import { summariseReactions, toMessageDto, truncate, type MessageRow } from './message.mapper';

const signer = { sign: (path: string) => `${path}?signed` };

const row = (overrides: Partial<MessageRow> = {}): MessageRow => ({
  id: 'm1',
  conversationId: 'c1',
  seq: 7,
  senderId: 'alice',
  type: 'TEXT',
  content: 'hello',
  systemEvent: null,
  clientMessageId: 'key',
  forwardedFromId: null,
  threadRootId: null,
  alsoInChannel: false,
  threadReplyCount: 0,
  lastThreadReplyAt: null,
  editedAt: null,
  deletedAt: null,
  expiresAt: null,
  createdAt: new Date('2026-10-01T10:00:00Z'),
  replyTo: null,
  attachments: [],
  reactions: [],
  mentions: [],
  pin: null,
  ...overrides,
});

describe('message mapping', () => {
  it('shows the idempotency key to the sender only', () => {
    expect(toMessageDto('alice', row(), signer).clientMessageId).toBe('key');
    expect(toMessageDto('bob', row(), signer).clientMessageId).toBeNull();
  });

  it('never exposes content or attachments of a deleted message, nor the forward source', () => {
    const dto = toMessageDto(
      'bob',
      row({
        deletedAt: new Date(),
        content: 'leftover',
        forwardedFromId: 'source',
        attachments: [
          {
            id: 'a1',
            kind: 'IMAGE',
            status: 'READY',
            mimeType: 'image/png',
            fileName: 'x.png',
            sizeBytes: 1,
            width: null,
            height: null,
            durationMs: null,
            thumbnailKey: null,
          },
        ],
      }),
      signer,
    );
    expect(dto).toMatchObject({ deleted: true, content: null, attachments: [], forwarded: true });
    expect(JSON.stringify(dto)).not.toContain('source');
  });

  it('marks deleted or expired reply targets as unavailable', () => {
    const now = new Date('2026-10-01T12:00:00Z');
    const reply = {
      id: 'r',
      seq: 1,
      senderId: 'bob',
      type: 'TEXT' as const,
      content: 'original',
      deletedAt: null,
      expiresAt: new Date('2026-10-01T11:00:00Z'),
    };
    expect(toMessageDto('alice', row({ replyTo: reply }), signer, now).replyTo).toMatchObject({
      content: null,
      unavailable: true,
    });
    expect(
      toMessageDto('alice', row({ replyTo: { ...reply, expiresAt: null } }), signer, now).replyTo,
    ).toMatchObject({ content: 'original', unavailable: false });
  });

  it('truncates by code points', () => {
    expect(truncate('abc', 2)).toBe('ab…');
    expect(truncate('😀😀😀', 2)).toBe('😀😀…');
    expect(truncate('ok', 2)).toBe('ok');
  });

  it('derives the message type from attachment kinds', () => {
    expect(messageTypeOf([])).toBe('TEXT');
    expect(messageTypeOf(['IMAGE', 'IMAGE'])).toBe('IMAGE');
    expect(messageTypeOf(['VIDEO'])).toBe('VIDEO');
    expect(messageTypeOf(['IMAGE', 'VIDEO'])).toBe('VIDEO');
    expect(messageTypeOf(['VIDEO', 'FILE'])).toBe('FILE');
    expect(messageTypeOf(['AUDIO'])).toBe('AUDIO');
    expect(messageTypeOf(['AUDIO', 'AUDIO'])).toBe('FILE');
    expect(messageTypeOf(['IMAGE', 'FILE'])).toBe('FILE');
  });

  it('summarises reactions per emoji in first-use order', () => {
    expect(
      summariseReactions([
        { emoji: '👍', userId: 'a' },
        { emoji: '🎉', userId: 'b' },
        { emoji: '👍', userId: 'c' },
      ]),
    ).toEqual([
      { emoji: '👍', count: 2, userIds: ['a', 'c'] },
      { emoji: '🎉', count: 1, userIds: ['b'] },
    ]);
  });
});
