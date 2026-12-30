/**
 * Reads what hot swapping needs from a compiled class: its shape, each method's code in a
 * form that doesn't depend on constant-pool order or line numbers, and what that code
 * calls. Two builds of an unedited method read the same here even though their bytes differ.
 */

/** A method or field another class (or this one) names. */
export interface MemberRef {
  owner: string;
  name: string;
  desc: string;
}

/** What one method's code does that decides when other code runs. */
export interface MethodUses {
  calls: MemberRef[];
  /** Functions made from a lambda or method reference: which interface they become, and what they run. */
  lambdas: Array<{ type: string; params: string; target: MemberRef }>;
}

export interface MethodInfo {
  name: string;
  desc: string;
  flags: number;
  /** Everything about the method except its code: signature, exceptions, visible annotations. */
  traits: string;
  /** Internal names of the annotations on it, visible or not. */
  annotations: string[];
  /** The code, normalized; undefined for an abstract or native method. */
  code: () => { text: string; uses: MethodUses } | undefined;
}

export interface ClassInfo {
  name: string;
  superName: string | undefined;
  interfaces: string[];
  flags: number;
  /** The JVM refuses to redefine a class whose shape differs. */
  shape: string;
  traits: string;
  annotations: string[];
  methods: MethodInfo[];
  /** Every class its code or signatures name. */
  classRefs: string[];
}

export const ACC_PRIVATE = 0x2;
export const ACC_STATIC = 0x8;

type Constant = { tag: number; a: number; b: number; text?: string };

/**
 * Attributes that don't change what the class does. Bootstrap methods are read where they are used;
 * inner classes list whatever is mentioned; type annotations carry code offsets.
 */
const IGNORED = new Set([
  "SourceFile",
  "SourceDebugExtension",
  "InnerClasses",
  "BootstrapMethods",
  "Synthetic",
  "Deprecated",
  "Code",
  "RuntimeInvisibleAnnotations",
  "RuntimeInvisibleParameterAnnotations",
  "RuntimeVisibleTypeAnnotations",
  "RuntimeInvisibleTypeAnnotations",
]);

class Reader {
  at = 0;
  constructor(readonly buf: Buffer) {}
  u1(): number {
    return this.buf[this.at++]!;
  }
  u2(): number {
    const v = this.buf.readUInt16BE(this.at);
    this.at += 2;
    return v;
  }
  u4(): number {
    const v = this.buf.readUInt32BE(this.at);
    this.at += 4;
    return v;
  }
  take(n: number): Buffer {
    const part = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return part;
  }
}

class Pool {
  private readonly items: Array<Constant | undefined> = [undefined];
  bootstraps: Array<{ method: number; args: number[] }> = [];

  constructor(r: Reader) {
    const count = r.u2();
    while (this.items.length < count) {
      const tag = r.u1();
      switch (tag) {
        case 1:
          // Latin-1 keeps every byte apart; a lossy decode could make two texts look equal.
          this.items.push({ tag, a: 0, b: 0, text: r.take(r.u2()).toString("latin1") });
          break;
        case 3:
        case 4:
          this.items.push({ tag, a: r.u4(), b: 0 });
          break;
        case 5:
        case 6:
          this.items.push({ tag, a: r.u4(), b: r.u4() }, undefined);
          break;
        case 7:
        case 8:
        case 16:
        case 19:
        case 20:
          this.items.push({ tag, a: r.u2(), b: 0 });
          break;
        case 9:
        case 10:
        case 11:
        case 12:
        case 17:
        case 18:
          this.items.push({ tag, a: r.u2(), b: r.u2() });
          break;
        case 15:
          this.items.push({ tag, a: r.u1(), b: r.u2() });
          break;
        default:
          throw new Error(`unknown constant ${tag}`);
      }
    }
  }

  private get(i: number): Constant {
    const c = this.items[i];
    if (!c) throw new Error(`no constant ${i}`);
    return c;
  }

  utf(i: number): string {
    return this.get(i).text!;
  }

  /** The text a class, string, module or method type refers to. */
  named(i: number): string {
    return this.utf(this.get(i).a);
  }

  optional(i: number): string {
    return i === 0 ? "-" : this.named(i);
  }

  nameAndType(i: number): { name: string; desc: string } {
    const c = this.get(i);
    return { name: this.utf(c.a), desc: this.utf(c.b) };
  }

