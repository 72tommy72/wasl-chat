import { contentDisposition, detectFileType, safeFileName } from './file-type';

const bytes = (...values: number[]): Buffer => Buffer.from(values);
const text = (value: string): Buffer => Buffer.from(value, 'utf8');
const riff = (format: string): Buffer =>
  Buffer.concat([text('RIFF'), bytes(0, 0, 0, 0), text(format), bytes(0, 0, 0, 0)]);

describe('detectFileType', () => {
  it.each([
    ['photo.jpg', bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10), 'image/jpeg', 'IMAGE'],
    ['x', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0), 'image/png', 'IMAGE'],
    ['a.gif', text('GIF89a....'), 'image/gif', 'IMAGE'],
    ['a.webp', riff('WEBP'), 'image/webp', 'IMAGE'],
    ['doc.pdf', text('%PDF-1.7\n'), 'application/pdf', 'FILE'],
    ['a.wav', riff('WAVE'), 'audio/wav', 'AUDIO'],
    ['a.ogg', text('OggS\0\u0002'), 'audio/ogg', 'AUDIO'],
    ['a.mp3', text('ID3\u0004'), 'audio/mpeg', 'AUDIO'],
    ['a.mp3', bytes(0xff, 0xfb, 0x90, 0x64), 'audio/mpeg', 'AUDIO'],
    ['a.m4a', Buffer.concat([bytes(0, 0, 0, 0x20), text('ftypM4A ')]), 'audio/mp4', 'AUDIO'],
    ['voice.webm', bytes(0x1a, 0x45, 0xdf, 0xa3, 0x01), 'audio/webm', 'AUDIO'],
    // Candidates: the container's tracks settle video vs audio (media-type.ts).
    ['a.mp4', Buffer.concat([bytes(0, 0, 0, 0x20), text('ftypisom')]), 'video/mp4', 'VIDEO'],
    ['a.3gp', Buffer.concat([bytes(0, 0, 0, 0x20), text('ftyp3gp5')]), 'video/mp4', 'VIDEO'],
    ['a.mov', Buffer.concat([bytes(0, 0, 0, 0x14), text('ftypqt  ')]), 'video/quicktime', 'VIDEO'],
    ['a.zip', bytes(0x50, 0x4b, 0x03, 0x04, 0x14), 'application/zip', 'FILE'],
    [
      'report.docx',
      bytes(0x50, 0x4b, 0x03, 0x04, 0x14),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'FILE',
    ],
    ['notes.txt', text('hello\nworld — ✓\n'), 'text/plain', 'FILE'],
    ['data.csv', text('a,b\n1,2\n'), 'text/csv', 'FILE'],
  ])('recognises %s as %s', (name, head, mimeType, kind) => {
    expect(detectFileType(head, name)).toMatchObject({ mimeType, kind });
  });

  it.each([
    ['page.html', text('<!doctype html><script>alert(1)</script>')],
    ['logo.svg', text('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')],
    ['image.png', text('<svg onload=alert(1)>')], // the extension or MIME a client claims is ignored
    ['app.exe', bytes(0x4d, 0x5a, 0x90, 0)],
    ['binary.txt', bytes(0x68, 0x00, 0x69)],
    ['latin1.txt', bytes(0x63, 0x61, 0x66, 0xe9)],
    ['empty.txt', Buffer.alloc(0)],
    ['photo.heic', Buffer.concat([bytes(0, 0, 0, 0x18), text('ftypheic')])],
    ['photo.avif', Buffer.concat([bytes(0, 0, 0, 0x1c), text('ftypavif')])],
    ['x', bytes(0xff, 0xe1)], // not an MPEG frame header (reserved version)
  ])('refuses %s', (name, head) => {
    expect(detectFileType(head, name)).toBeNull();
  });
});

describe('safeFileName', () => {
  const pdf = { mimeType: 'application/pdf', kind: 'FILE' as const, extension: 'pdf' };
  const jpg = { mimeType: 'image/jpeg', kind: 'IMAGE' as const, extension: 'jpg' };

  it('strips paths, control and reserved characters', () => {
    expect(safeFileName('../../etc/passwd.pdf', pdf)).toBe('passwd.pdf');
    expect(safeFileName('C:\\Users\\me\\report.pdf', pdf)).toBe('report.pdf');
    expect(safeFileName('a\u0000b\u202ec<d>.pdf', pdf)).toBe('abc_d_.pdf');
    expect(safeFileName('   ', pdf)).toBe('file.pdf');
    expect(safeFileName('...', pdf)).toBe('file.pdf');
  });

  it('makes the extension match the detected content', () => {
    expect(safeFileName('invoice.exe', pdf)).toBe('invoice.exe.pdf');
    expect(safeFileName('photo.JPEG', jpg)).toBe('photo.JPEG');
    expect(safeFileName('photo', jpg)).toBe('photo.jpg');
  });

  it('bounds the length, keeping the extension', () => {
    const name = safeFileName(`${'ä'.repeat(300)}.pdf`, pdf);
    expect(Array.from(name)).toHaveLength(200);
    expect(name.endsWith('.pdf')).toBe(true);
  });
});

describe('contentDisposition', () => {
  it('has an ASCII fallback and the exact UTF-8 name', () => {
    expect(contentDisposition('attachment', 'تقرير "Q3".pdf')).toBe(
      `attachment; filename="_____ _Q3_.pdf"; filename*=UTF-8''%D8%AA%D9%82%D8%B1%D9%8A%D8%B1%20%22Q3%22.pdf`,
    );
  });
});
