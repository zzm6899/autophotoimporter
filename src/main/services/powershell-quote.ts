/**
 * Quote a value as a PowerShell verbatim string.
 *
 * PowerShell treats the typographic quotes U+2018-U+201B exactly like an ASCII
 * apostrophe, so a macOS-style name such as "Zac\u2019s card" would otherwise
 * end the string early and run the rest of the file name as script.
 */
export function psQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/g, '$&$&')}'`;
}
