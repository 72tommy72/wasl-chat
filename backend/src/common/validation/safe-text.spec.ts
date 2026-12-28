import { validateSync } from 'class-validator';

import { SafeText } from './safe-text';

class Sample {
  @SafeText()
  name?: unknown;

  @SafeText({ multiline: true })
  bio?: unknown;
}

const errorsFor = (values: Partial<Sample>): string[] =>
  validateSync(Object.assign(new Sample(), values)).map((error) => error.property);

describe('SafeText', () => {
  it.each([
    ['plain Latin', 'Mohamed Hatem'],
    ['Arabic', 'محمد حاتم'],
    ['mixed direction with marks', 'Team \u200Fفريق\u200E 2'],
    ['emoji with joiners', 'Family 👨\u200D👩\u200D👧'],
    ['Persian with ZWNJ', 'می\u200Cخواهم'],
  ])('accepts %s', (_label, name) => {
    expect(errorsFor({ name })).toEqual([]);
  });

  it.each([
    ['a right-to-left override', 'admin\u202Egnp.exe'],
    ['a directional isolate', '\u2067evil\u2069'],
    ['a NUL', 'a\u0000b'],
    ['a C1 control', 'a\u0085b'],
    ['a newline in a single-line field', 'line one\nline two'],
    ['a line separator', 'a\u2028b'],
    ['escape sequences', '\u001B[31mred'],
  ])('refuses %s', (_label, name) => {
    expect(errorsFor({ name })).toEqual(['name']);
  });

  it('allows line breaks and tabs only in multi-line fields', () => {
    expect(errorsFor({ bio: 'line one\r\nline two\tend' })).toEqual([]);
    expect(errorsFor({ bio: 'bad\u202Eoverride' })).toEqual(['bio']);
    expect(errorsFor({ bio: 'bell\u0007' })).toEqual(['bio']);
  });

  it('leaves type checks to other validators', () => {
    expect(errorsFor({ name: 42, bio: null })).toEqual([]);
  });
});
