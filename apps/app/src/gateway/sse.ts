export type ServerSentEvent = {
  /** Empty when the stream gives no `event:` line. */
  event: string;
  data: string;
};

/**
 * Incremental parser for text/event-stream. Chunks may end anywhere: inside a line, between
 * CR and LF, or inside a UTF-8 character.
 */
export class SseParser {
  readonly #decoder = new TextDecoder();
  #text = '';
  #event = '';
  #data: string[] = [];

  /** Returns the events that this chunk completes. */
  push(chunk: Uint8Array): ServerSentEvent[] {
    this.#text += this.#decoder.decode(chunk, { stream: true });
    return this.#drain(false);
  }

  /** Call once after the last chunk: also returns an event whose final blank line is missing. */
  end(): ServerSentEvent[] {
    this.#text += this.#decoder.decode();
    const out = this.#drain(true);
    if (this.#text) this.#line(this.#text);
    this.#text = '';
    this.#dispatch(out);
    return out;
  }

  #drain(final: boolean): ServerSentEvent[] {
    const out: ServerSentEvent[] = [];
    let start = 0;
    for (;;) {
      const eol = /[\r\n]/g;
      eol.lastIndex = start;
      const at = eol.exec(this.#text)?.index;
      if (at === undefined) break;
      const cr = this.#text[at] === '\r';
      // A CR at the end of a chunk may be the first half of a CRLF.
      if (cr && at + 1 === this.#text.length && !final) break;
      const line = this.#text.slice(start, at);
      start = at + (cr && this.#text[at + 1] === '\n' ? 2 : 1);
      if (line === '') this.#dispatch(out);
      else this.#line(line);
    }
    this.#text = this.#text.slice(start);
    return out;
  }

  #line(line: string): void {
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.#event = value;
    else if (field === 'data') this.#data.push(value);
    // Comments (an empty field name), id and retry are not needed here.
  }

  #dispatch(out: ServerSentEvent[]): void {
    if (this.#data.length > 0) out.push({ event: this.#event, data: this.#data.join('\n') });
    this.#event = '';
    this.#data = [];
  }
}
