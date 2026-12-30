/** A jar held in memory, read entry by entry. A dev session compares the build it runs with the one on disk. */
import { inflateRawSync } from "node:zlib";

const END = 0x06054b50;
const ENTRY = 0x02014b50;

interface Entry {
  crc: number;
  method: number;
  packed: number;
  size: number;
  offset: number;
}

export class Jar {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly buf: Buffer) {
    let end = buf.length - 22;
    while (end >= 0 && buf.readUInt32LE(end) !== END) end--;
    if (end < 0) throw new Error("not a jar");
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    if (count === 0xffff || at === 0xffffffff) throw new Error("a zip64 jar");
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(at) !== ENTRY) throw new Error("a damaged jar");
      const nameLength = buf.readUInt16LE(at + 28);
      const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
      if (!name.endsWith("/")) {
        this.entries.set(name, {
          method: buf.readUInt16LE(at + 10),
          crc: buf.readUInt32LE(at + 16),
          packed: buf.readUInt32LE(at + 20),
          size: buf.readUInt32LE(at + 24),
          offset: buf.readUInt32LE(at + 42),
        });
      }
      at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  crc(name: string): number | undefined {
    return this.entries.get(name)?.crc;
  }

  read(name: string): Buffer | undefined {
    const e = this.entries.get(name);
    if (!e) return undefined;
    const start = e.offset + 30 + this.buf.readUInt16LE(e.offset + 26) + this.buf.readUInt16LE(e.offset + 28);
    const raw = this.buf.subarray(start, start + e.packed);
    if (e.method === 0) return raw;
    if (e.method === 8) return inflateRawSync(raw);
    throw new Error(`${name} is packed in a way this reader doesn't know (${e.method})`);
  }

  text(name: string): string | undefined {
    return this.read(name)?.toString("utf8");
  }

  /** Names whose content differs, or that only one of the two jars has. */
  differences(other: Jar): { changed: string[]; added: string[]; removed: string[] } {
    const changed: string[] = [];
    const added: string[] = [];
    for (const [name, e] of other.entries) {
      const mine = this.entries.get(name);
      if (!mine) added.push(name);
      else if (mine.crc !== e.crc || mine.size !== e.size) changed.push(name);
    }
    return { changed, added, removed: this.names().filter((name) => !other.entries.has(name)) };
  }
}
