/** Compile Java text into a jar for a test: only a JDK is needed, and library types are stubs left out of the jar. */
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";

const tool = (name: string): string => (process.env["JAVA_HOME"] ? join(process.env["JAVA_HOME"], "bin", name) : name);
export const hasJavac = spawnSync(tool("javac"), ["-version"]).status === 0;

/** A jar of stored entries. */
export function zip(files: Record<string, Buffer | string>): Buffer {
  const parts: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const path = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    head.copy(entry, 14, 12, 30);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(offset, 42);
    parts.push(head, path, data);
    index.push(entry, path);
    offset += 30 + path.length + data.length;
  }
  const end = Buffer.alloc(22);
  const table = Buffer.concat(index);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(table.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, table, end]);
}

/** Stubs compiled already, by folder and content. */
const libraries = new Map<string, Promise<string>>();

/** `sources` and `stubs` are file path → Java text; `resources` go into the jar as they are. */
export async function buildJar(root: string, sources: Record<string, string>, stubs: Record<string, string> = {}, resources: Record<string, string> = {}): Promise<Buffer> {
  const dir = mkdtempSync(join(root, "build-"));
  const compile = async (files: Record<string, string>, out: string, ...options: string[]): Promise<string> => {
    const paths = Object.entries(files).map(([name, text]) => {
      const path = join(dir, `${out}-src`, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      return path;
    });
    mkdirSync(join(dir, out));
    if (paths.length) await promisify(execFile)(tool("javac"), ["--release", "17", "-g", ...options, "-d", join(dir, out), ...paths]);
    return join(dir, out);
  };
  const key = JSON.stringify([root, stubs]);
  if (!libraries.has(key)) libraries.set(key, compile(stubs, "stubs"));
  const library = await libraries.get(key)!;
  const classes = await compile(sources, "classes", "-cp", library);
  const files = readdirSync(classes, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  return zip({ ...resources, ...Object.fromEntries(files.map((f) => [relative(classes, f).replaceAll("\\", "/"), readFileSync(f)])) });
}