  member(i: number): MemberRef {
    const c = this.get(i);
    return { owner: this.named(c.a), ...this.nameAndType(c.b) };
  }

  /** A method handle's target, when it is a method (kinds 5–9). */
  handle(i: number): MemberRef | undefined {
    const c = this.get(i);
    return c.tag === 15 && c.a >= 5 ? this.member(c.b) : undefined;
  }

  dynamic(i: number): { name: string; desc: string; bootstrap: { method: number; args: number[] } } {
    const c = this.get(i);
    const bootstrap = this.bootstraps[c.a];
    if (!bootstrap) throw new Error("a dynamic constant without its bootstrap method");
    return { ...this.nameAndType(c.b), bootstrap };
  }

  text(i: number, depth = 0): string {
    const c = this.get(i);
    switch (c.tag) {
      case 1:
        return JSON.stringify(c.text);
      case 3:
      case 4:
      case 5:
      case 6:
        return `${c.tag}:${c.a}:${c.b}`;
      case 7:
      case 8:
      case 16:
      case 19:
      case 20:
        return `${c.tag}:${JSON.stringify(this.utf(c.a))}`;
      case 9:
      case 10:
      case 11: {
        const m = this.member(i);
        return `${c.tag}:${m.owner}.${m.name} ${m.desc}`;
      }
      case 15:
        return `15:${c.a}:${this.text(c.b)}`;
      case 17:
      case 18: {
        if (depth > 8) throw new Error("dynamic constants nested too deep");
        const d = this.dynamic(i);
        return `${c.tag}:${d.name} ${d.desc} ${this.text(d.bootstrap.method)}(${d.bootstrap.args.map((a) => this.text(a, depth + 1)).join(",")})`;
      }
      default:
        throw new Error(`constant ${i} has no text`);
    }
  }

  classes(): string[] {
    const found = new Set<string>();
    for (const c of this.items) {
      if (c?.tag === 7) found.add(this.utf(c.a));
      else if (c?.tag === 12 || c?.tag === 16) for (const [, name] of this.utf(c.tag === 12 ? c.b : c.a).matchAll(/L([^;<]+)/g)) found.add(name!);
    }
    return [...found];
  }
}

function elementValue(r: Reader, pool: Pool): string {
  const tag = String.fromCharCode(r.u1());
  if (tag === "e") return `e:${pool.utf(r.u2())}.${pool.utf(r.u2())}`;
  if (tag === "@") return annotation(r, pool);
  if (tag === "[") return `[${Array.from({ length: r.u2() }, () => elementValue(r, pool)).join(",")}]`;
  return `${tag}:${pool.text(r.u2())}`;
}

function annotation(r: Reader, pool: Pool): string {
  const type = pool.utf(r.u2());
  const values = Array.from({ length: r.u2() }, () => `${pool.utf(r.u2())}=${elementValue(r, pool)}`);
  return `@${type}(${values.join(",")})`;
}

const annotationList = (r: Reader, pool: Pool): string[] => Array.from({ length: r.u2() }, () => annotation(r, pool));
const typeOf = (text: string): string => text.slice(2, text.indexOf(";"));

function attributeText(name: string, body: Buffer, pool: Pool): string {
  const r = new Reader(body);
  switch (name) {
    case "Signature":
      return pool.utf(r.u2());
    case "ConstantValue":
      return pool.text(r.u2());
    case "NestHost":
      return pool.named(r.u2());
    case "EnclosingMethod": {
      const owner = pool.named(r.u2());
      const method = r.u2();
      return method ? `${owner} ${JSON.stringify(pool.nameAndType(method))}` : owner;
    }
    case "NestMembers":
    case "PermittedSubclasses":
    case "Exceptions":
      return Array.from({ length: r.u2() }, () => pool.named(r.u2())).sort().join(",");
    case "RuntimeVisibleAnnotations":
      return annotationList(r, pool).join(",");
    case "RuntimeVisibleParameterAnnotations":
      return Array.from({ length: r.u1() }, () => annotationList(r, pool).join(",")).join(";");
    case "AnnotationDefault":
      return elementValue(r, pool);
    case "MethodParameters":
      return Array.from({ length: r.u1() }, () => {
        const at = r.u2();
        return `${at ? pool.utf(at) : ""}:${r.u2()}`;
      }).join(",");
    case "Record":
      return Array.from({ length: r.u2() }, () => `${pool.utf(r.u2())} ${pool.utf(r.u2())} ${attributes(r, pool).traits}`).join(";");
    default:
      // Unknown to this reader: its raw bytes hold pool indexes, so it can only look too different.
      return body.toString("hex");
  }
}

