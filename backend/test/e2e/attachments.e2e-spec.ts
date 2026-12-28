import { randomUUID } from 'node:crypto';
import { access, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import request from 'supertest';

import { AttachmentsService } from '../../src/attachments/attachments.service';
import { UPLOAD_TMP_DIR } from '../../src/attachments/upload';
import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { resetDatabase } from '../utils/database';
import { createTestApp } from '../utils/test-app';

interface Attachment {
  id: string;
  kind: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  url: string;
  thumbnailUrl: string | null;
}

interface ErrorBody {
  error: { code: string };
}
const codeOf = (res: request.Response): string => (res.body as ErrorBody).error.code;

const storageRoot = resolve(process.env.STORAGE_LOCAL_DIR ?? './.test-storage');
const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

async function eventually<T>(probe: () => Promise<T | null>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await new Promise((done) => setTimeout(done, 25));
  }
}

const png = (width = 64, height = 48): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .png()
    .toBuffer();

/** A GIF whose frames are huge but nearly empty: tiny on the wire, enormous once decoded. */
function gifBomb(width: number, height: number, frames: number): Buffer {
  const screen = Buffer.alloc(13);
  screen.write('GIF89a', 0, 'ascii');
  screen.writeUInt16LE(width, 6);
  screen.writeUInt16LE(height, 8);
  screen[10] = 0x80; // global colour table with 2 entries
  const parts = [screen, Buffer.from([0, 0, 0, 255, 255, 255])];
  for (let index = 0; index < frames; index++) {
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(width, 5);
    descriptor.writeUInt16LE(height, 7);
    parts.push(descriptor, Buffer.from([2, 2, 0x4c, 0x01, 0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

describe('Attachments and avatars (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const http = () => request(app.getHttpServer());

  const openDirect = async (from: TestUser, to: TestUser): Promise<string> =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(from))
          .send({ type: 'DIRECT', userId: to.id })
      ).body as { id: string }
    ).id;

  const upload = (
    user: TestUser,
    conversationId: string,
    data: Buffer,
    fileName: string,
    contentType = 'application/octet-stream',
  ) =>
    http()
      .post(`/api/v1/conversations/${conversationId}/attachments`)
      .set(bearer(user))
      .attach('file', data, { filename: fileName, contentType });

  const uploaded = async (user: TestUser, conversationId: string, data: Buffer, name: string) =>
    (await upload(user, conversationId, data, name).expect(201)).body as Attachment;

  const sendWith = async (user: TestUser, conversationId: string, attachmentIds: string[]) =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), attachmentIds })
        .expect(201)
    ).body as { id: string; attachments: Attachment[] };

  const storagePath = async (attachmentId: string) =>
    join(
      storageRoot,
      (await prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } })).storageKey,
    );

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    await resetDatabase(prisma);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('uploading', () => {
    it('stores an image, measures it, makes a thumbnail and serves it through signed URLs', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));

      const attachment = await uploaded(alice, dm, await png(640, 480), 'holiday.png');
      expect(attachment).toMatchObject({
        kind: 'IMAGE',
        mimeType: 'image/png',
        fileName: 'holiday.png',
        width: 640,
        height: 480,
      });
      expect(attachment.url).toMatch(
        new RegExp(`^/api/v1/attachments/${attachment.id}/content\\?exp=\\d+&sig=[\\w-]+$`),
      );

      const download = await http().get(attachment.url).expect(200);
      expect(download.headers['content-type']).toBe('image/png');
      expect(download.headers['x-content-type-options']).toBe('nosniff');
      expect(download.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(download.headers['content-disposition']).toMatch(/^inline; filename="holiday.png"/);
      expect((await sharp(download.body as Buffer).metadata()).width).toBe(640);

      const withThumbnail = await eventually(async () => {
        const res = await http()
          .get(`/api/v1/attachments/${attachment.id}`)
          .set(bearer(alice))
          .expect(200);
        const body = res.body as Attachment;
        return body.thumbnailUrl === null ? null : body;
      });
      const thumbnail = await http()
        .get(withThumbnail.thumbnailUrl ?? '')
        .expect(200);
      expect(thumbnail.headers['content-type']).toBe('image/webp');
      const size = await sharp(thumbnail.body as Buffer).metadata();
      expect(Math.max(size.width, size.height)).toBe(320);
    });

    it('re-encodes photos, dropping EXIF metadata such as the camera and GPS position', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const photo = await sharp({
        create: { width: 32, height: 32, channels: 3, background: '#3366cc' },
      })
        .jpeg()
        .withExif({ IFD0: { Make: 'SecretCameraCo', Model: 'Spy-9000' } })
        .toBuffer();
      expect(photo.includes('SecretCameraCo')).toBe(true);

      const attachment = await uploaded(alice, dm, photo, 'me.jpg');
      const stored = await readFile(await storagePath(attachment.id));
      expect(stored.includes('SecretCameraCo')).toBe(false);
      expect((await sharp(stored).metadata()).exif).toBeUndefined();
    });

    it('re-encodes GIFs, keeping the animation and dropping anything appended', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const frames = await Promise.all(
        ['#ff0000', '#00ff00', '#0000ff'].map((background) =>
          sharp({ create: { width: 40, height: 30, channels: 3, background } })
            .png()
            .toBuffer(),
        ),
      );
      const animation = await sharp(frames, { join: { animated: true } })
        .gif({ delay: [100, 200, 300], loop: 0 })
        .toBuffer();
      const polyglot = Buffer.concat([animation, Buffer.from('<script>alert(1)</script>')]);

      const attachment = await uploaded(alice, dm, polyglot, 'party.gif');
      expect(attachment).toMatchObject({ mimeType: 'image/gif', width: 40, height: 30 });
      const stored = await readFile(await storagePath(attachment.id));
      expect(stored.includes('<script>')).toBe(false);
      expect(await sharp(stored).metadata()).toMatchObject({ pages: 3, delay: [100, 200, 300] });

      // Decompression bomb: 11 frames of 2000 × 2000 (4 MP each, 44 MP in total) in 292 bytes.
      const bomb = gifBomb(2000, 2000, 11);
      const refused = await upload(alice, dm, bomb, 'bomb.gif').expect(422);
      expect((refused.body as { error: { message: string } }).error.message).toMatch(/megapixels/);
    });

    it('detects the type from the content, never from the name or Content-Type', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));

      for (const [data, name, type] of [
        [
          Buffer.from('<html><script>alert(document.cookie)</script></html>'),
          'cat.png',
          'image/png',
        ],
        [
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
          'logo.svg',
          'image/svg+xml',
        ],
        [Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]), 'setup.pdf', 'application/pdf'],
      ] as const) {
        const res = await upload(alice, dm, data, name, type).expect(422);
        expect(codeOf(res)).toBe('UNSUPPORTED_FILE_TYPE');
      }
      // A truncated PNG has the right signature but does not decode.
      const broken = (await png()).subarray(0, 40);
      expect(codeOf(await upload(alice, dm, broken, 'broken.png').expect(422))).toBe(
        'UNSUPPORTED_FILE_TYPE',
      );

      const pdf = await uploaded(alice, dm, Buffer.from('%PDF-1.7\n%…\n'), '../../reports/q3.exe');
      expect(pdf).toMatchObject({
        kind: 'FILE',
        mimeType: 'application/pdf',
        fileName: 'q3.exe.pdf',
      });
      const text = await uploaded(alice, dm, Buffer.from('hello, world\n'), 'notes.txt');
      expect(text).toMatchObject({ kind: 'FILE', mimeType: 'text/plain' });

      const download = await http().get(pdf.url).expect(200);
      expect(download.headers['content-disposition']).toMatch(/^attachment; filename="q3.exe.pdf"/);
    });

    it('enforces size limits per kind and the overall upload limit', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const header = await png();

      const bigImage = Buffer.concat([header, Buffer.alloc(10 * 1024 * 1024)]);
      expect(codeOf(await upload(alice, dm, bigImage, 'big.png').expect(413))).toBe(
        'FILE_TOO_LARGE',
      );
      const huge = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(25 * 1024 * 1024)]);
      expect((await upload(alice, dm, huge, 'huge.pdf')).status).toBe(413);
      expect(await prisma.attachment.count({ where: { uploaderId: alice.id } })).toBe(0);
    });

    it('enforces the per-user storage quota on uploads and forwards', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const sent = await sendWith(bob, dm, [(await uploaded(bob, dm, await png(), 'b.png')).id]);
      // Alice already keeps 2 GiB − 10 bytes (default quota: 2 GiB).
      await prisma.attachment.createMany({
        data: [0, 1].map((index) => ({
          conversationId: dm,
          uploaderId: alice.id,
          kind: 'FILE' as const,
          mimeType: 'application/pdf',
          fileName: `big-${String(index)}.pdf`,
          sizeBytes: 1024 * 1024 * 1024 - 5,
          sha256: '0'.repeat(64),
          storageKey: `attachments/quota-test/${randomUUID()}`,
        })),
      });

      const res = await upload(alice, dm, await png(), 'one-more.png').expect(413);
      expect(codeOf(res)).toBe('STORAGE_QUOTA_EXCEEDED');
      const forward = await http()
        .post(`/api/v1/conversations/${dm}/messages/${sent.id}/forward`)
        .set(bearer(alice))
        .send({ conversationId: dm, clientMessageId: randomUUID() })
        .expect(413);
      expect(codeOf(forward)).toBe('STORAGE_QUOTA_EXCEEDED');
      expect(await prisma.attachment.count({ where: { uploaderId: alice.id } })).toBe(2);
      // Bob is not affected by Alice's usage.
      await uploaded(bob, dm, await png(), 'fine.png');
    });

    it('removes the temporary upload file whatever the outcome', async () => {
      const alice = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const listTmp = () => readdir(UPLOAD_TMP_DIR).catch(() => [] as string[]);
      const before = new Set(await listTmp());
      const leftovers = async () => (await listTmp()).filter((name) => !before.has(name));

      // Rejected by a pipe (bad id) after multer stored the file, by authorization, and by type.
      await http()
        .post('/api/v1/conversations/not-a-uuid/attachments')
        .set(bearer(alice))
        .attach('file', await png(), 'a.png')
        .expect(400);
      await upload(outsider, dm, await png(), 'a.png').expect(404);
      await upload(alice, dm, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), 'a.bin').expect(
        422,
      );
      await http()
        .put('/api/v1/conversations/not-a-uuid/avatar')
        .set(bearer(alice))
        .attach('file', await png(), 'a.png')
        .expect(400);
      await uploaded(alice, dm, await png(), 'ok.png');

      await eventually(async () => ((await leftovers()).length === 0 ? true : null));
    });

    it('hides attachments of expired disappearing messages before the purge', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const attachment = await uploaded(alice, dm, await png(), 'brief.png');
      const message = await sendWith(alice, dm, [attachment.id]);
      const fresh = (
        await http().get(`/api/v1/attachments/${attachment.id}`).set(bearer(bob)).expect(200)
      ).body as Attachment;

      await prisma.message.update({
        where: { id: message.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      await http().get(`/api/v1/attachments/${attachment.id}`).set(bearer(bob)).expect(404);
      await http().get(fresh.url).expect(404);
    });

    it('requires exactly one "file" part, membership, and a reachable peer', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const image = await png();

      const none = await http()
        .post(`/api/v1/conversations/${dm}/attachments`)
        .set(bearer(alice))
        .expect(422);
      expect(codeOf(none)).toBe('VALIDATION_FAILED');
      await http()
        .post(`/api/v1/conversations/${dm}/attachments`)
        .set(bearer(alice))
        .attach('upload', image, 'a.png')
        .expect(400);
      await http()
        .post(`/api/v1/conversations/${dm}/attachments`)
        .attach('file', image, 'a.png')
        .expect(401);
      expect(codeOf(await upload(outsider, dm, image, 'a.png').expect(404))).toBe(
        'CONVERSATION_NOT_FOUND',
      );
      await http().post(`/api/v1/users/${alice.id}/block`).set(bearer(bob)).expect(204);
      expect(codeOf(await upload(alice, dm, image, 'a.png').expect(403))).toBe('USER_BLOCKED');
    });
  });

  describe('access', () => {
    it('keeps an upload private until it is sent, then shares it with members only', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const outsider = await createUser(app);
      const dm = await openDirect(alice, bob);
      const attachment = await uploaded(alice, dm, await png(), 'a.png');

      await http().get(`/api/v1/attachments/${attachment.id}`).set(bearer(bob)).expect(404);
      const message = await sendWith(alice, dm, [attachment.id]);
      expect(message.attachments.map((a) => a.id)).toEqual([attachment.id]);

      const asBob = await http()
        .get(`/api/v1/attachments/${attachment.id}`)
        .set(bearer(bob))
        .expect(200);
      await http()
        .get((asBob.body as Attachment).url)
        .expect(200);
      await http().get(`/api/v1/attachments/${attachment.id}`).set(bearer(outsider)).expect(404);
    });

    it('refuses tampered, reused or expired signatures', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const first = await uploaded(alice, dm, await png(), 'a.png');
      const second = await uploaded(alice, dm, await png(), 'b.png');
      const query = first.url.split('?')[1] ?? '';
      const exp = /exp=(\d+)/.exec(query)?.[1] ?? '';
      const sig = /sig=([\w-]+)/.exec(query)?.[1] ?? '';

      for (const url of [
        `/api/v1/attachments/${first.id}/content`,
        `/api/v1/attachments/${first.id}/content?exp=${exp}&sig=${sig.slice(0, -2)}AA`,
        `/api/v1/attachments/${second.id}/content?${query}`,
        `/api/v1/attachments/${first.id}/thumbnail?${query}`,
        `/api/v1/attachments/${first.id}/content?exp=${String(Number(exp) + 3600)}&sig=${sig}`,
        `/api/v1/attachments/${first.id}/content?exp=1000&sig=${sig}`,
      ]) {
        const res = await http().get(url).expect(403);
        expect(codeOf(res)).toBe('MEDIA_LINK_INVALID');
      }
    });

    it('discards unsent uploads and deletes files with their message', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const dm = await openDirect(alice, bob);
      const draft = await uploaded(alice, dm, await png(), 'draft.png');
      const draftPath = await storagePath(draft.id);

      await http().delete(`/api/v1/attachments/${draft.id}`).set(bearer(bob)).expect(404);
      await http().delete(`/api/v1/attachments/${draft.id}`).set(bearer(alice)).expect(204);
      await eventually(async () => ((await exists(draftPath)) ? null : true));

      const sentFile = await uploaded(alice, dm, await png(), 'sent.png');
      const sentPath = await storagePath(sentFile.id);
      const message = await sendWith(alice, dm, [sentFile.id]);
      await http().delete(`/api/v1/attachments/${sentFile.id}`).set(bearer(alice)).expect(404);

      await http()
        .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
        .set(bearer(alice))
        .expect(204);
      await eventually(async () => ((await exists(sentPath)) ? null : true));
      await http().get(sentFile.url).expect(404);
    });

    it('forwards attachments as independent copies', async () => {
      const alice = await createUser(app);
      const bob = await createUser(app);
      const carol = await createUser(app);
      const source = await openDirect(bob, alice);
      const target = await openDirect(alice, carol);
      const original = await uploaded(bob, source, await png(), 'shared.png');
      const message = await sendWith(bob, source, [original.id]);

      const forwarded = (
        await http()
          .post(`/api/v1/conversations/${source}/messages/${message.id}/forward`)
          .set(bearer(alice))
          .send({ conversationId: target, clientMessageId: randomUUID() })
          .expect(201)
      ).body as { type: string; forwarded: boolean; attachments: Attachment[] };
      expect(forwarded).toMatchObject({ type: 'IMAGE', forwarded: true });
      const copy = forwarded.attachments[0];
      expect(copy?.id).not.toBe(original.id);

      await http()
        .delete(`/api/v1/conversations/${source}/messages/${message.id}`)
        .set(bearer(bob))
        .expect(204);
      const asCarol = await http()
        .get(`/api/v1/attachments/${copy?.id ?? ''}`)
        .set(bearer(carol))
        .expect(200);
      await http()
        .get((asCarol.body as Attachment).url)
        .expect(200);
    });

    it('purges uploads that were never sent', async () => {
      const alice = await createUser(app);
      const dm = await openDirect(alice, await createUser(app));
      const stale = await uploaded(alice, dm, await png(), 'stale.png');
      const fresh = await uploaded(alice, dm, await png(), 'fresh.png');
      const stalePath = await storagePath(stale.id);
      await prisma.attachment.update({
        where: { id: stale.id },
        data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
      });

      expect(await app.get(AttachmentsService).purgeUnattached()).toBeGreaterThanOrEqual(1);
      expect(await prisma.attachment.findUnique({ where: { id: stale.id } })).toBeNull();
      expect(await prisma.attachment.findUnique({ where: { id: fresh.id } })).not.toBeNull();
      await eventually(async () => ((await exists(stalePath)) ? null : true));
    });
  });

  describe('avatars', () => {
    const putAvatar = (user: TestUser, path: string, data: Buffer, name = 'me.png') =>
      http().put(path).set(bearer(user)).attach('file', data, name);

    it('sets, replaces and removes my avatar; the image is public by its random URL', async () => {
      const me = await createUser(app);
      const first = (
        await putAvatar(me, '/api/v1/users/me/avatar', await png(800, 600)).expect(200)
      ).body as { avatarUrl: string };
      expect(first.avatarUrl).toMatch(/^\/api\/v1\/avatars\/[0-9a-f-]{36}\.webp$/);

      const image = await http().get(first.avatarUrl).expect(200);
      expect(image.headers['content-type']).toBe('image/webp');
      expect(image.headers['cache-control']).toContain('immutable');
      const size = await sharp(image.body as Buffer).metadata();
      expect([size.width, size.height]).toEqual([512, 512]);
      const profile = (await http().get('/api/v1/users/me').set(bearer(me)).expect(200)).body as {
        avatarUrl: string;
      };
      expect(profile.avatarUrl).toBe(first.avatarUrl);

      const second = (await putAvatar(me, '/api/v1/users/me/avatar', await png()).expect(200))
        .body as { avatarUrl: string };
      expect(second.avatarUrl).not.toBe(first.avatarUrl);
      await eventually(async () =>
        (await http().get(first.avatarUrl)).status === 404 ? true : null,
      );

      await http().delete('/api/v1/users/me/avatar').set(bearer(me)).expect(204);
      await eventually(async () =>
        (await http().get(second.avatarUrl)).status === 404 ? true : null,
      );
      expect(
        (
          (await http().get('/api/v1/users/me').set(bearer(me)).expect(200)).body as {
            avatarUrl: string | null;
          }
        ).avatarUrl,
      ).toBeNull();

      expect(
        codeOf(
          await putAvatar(me, '/api/v1/users/me/avatar', Buffer.from('%PDF-1.4'), 'a.pdf').expect(
            422,
          ),
        ),
      ).toBe('UNSUPPORTED_FILE_TYPE');
      await http().get('/api/v1/avatars/..%2F..%2Fetc%2Fpasswd').expect(404);
      await http().get(`/api/v1/avatars/${randomUUID()}.webp`).expect(404);
    });

    it('lets group admins set the group avatar, with a timeline entry', async () => {
      const owner = await createUser(app);
      const member = await createUser(app);
      const group = (
        (
          await http()
            .post('/api/v1/conversations')
            .set(bearer(owner))
            .send({ type: 'GROUP', title: 'G', memberIds: [member.id] })
            .expect(201)
        ).body as { id: string }
      ).id;
      const path = `/api/v1/conversations/${group}/avatar`;

      expect(codeOf(await putAvatar(member, path, await png()).expect(403))).toBe(
        'INSUFFICIENT_GROUP_ROLE',
      );
      const set = (await putAvatar(owner, path, await png()).expect(200)).body as {
        avatarUrl: string;
      };
      const detail = (
        await http().get(`/api/v1/conversations/${group}`).set(bearer(member)).expect(200)
      ).body as { avatarUrl: string; lastMessage: { systemEvent: { event: string } } };
      expect(detail.avatarUrl).toBe(set.avatarUrl);
      expect(detail.lastMessage.systemEvent.event).toBe('avatar_changed');

      await http().delete(path).set(bearer(owner)).expect(204);
      await eventually(async () =>
        (await http().get(set.avatarUrl)).status === 404 ? true : null,
      );
    });

    it('deletes the avatar file when the account is deleted', async () => {
      const me = await createUser(app);
      const { avatarUrl } = (
        await putAvatar(me, '/api/v1/users/me/avatar', await png()).expect(200)
      ).body as { avatarUrl: string };
      await http()
        .post('/api/v1/users/me/deactivate')
        .set(bearer(me))
        .send({ password: me.password })
        .expect(204);
      await eventually(async () => ((await http().get(avatarUrl)).status === 404 ? true : null));
    });
  });
});
