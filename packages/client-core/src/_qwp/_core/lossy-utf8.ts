// Keeps a leading U+FEFF, as the strict decoder of bytes.ts does and for the
// same reason: the text is length-delimited, not a stream with a signature.
const LOSSY_UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Decodes text QuestDB may send as malformed UTF-8, with U+FFFD for each
 * malformed sequence, as a browser decodes the bytes of a VARCHAR in `/exec`'s
 * answer.
 *
 * QuestDB stores a VARCHAR as the bytes it was sent, without checking that they
 * are UTF-8: what an ILP sender or a CSV import wrote in Latin-1 keeps its
 * Latin-1 bytes, which the server returns unchanged. SYMBOL values and error
 * messages are UTF-16 on the server, which sends half of a surrogate pair, such
 * as `left()` leaves when it cuts a string inside an emoji, as three bytes that
 * are not UTF-8 either. Both are data, not a malformed frame. Refusing them
 * failed the query with the same bytes each time a reconnecting session sent it
 * again, until the session gave up. Names, which are always valid UTF-8, are
 * read with the strict decoder.
 *
 * Deliberately not re-exported from the `_core` barrel, so it stays out of
 * both public packages.
 *
 * @internal
 */
export function decodeLossyUtf8(value: Uint8Array): string {
  return LOSSY_UTF8_DECODER.decode(value);
}