function attributes(r: Reader, pool: Pool): { traits: string; annotations: string[]; raw: Map<string, Buffer> } {
  const raw = new Map<string, Buffer>();
  const annotations: string[] = [];
  const traits: string[] = [];
  for (let n = r.u2(); n > 0; n--) {
    const name = pool.utf(r.u2());
    const body = r.take(r.u4());
    raw.set(name, body);
    if (name === "RuntimeVisibleAnnotations" || name === "RuntimeInvisibleAnnotations") annotations.push(...annotationList(new Reader(body), pool).map(typeOf));
    if (!IGNORED.has(name)) traits.push(`${name}=${attributeText(name, body, pool)}`);
  }
  return { traits: traits.sort().join("\n"), annotations, raw };
}

const WIDE = 196;
const TABLESWITCH = 170;
const LOOKUPSWITCH = 171;
/** Operand bytes of the opcodes that have any (the switches and `wide` are read apart). */
const OPERANDS = new Map<number, number>([
  ...[16, 18, 21, 22, 23, 24, 25, 54, 55, 56, 57, 58, 169, 188].map((op) => [op, 1] as const),
  ...[17, 19, 20, 132, 167, 168, 178, 179, 180, 181, 182, 183, 184, 187, 189, 192, 193, 198, 199].map((op) => [op, 2] as const),
  ...Array.from({ length: 14 }, (_, i) => [153 + i, 2] as const),
  ...[185, 186, 200, 201].map((op) => [op, 4] as const),
  [197, 3],
]);
const isJump = (op: number): boolean => (op >= 153 && op <= 168) || op === 198 || op === 199 || op === 200 || op === 201;
/** Long and short forms of one instruction: which is used depends on the size of the pool or the jump. */
const SAME_AS = new Map([[19, 18], [200, 167], [201, 168]]);
const METAFACTORY = "java/lang/invoke/LambdaMetafactory";

function readCode(body: Buffer, pool: Pool): { text: string; uses: MethodUses } {
  const r = new Reader(body);
  r.at = 4; // max stack and locals follow from the code
  const code = r.take(r.u4());
  const uses: MethodUses = { calls: [], lambdas: [] };
  /** Byte offset → instruction number, so an instruction that got longer doesn't change every jump. */
  const index = new Map<number, number>();
  const lines: Array<(at: (offset: number) => number) => string> = [];
  const add = (text: string): void => void lines.push(() => text);

  const c = new Reader(code);
  while (c.at < code.length) {
    const start = c.at;
    index.set(start, lines.length);
    const op = c.u1();
    if (op === TABLESWITCH || op === LOOKUPSWITCH) {
      c.at = (c.at + 3) & ~3;
      const signed = (): number => c.u4() | 0;
      const targets: Array<[key: string, to: number]> = [["default", start + signed()]];
      if (op === TABLESWITCH) {
        const low = signed();
        const high = signed();
        for (let key = low; key <= high; key++) targets.push([String(key), start + signed()]);
      } else {
        for (let n = c.u4(); n > 0; n--) targets.push([String(signed()), start + signed()]);
      }
      lines.push((at) => `${op} ${targets.map(([key, to]) => `${key}>${at(to)}`).join(" ")}`);
      continue;
    }
    if (op === WIDE) {
      const inner = c.u1();
      add(`${inner} ${c.u2()}${inner === 132 ? ` ${(c.u2() << 16) >> 16}` : ""}`);
      continue;
    }
    const name = SAME_AS.get(op) ?? op;
    if (isJump(op)) {
      const to = start + (op >= 200 ? c.u4() | 0 : (c.u2() << 16) >> 16);
      lines.push((at) => `${name} >${at(to)}`);
    } else if (op === 18 || op === 19 || op === 20) {
      const at = op === 18 ? c.u1() : c.u2();
      const target = pool.handle(at);
      if (target) uses.calls.push(target);
      add(`${name} ${pool.text(at)}`);
    } else if (op >= 178 && op <= 181) {
      add(`${op} ${pool.text(c.u2())}`);
    } else if (op >= 182 && op <= 185) {
      const at = c.u2();
      if (op === 185) c.u2();
      uses.calls.push(pool.member(at));
      add(`${op} ${pool.text(at)}`);
    } else if (op === 186) {
      const at = c.u2();
      c.u2();
      const site = pool.dynamic(at);
      const targets = site.bootstrap.args.map((a) => pool.handle(a)).filter((t) => t !== undefined);
      if (pool.handle(site.bootstrap.method)?.owner === METAFACTORY && targets[0]) {
        // The third argument is the function's own type: what it is really called with.
        const type = /\)L([^;]+);$/.exec(site.desc)?.[1] ?? "";
        uses.lambdas.push({ type, params: pool.named(site.bootstrap.args[2]!), target: targets[0] });
      } else uses.calls.push(...targets);
      add(`${op} ${pool.text(at)}`);
    } else if (op === 187 || op === 189 || op === 192 || op === 193) {
      add(`${op} ${pool.text(c.u2())}`);
    } else if (op === 197) {
      add(`${op} ${pool.text(c.u2())} ${c.u1()}`);
    } else if (op === 132) {
      add(`${op} ${c.u1()} ${(c.u1() << 24) >> 24}`);
    } else {
      const operands = c.take(OPERANDS.get(op) ?? 0);
      // `wide` writes the same variable number in two bytes.
      add(operands.length ? `${op} ${op === 17 ? operands.readInt16BE() : operands[0]}` : String(op));
    }
  }
  index.set(code.length, lines.length);
  const at = (offset: number): number => {
    const i = index.get(offset);
    if (i === undefined) throw new Error("a jump into the middle of an instruction");
    return i;
  };
  const text = lines.map((line) => line(at));
  for (let n = r.u2(); n > 0; n--) {
    const [from, to, handler, type] = [r.u2(), r.u2(), r.u2(), r.u2()];
    text.push(`catch ${pool.optional(type)} ${at(from)}-${at(to)} >${at(handler)}`);
  }
  return { text: text.join("\n"), uses };
}

