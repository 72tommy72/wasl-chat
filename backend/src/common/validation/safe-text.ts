import { ValidateBy, type ValidationOptions } from 'class-validator';

/**
 * Characters refused in names and titles shown to other users:
 * - C0/C1 control characters (invisible, break layouts and terminals),
 * - bidirectional embeddings, overrides and isolates (U+202A–U+202E, U+2066–U+2069), which can
 *   make a name display as something else ("Trojan Source"-style spoofing),
 * - line and paragraph separators.
 * Left alone: the directional marks LRM, RLM and ALM, and joiners (ZWJ/ZWNJ), which mixed
 * Arabic/Latin text, Persian and emoji sequences legitimately need.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SINGLE_LINE_UNSAFE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
/** The same, but tab, line feed and carriage return are allowed (bios, descriptions). */
const MULTI_LINE_UNSAFE =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

export function SafeText(
  options: { multiline?: boolean } = {},
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  const unsafe = options.multiline === true ? MULTI_LINE_UNSAFE : SINGLE_LINE_UNSAFE;
  return ValidateBy(
    {
      name: 'safeText',
      validator: {
        validate: (value: unknown) => typeof value !== 'string' || !unsafe.test(value),
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must not contain control or bidirectional override characters`,
      },
    },
    validationOptions,
  );
}
