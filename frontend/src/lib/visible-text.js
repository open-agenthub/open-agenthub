// Text of a tool call as a person has to read it before allowing it: characters that show nothing or
// change the order of what follows are written out, the way Claude Code writes them in its own
// dialog. Without this "a<U+202E>b" reads in another order than the shell runs it, and a zero-width
// or no-break space inside a word is not seen at all. Tab, line feed and the plain space stay.
const HIDDEN = /(?![\t\n ])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/gu
// The one selector that asks for the coloured form of the emoji before it.
const EMOJI = /(\p{Extended_Pictographic})<U\+FE0F>/gu

export function visibleText(text) {
  return String(text ?? '')
    .replace(HIDDEN, char => `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`)
    .replace(EMOJI, '$1\uFE0F')
}
