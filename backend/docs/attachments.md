# Attachments and avatars

## Flow

1. `POST /api/v1/conversations/:id/attachments` (multipart, one part named `file`) returns an
   `AttachmentDto`. Until it is sent, the upload is private to its uploader.
2. `POST /api/v1/conversations/:id/messages` with `attachmentIds: [...]` attaches up to 10
   uploads to a message. From then on, every member of the conversation can download them.
3. Uploads that are not sent within 24 hours are purged (`AttachmentsService.purgeUnattached`,
   scheduled by the maintenance queue). `DELETE /api/v1/attachments/:id` discards one earlier.

## What is accepted

The type is detected from the file's **content** (magic bytes). The client's `Content-Type` and
the file name are never trusted (`src/attachments/file-type.ts`).

| Kind  | Formats                                                    | Max size |
| ----- | ---------------------------------------------------------- | -------- |
| IMAGE | JPEG, PNG, GIF, WebP (≤ 40 megapixels)                     | 10 MB    |
| AUDIO | MP3, M4A, OGG, WAV, WebM (voice notes)                     | 25 MB    |
| VIDEO | MP4 (incl. 3GPP, M4V), QuickTime MOV, WebM                 | 100 MB   |
| FILE  | PDF, ZIP, DOCX/XLSX/PPTX, plain text (UTF-8 .txt/.csv/.md) | 25 MB    |

- Everything else is refused with `422 UNSUPPORTED_FILE_TYPE`. That includes **SVG** (it can
  contain scripts), HTML, executables, HEIC/AVIF, and files whose signature does not match any
  format.
- A file over its kind's limit gets `413 FILE_TOO_LARGE`. The upload itself is cut off at 100 MB
  (the largest limit) while streaming, so an oversized body is never buffered.
- **Media containers are parsed, not just sniffed** (`src/media/media-probe.ts`, no ffmpeg):
  - MP4/MOV (ISO boxes `moov`, `mvhd`, `trak`, `tkhd`, `hdlr`) and WebM (EBML `Segment`, `Info`,
    `Tracks`) are walked to find their tracks. **A container with a video track is a VIDEO, one
    with audio only is AUDIO** (an `.mp4` voice memo is audio), and one with no usable track —
    a truncated file, a forged header — is refused.
  - Duration (`durationMs`) comes from `mvhd` or the WebM `Duration`; WAV from its header. Width
    and height come from the video track, with the rotation matrix applied (a portrait phone
    video is 240×320, not 320×240). Recorders that write no duration (live WebM) give `null`.
  - Only headers are read, with bounds checks on every box and element: top-level boxes are
    skipped by size, the movie box is read only if under 32 MB, and WebM is parsed from its first
    2 MB. The file is never loaded whole.
- Images must decode. A truncated or forged image is refused, and so is anything above
  40 megapixels (a decompression-bomb guard).

## Processing

- Uploads stream to a temporary file (multer disk storage), never into memory. The temporary file
  is deleted when the request ends, however it ends: an interceptor removes it even when a pipe
  (bad id) or authorization rejects the request after multer stored it (tested). A sweeper
  removes temporary files older than 30 minutes (crash leftovers).
- **Photos are re-encoded** (JPEG/PNG/WebP, with sharp/libvips).
  - This applies the EXIF orientation and drops all metadata: GPS position, camera serial,
    embedded thumbnails (tested).
  - It also guarantees the stored bytes are a real image, not a polyglot file.
  - GIFs are re-encoded too, keeping the animation (frames, delays, loop count) and dropping
    comments, application extensions and anything appended after the image (tested with a
    GIF/HTML polyglot).
  - Decompression bombs: at most 40 megapixels, counted over all frames of an animation, and
    checked from the header before any frame is decoded (tested with a 292-byte GIF that would
    decode to 44 megapixels).
- **File names are sanitised:**
  - path components, control and bidi-override characters, and reserved characters are removed;
  - names are limited to 200 characters;
  - the extension must match the detected type: `invoice.exe` holding a PDF is offered as
    `invoice.exe.pdf`.
- Files are stored under random server-generated keys (`attachments/2026/10/<uuid>`), with their
  SHA-256 recorded.
- **Thumbnails:** a 320 px WebP is generated after an image upload by a durable `media` job
  (deduplicated per attachment; in-process when Redis is down). `thumbnailUrl` stays `null` until
  it exists.
- **Video posters:** the server does not decode video. The client, which already plays it, takes
  a frame and uploads it with `PUT /api/v1/attachments/:id/thumbnail` (multipart `file`, an image
  up to 10 MB). It is decoded and re-encoded like any image into a 320 px WebP thumbnail; a second
  poster replaces the first. Only the uploader, only for a VIDEO, only before it is sent (404 or
  `422 UNSUPPORTED_FILE_TYPE` otherwise).

## Malware scanning

With `MALWARE_SCANNER=clamav`, every upload that is not an image is streamed to **clamd** (TCP
`zINSTREAM`, `CLAMAV_HOST`:`CLAMAV_PORT`, default port 3310) **before it is stored**. Images are
not scanned: they are decoded and re-encoded, so no foreign bytes are ever stored.

| clamd answer                              | Response                       | Log / metric                          |
| ----------------------------------------- | ------------------------------ | ------------------------------------- |
| `stream: OK`                              | upload continues               | `chat_malware_scans_total{clean}`     |
| `stream: <signature> FOUND`               | `422 MALWARE_DETECTED`         | `malware_detected` with the signature |
| error, timeout (60 s), connection refused | `503 SCAN_UNAVAILABLE` (retry) | `unavailable`                         |

- **Fail closed:** while the scanner is down, non-image uploads are refused rather than stored
  unscanned. Images keep working.