export function parseClass(bytes: Buffer): ClassInfo {
  const r = new Reader(bytes);
  if (r.u4() !== 0xcafebabe) throw new Error("not a class file");
  r.u4(); // version
  const pool = new Pool(r);
  const flags = r.u2();
  const name = pool.named(r.u2());
  const superAt = r.u2();
  const interfaces = Array.from({ length: r.u2() }, () => pool.named(r.u2()));
  const fields = Array.from({ length: r.u2() }, () => {
    const [f, n, d] = [r.u2(), pool.utf(r.u2()), pool.utf(r.u2())];
    return { head: `${f} ${n} ${d}`, traits: attributes(r, pool).traits };
  });
  const methods = Array.from({ length: r.u2() }, (): MethodInfo => {
    const [f, n, d] = [r.u2(), pool.utf(r.u2()), pool.utf(r.u2())];
    const { traits, annotations, raw } = attributes(r, pool);
    const code = raw.get("Code");
    let read: ReturnType<typeof readCode> | undefined;
    return { name: n, desc: d, flags: f, traits, annotations, code: () => (code ? (read ??= readCode(code, pool)) : undefined) };
  });
  const { traits, annotations, raw } = attributes(r, pool);
  const bootstraps = raw.get("BootstrapMethods");
  if (bootstraps) {
    const b = new Reader(bootstraps);
    pool.bootstraps = Array.from({ length: b.u2() }, () => ({ method: b.u2(), args: Array.from({ length: b.u2() }, () => b.u2()) }));
  }
  const superName = superAt ? pool.named(superAt) : undefined;
  return {
    name,
    superName,
    interfaces,
    flags,
    // Compiled order means nothing here, and a class read back from the JVM may list its members in another one.
    shape: [
      `${flags} ${superName} ${interfaces.join(",")}`,
      ...fields.map((f) => `field ${f.head}`).sort(),
      ...methods.map((m) => `method ${m.flags} ${m.name} ${m.desc}`).sort(),
    ].join("\n"),
    traits: [traits, ...fields.map((f) => `${f.head} ${f.traits}`).sort()].join("\n"),
    annotations,
    methods,
    classRefs: pool.classes(),
  };
}

export const methodKey = (m: { name: string; desc: string }): string => `${m.name} ${m.desc}`;

/** Methods whose code differs. Both classes must have the same shape. */
export function changedMethods(a: ClassInfo, b: ClassInfo): MethodInfo[] {
  const old = new Map(a.methods.map((m) => [methodKey(m), m]));
  return b.methods.filter((m) => old.get(methodKey(m))?.code()?.text !== m.code()?.text);
}
