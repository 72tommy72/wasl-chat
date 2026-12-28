import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import request from 'supertest';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { StorageObjectNotFoundError, StorageService } from '../../src/storage/storage.service';
import { bearer, createUser, type TestUser } from '../utils/auth';
import { eventually } from '../utils/eventually';
import { createTestBucket, s3Config } from '../utils/s3';
import { createTestApp } from '../utils/test-app';

interface Attachment {
  id: string;
  kind: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  url: string;
  thumbnailUrl: string | null;
}

const fixture = (name: string) => readFile(join(__dirname, '..', 'fixtures', 'media', name));
const codeOf = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

/** Binary bodies as Buffers, whatever their content type. */
function binary(res: request.Response, done: (error: Error | null, body: Buffer) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => {
    done(null, Buffer.concat(chunks));
  });
}

/**
 * Audio and video attachments, posters, and downloads with ranges and validators: once with the
 * local disk and once with an S3-compatible bucket, through the same API.
 */
describe.each(['local', 's3'] as const)('Media attachments with %s storage (e2e)', (driver) => {
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());

  const directBetween = async (a: TestUser, b: TestUser) =>
    (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(a))
          .send({ type: 'DIRECT', userId: b.id })
          .expect(201)
      ).body as { id: string }
    ).id;

  const upload = async (user: TestUser, conversationId: string, name: string, data?: Buffer) =>
    http()
      .post(`/api/v1/conversations/${conversationId}/attachments`)
      .set(bearer(user))
      .attach('file', data ?? (await fixture(name)), { filename: name });

  /** Uploads a fixture; the request runs when awaited (supertest requests are thenables). */
  const uploaded = async (user: TestUser, conversationId: string, name: string) => {
    const res = await upload(user, conversationId, name);
    if (res.status !== 201)
      throw new Error(`${name}: ${String(res.status)} ${JSON.stringify(res.body)}`);
    return res.body as Attachment;
  };

  const send = async (user: TestUser, conversationId: string, attachmentIds: string[]) =>
    (
      await http()
        .post(`/api/v1/conversations/${conversationId}/messages`)
        .set(bearer(user))
        .send({ clientMessageId: randomUUID(), attachmentIds })
        .expect(201)
    ).body as { id: string; type: string; attachments: Attachment[] };

  const download = (url: string) => http().get(url).buffer(true).parse(binary);

  beforeAll(async () => {
    if (driver === 'local') {
      app = await createTestApp();
      return;
    }
    const config = s3Config(await createTestBucket());
    app = await createTestApp({
      override: (builder) => builder.overrideProvider(ConfigService).useValue(config),
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('stores videos with duration and size, and takes a poster as their thumbnail', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await directBetween(alice, bob);

    const video = await uploaded(alice, dm, 'clip.mp4');
    expect(video).toMatchObject({
      kind: 'VIDEO',
      mimeType: 'video/mp4',
      durationMs: 1500,
      width: 320,
      height: 240,
      thumbnailUrl: null,
    });
    expect(await uploaded(alice, dm, 'portrait.mp4')).toMatchObject({ width: 240, height: 320 });

    const poster = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 10, g: 120, b: 200 } },
    })
      .jpeg()
      .toBuffer();
    const setPoster = (user: TestUser, id: string, data: Buffer, name = 'frame.jpg') =>
      http()
        .put(`/api/v1/attachments/${id}/thumbnail`)
        .set(bearer(user))
        .attach('file', data, { filename: name });

    await setPoster(bob, video.id, poster).expect(404); // not their upload
    expect(
      codeOf(await setPoster(alice, video.id, Buffer.from('not an image'), 'x.jpg').expect(422)),
    ).toBe('UNSUPPORTED_FILE_TYPE');
    const withPoster = (await setPoster(alice, video.id, poster).expect(200)).body as Attachment;
    expect(withPoster.thumbnailUrl).not.toBeNull();
    // A second poster replaces the first.
    const replaced = (await setPoster(alice, video.id, poster).expect(200)).body as Attachment;
    const thumbnail = await download(replaced.thumbnailUrl ?? '').expect(200);
    expect(thumbnail.headers['content-type']).toBe('image/webp');
    const size = await sharp(thumbnail.body as Buffer).metadata();
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(320);

    const image = await uploaded(alice, dm, 'clip.webm');
    expect(image.kind).toBe('VIDEO');
    const voice = await uploaded(alice, dm, 'voice.m4a');
    expect(codeOf(await setPoster(alice, voice.id, poster).expect(422))).toBe(
      'UNSUPPORTED_FILE_TYPE',
    );

    const message = await send(alice, dm, [video.id]);
    expect(message.type).toBe('VIDEO');
    expect(message.attachments[0]?.thumbnailUrl).not.toBeNull();
    await setPoster(alice, video.id, poster).expect(404); // sent: no longer editable
  });

  it('tells audio from video by the tracks in the container', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await directBetween(alice, bob);

    const m4a = await uploaded(alice, dm, 'voice.m4a');
    expect(m4a).toMatchObject({ kind: 'AUDIO', mimeType: 'audio/mp4', width: null });
    expect(m4a.durationMs).toBeGreaterThanOrEqual(1950);
    const voice = await uploaded(alice, dm, 'voice.webm');
    expect(voice).toMatchObject({ kind: 'AUDIO', mimeType: 'audio/webm' });
    expect(voice.durationMs).toBeGreaterThanOrEqual(2450);
    expect(await uploaded(alice, dm, 'recorded.webm')).toMatchObject({
      kind: 'AUDIO',
      durationMs: null,
    });
    expect(await uploaded(alice, dm, 'tone.wav')).toMatchObject({
      kind: 'AUDIO',
      durationMs: 1250,
    });
    expect(await uploaded(alice, dm, 'clip.webm')).toMatchObject({
      kind: 'VIDEO',
      mimeType: 'video/webm',
      width: 320,
      height: 180,
    });
    expect(await uploaded(alice, dm, 'clip.mov')).toMatchObject({
      kind: 'VIDEO',
      mimeType: 'video/quicktime',
    });

    // A file that starts like an MP4 but has no movie inside.
    const clip = await fixture('clip.mp4');
    const broken = await upload(alice, dm, 'broken.mp4', clip.subarray(0, 200));
    expect(broken.status).toBe(422);
    expect(codeOf(broken)).toBe('UNSUPPORTED_FILE_TYPE');

    expect((await send(alice, dm, [m4a.id])).type).toBe('AUDIO');
  });

  it('serves byte ranges, entity tags and 304s for seeking players and caches', async () => {
    const [alice, bob] = await Promise.all([createUser(app), createUser(app)]);
    const dm = await directBetween(alice, bob);
    const original = await fixture('clip.mp4');
    const [sent] = (await send(alice, dm, [(await uploaded(alice, dm, 'clip.mp4')).id]))
      .attachments;
    const url = sent?.url ?? '';

    const whole = await download(url).expect(200);
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(whole.headers['content-type']).toBe('video/mp4');
    expect(whole.headers['content-disposition']).toMatch(/^inline;/);
    expect(whole.headers['content-security-policy']).toContain('sandbox');
    expect((whole.body as Buffer).equals(original)).toBe(true);
    const etag = String(whole.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const first = await download(url).set('Range', 'bytes=0-99').expect(206);
    expect(first.headers['content-range']).toBe(`bytes 0-99/${String(original.length)}`);
    expect(first.headers['content-length']).toBe('100');
    expect((first.body as Buffer).equals(original.subarray(0, 100))).toBe(true);

    const tail = await download(url).set('Range', 'bytes=-10').expect(206);
    expect((tail.body as Buffer).equals(original.subarray(original.length - 10))).toBe(true);

    const outside = await download(url)
      .set('Range', `bytes=${String(original.length)}-`)
      .expect(416);
    expect(outside.headers['content-range']).toBe(`bytes */${String(original.length)}`);

    await download(url).set('If-None-Match', etag).expect(304);
    // A stale validator in If-Range: the whole (new) representation, not a range of it.
    const stale = await download(url)
      .set('Range', 'bytes=0-9')
      .set('If-Range', '"stale"')
      .expect(200);
    expect((stale.body as Buffer).length).toBe(original.length);
    await download(url).set('Range', 'bytes=0-9').set('If-Range', etag).expect(206);
    // Several ranges are allowed to be ignored: the whole file.
    await download(url).set('Range', 'bytes=0-1,5-6').expect(200);
  });

  it('copies files when forwarding and removes them with the message', async () => {
    const [alice, bob, carol] = await Promise.all([
      createUser(app),
      createUser(app),
      createUser(app),
    ]);
    const dm = await directBetween(alice, bob);
    const other = await directBetween(alice, carol);
    const message = await send(alice, dm, [(await uploaded(alice, dm, 'voice.webm')).id]);

    const forwarded = (
      await http()
        .post(`/api/v1/conversations/${dm}/messages/${message.id}/forward`)
        .set(bearer(alice))
        .send({ conversationId: other, clientMessageId: randomUUID() })
        .expect(201)
    ).body as { attachments: Attachment[] };
    const copy = forwarded.attachments[0];
    await download(copy?.url ?? '').expect(200);

    const prisma = app.get(PrismaService);
    const storage = app.get(StorageService);
    const original = await prisma.attachment.findFirstOrThrow({ where: { messageId: message.id } });
    await http()
      .delete(`/api/v1/conversations/${dm}/messages/${message.id}`)
      .set(bearer(alice))
      .expect(204);
    await eventually(async () => {
      try {
        (await storage.open(original.storageKey)).stream.destroy();
        return null;
      } catch (error: unknown) {
        return error instanceof StorageObjectNotFoundError ? true : null;
      }
    });
    // The forwarded copy is independent of the original.
    await download(copy?.url ?? '').expect(200);
  });
});