- clamd's `StreamMaxLength` must be at least 100 MB (the video limit); above it clamd answers an
  error and the upload gets 503. Its default is 25 MB.
- Files are scanned once, at upload. Signatures published later do not rescan stored files.

## Downloads: signed URLs

Browsers cannot send an `Authorization` header from `<img src>` or a download link, so
attachment URLs carry their own proof, like S3 pre-signed URLs:

```
/api/v1/attachments/<id>/content?exp=1790884800&sig=<HMAC-SHA256(path, exp)>
```

- URLs are issued only in responses the caller was authorized to see: the message history, the
  realtime push, the upload response, and `GET /api/v1/attachments/:id`, which re-checks
  membership and returns fresh URLs.
- They expire after 1–2 hours. Expiry is rounded up to the hour, so a URL stays stable for an
  hour and caches can reuse it.
- `GET /api/v1/attachments/:id/thumbnail` serves the thumbnail or video poster the same way.
- The signature covers the exact path. It cannot be reused for another attachment or for the
  thumbnail, and changing `exp` invalidates it. All of this is tested and answered with
  `403 MEDIA_LINK_INVALID`.
- Deleting the message deletes the attachment rows at once, so existing URLs stop working.
- The secret is `MEDIA_URL_SECRET`, or one derived from `JWT_ACCESS_SECRET` when unset.

Downloads are served so that browsers never treat user content as a page:

- `Content-Type` is the detected type, with `X-Content-Type-Options: nosniff`;
- `Content-Security-Policy: default-src 'none'; sandbox`;
- `Content-Disposition` is `inline` for images, audio and video (so players stream them) and
  `attachment` for everything else, with an RFC 5987 UTF-8 file name;
- `Cache-Control: private, max-age=3600`.

**Seeking and caching** (RFC 9110), for audio and video players and for browser caches:

- `ETag` is the file's SHA-256 (a strong validator: stored bytes never change for a key), and
  `Accept-Ranges: bytes` is sent.
- `Range: bytes=0-99`, `bytes=500-` and `bytes=-500` get `206` with `Content-Range`; a range
  outside the file gets `416` with `Content-Range: bytes */<size>`. Several ranges in one
  request are answered with the whole file (allowed by the standard).
- `If-Range` with the current ETag allows the range; any other value gets the whole file.
- `If-None-Match` with the current ETag gets `304`.
- With S3, the range is passed to the bucket (`GetObject` with `Range`), so a seek never
  downloads the whole object. Thumbnails are served whole (no ETag, no ranges).

## Deletion

- **Deleting a message** deletes its attachment rows in the same transaction. The storage keys are
  then published as `storage.orphaned`, and the storage module deletes the files.
- **Forwarding** copies the files, so deleting either message never affects the other.

## Avatars

| Endpoint                                  | Who                    |
| ----------------------------------------- | ---------------------- |
| `PUT /api/v1/users/me/avatar` (multipart) | me                     |
| `DELETE /api/v1/users/me/avatar`          | me                     |
| `PUT /api/v1/conversations/:id/avatar`    | group admins and owner |
| `DELETE /api/v1/conversations/:id/avatar` | group admins and owner |
| `GET /api/v1/avatars/<uuid>.webp`         | anyone with the URL    |

- Avatars are re-encoded to a 512×512 WebP. Images only, up to 5 MB.
- Every upload gets a new random key. The URL is a capability (unguessable, 122 random bits) and
  is served with `Cache-Control: immutable`.
- Replacing or removing an avatar deletes the old file, so old URLs stop working. Deleting an
  account deletes its avatar file too (GDPR erasure).
- A group avatar change leaves an `avatar_changed` entry in the timeline.

## Storage

`StorageService` is the interface (`putFile`, `putBuffer`, `open` with an optional byte range,
`copy`, `delete`). `STORAGE_DRIVER` picks the implementation:

- **`local`** (default): files under `STORAGE_LOCAL_DIR`, written under a temporary name and
  renamed atomically. Keys are validated, and any path outside the root is refused. With several
  API instances, the directory must be shared storage.
- **`s3`**: any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2…) through the
  AWS SDK v3. Settings: `S3_BUCKET` (required), `S3_REGION`, `S3_ENDPOINT` (non-AWS services),
  `S3_FORCE_PATH_STYLE` (MinIO and most emulators), `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`
  (otherwise the AWS default chain: IAM role, environment, profile).
  - **The bucket stays private.** Downloads still go through the API, which checks the signed
    URL and adds the security headers above; no bucket URL ever reaches a client.
  - Files over 8 MiB are uploaded in parts, several at a time. Copies (forwarding) happen inside
    the bucket (`CopyObject`). Deletes are batched (`DeleteObjects`, 1,000 keys per request).
  - A missing object maps to the same `StorageObjectNotFoundError` as on disk.
  - The media e2e suite (uploads, posters, ranges, forwarding, deletion) runs against both
    drivers, S3 through an emulator (moto, started by `npm run infra:up` on port 9000).

Both drivers:

- **Quota:** every user may keep `STORAGE_QUOTA_BYTES` of attachments (default 2 GiB; 0
  disables it), counting uploads and forwarded copies. Over it, uploads and forwards with
  attachments answer `413 STORAGE_QUOTA_EXCEEDED`. Deleting messages frees space. The check is
  an indexed `SUM` per upload; concurrent uploads can overshoot by at most the files in flight.
- **Expiry:** attachments of a disappearing message stop being served at `expires_at`, even
  before the purge job removes them (metadata and signed URLs answer 404).
- **Not implemented:**
  - server-side video transcoding or frame extraction (posters come from the client; clients
    play the uploaded format);
  - resumable or direct-to-bucket uploads (uploads stream through the API, up to 100 MB);
  - moving existing files between drivers (switching `STORAGE_DRIVER` needs a copy of the
    stored keys).
