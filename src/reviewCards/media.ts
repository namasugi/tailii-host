import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, readFile, type FileHandle } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ReviewCardsError, type ReviewCardShow } from "./types.js";

const MB = 1024 * 1024;
const LIMIT = { image: 20 * MB, video: 100 * MB, html: 5 * MB };
export const MAX_DECK_BYTES = 300 * MB;
type MediaType = keyof typeof LIMIT;

const IMAGE_MIME = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"],
  [".webp", "image/webp"], [".bmp", "image/bmp"],
]);

function jpegDimensions(data: Buffer): [number, number] | undefined {
  if (!data.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))) return undefined;
  let offset = 2;
  while (offset + 8 < data.length && data[offset] === 0xff) {
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > data.length) break;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) break;
    if (length >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
  return undefined;
}

function imageDimensions(ext: string, data: Buffer): [number, number] | undefined {
  if (ext === ".jpg" || ext === ".jpeg") return jpegDimensions(data);
  if (ext === ".png" && data.length >= 33 &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    data.toString("ascii", 12, 16) === "IHDR") {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (ext === ".gif" && data.length >= 13 && /^GIF8[79]a$/.test(data.toString("ascii", 0, 6))) {
    return [data.readUInt16LE(6), data.readUInt16LE(8)];
  }
  if (ext === ".bmp" && data.length >= 26 && data.toString("ascii", 0, 2) === "BM") {
    const dibSize = data.readUInt32LE(14);
    if (dibSize === 12) return [data.readUInt16LE(18), data.readUInt16LE(20)];
    if (dibSize >= 40) return [data.readInt32LE(18), Math.abs(data.readInt32LE(22))];
  }
  if (ext === ".webp" && data.length >= 30 &&
    data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    const chunk = data.toString("ascii", 12, 16);
    if (chunk === "VP8X") return [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1];
    if (chunk === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    if (chunk === "VP8 " && data.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
      return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    }
  }
  return undefined;
}

interface MovieBox {
  type: string;
  start: number;
  end: number;
}

// MP4 と MOV は同じ box 構造。音声だけの MP4 と名前だけを変えたファイルを除く。
async function isVideo(ext: string, file: FileHandle, bytes: number): Promise<boolean> {
  let remaining = 4096;
  const header = Buffer.alloc(16);
  async function* boxes(from: number, to: number): AsyncGenerator<MovieBox> {
    let offset = from;
    while (offset + 8 <= to && remaining-- > 0) {
      if ((await file.read(header, 0, 8, offset)).bytesRead !== 8) return;
      let size = header.readUInt32BE(0);
      const type = header.toString("latin1", 4, 8);
      let headerSize = 8;
      if (size === 1) {
        if ((await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) return;
        const extended = header.readBigUInt64BE(8);
        if (extended > BigInt(to - offset)) return;
        size = Number(extended);
        headerSize = 16;
      } else if (size === 0) {
        size = to - offset;
      }
      if (size < headerSize || size > to - offset) return;
      yield { type, start: offset + headerSize, end: offset + size };
      offset += size;
    }
  }

  async function hasVideoTrack(movie: MovieBox): Promise<boolean> {
    for await (const track of boxes(movie.start, movie.end)) {
      if (track.type !== "trak") continue;
      for await (const media of boxes(track.start, track.end)) {
        if (media.type !== "mdia") continue;
        for await (const handler of boxes(media.start, media.end)) {
          if (handler.type === "hdlr" && handler.end - handler.start >= 12 &&
            (await file.read(header, 0, 4, handler.start + 8)).bytesRead === 4 &&
            header.toString("ascii", 0, 4) === "vide") return true;
        }
      }
    }
    return false;
  }

  let identified = ext === ".mov";
  let mediaData = false;
  let videoTrack = false;
  for await (const box of boxes(0, bytes)) {
    if (box.type === "ftyp" && box.end - box.start >= 8 &&
      (await file.read(header, 0, 4, box.start)).bytesRead === 4) {
      const brand = header.toString("ascii", 0, 4);
      identified = /^[\x20-\x7e]{4}$/.test(brand) &&
        !["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand);
    }
    if (box.type === "mdat" && box.end > box.start) mediaData = true;
    if (box.type === "moov" && await hasVideoTrack(box)) videoTrack = true;
    if (identified && mediaData && videoTrack) return true;
  }
  return false;
}

function localResource(url: string): boolean {
  const value = url.trim();
  return value !== "" && !/^(?:[#?]|\/\/|[a-z][a-z\d+.-]*:)/i.test(value);
}

function htmlReferencesOtherFiles(html: string): boolean {
  const source = html.replace(/<!--[\s\S]*?-->/g, "");
  const attributes = /\s(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of source.matchAll(attributes)) {
    if (localResource(match[1] ?? match[2] ?? match[3]!)) return true;
  }
  const srcsets = /\s(?:srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const match of source.matchAll(srcsets)) {
    const values = match[1] ?? match[2] ?? match[3]!;
    if (!values.trimStart().startsWith("data:") &&
      values.split(",").some((value) => localResource(value.trim().split(/\s+/)[0]!))) return true;
  }
  const css = /(?:url\(\s*(['"]?)(.*?)\1\s*\)|@import\s+(['"])(.*?)\3)/gi;
  if ([...source.matchAll(css)].some((match) => localResource(match[2] ?? match[4]!))) return true;
  const scripts = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  const imports = /\b(?:import\s*(?:\(\s*)?|(?:from|fetch|(?:Shared)?Worker)\s*\(?\s*)(["'`])([^"'`\r\n]*)\1/g;
  for (const script of source.matchAll(scripts)) {
    if ([...script[1]!.matchAll(imports)].some((match) => {
      const target = match[2]!;
      if (match[0].startsWith("fetch") || /Worker\b/.test(match[0])) return localResource(target);
      return target.startsWith(".") || (target.startsWith("/") && !target.startsWith("//"));
    })) return true;
  }
  return false;
}

export interface ReviewMediaContext {
  cwd: string;
  stagingDirectory: string;
  deckDirectory: string;
  bytes: number;
  warnings: string[];
}

export async function snapshotMedia(
  type: MediaType,
  path: string,
  field: string,
  context: ReviewMediaContext,
  width?: number,
): Promise<Extract<ReviewCardShow, { path: string }>> {
  const ext = extname(path).toLowerCase();
  const wrongType = () => new ReviewCardsError("invalid_card", "見せるものの種類が違います。", field);
  const tooBig = (limit: number) => new ReviewCardsError("invalid_card", "見せるものが上限を超えています。", `${field} は ${limit / MB} MB までです。`);
  const mime = type === "image"
    ? IMAGE_MIME.get(ext)
    : type === "video"
      ? ({ ".mp4": "video/mp4", ".mov": "video/quicktime" } as Record<string, string>)[ext]
      : ext === ".html" ? "text/html" : undefined;
  if (!mime) throw wrongType();

  const relativePath = join("assets", randomUUID(), `asset${ext}`);
  const stagedPath = join(context.stagingDirectory, relativePath);
  let bytes = 0;
  try {
    const source = await open(resolve(context.cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stats = await source.stat();
      if (!stats.isFile()) throw new Error("not a regular file");
      if (stats.size > LIMIT[type]) throw tooBig(LIMIT[type]);
      if (context.bytes + stats.size > MAX_DECK_BYTES) throw tooBig(MAX_DECK_BYTES);
      await mkdir(dirname(stagedPath), { recursive: true, mode: 0o700 });
      await pipeline(
        source.createReadStream({ autoClose: false }),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > LIMIT[type]) return callback(tooBig(LIMIT[type]));
            if (context.bytes + bytes > MAX_DECK_BYTES) return callback(tooBig(MAX_DECK_BYTES));
            return callback(null, chunk);
          },
        }),
        createWriteStream(stagedPath, { flags: "wx", mode: 0o600 }),
      );
    } finally {
      await source.close();
    }
    const snapshot = await open(stagedPath, "r");
    try {
      await snapshot.sync();
    } finally {
      await snapshot.close();
    }
  } catch (error) {
    if (error instanceof ReviewCardsError) throw error;
    throw new ReviewCardsError("invalid_card", "見せるものを読み込めません。", `${field} が読めません。`);
  }
  // 公開時にディレクトリ名を移す前に、写しの名前も永続化する。
  const directory = await open(dirname(stagedPath), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  context.bytes += bytes;
  const common = { path: join(context.deckDirectory, relativePath), bytes, mime };

  if (type === "image") {
    const dimensions = imageDimensions(ext, await readFile(stagedPath));
    if (!dimensions || dimensions[0] <= 0 || dimensions[1] <= 0) throw wrongType();
    return { type, ...common, width: dimensions[0], height: dimensions[1] };
  }
  if (type === "video") {
    const snapshot = await open(stagedPath, "r");
    try {
      if (!await isVideo(ext, snapshot, bytes)) throw wrongType();
    } finally {
      await snapshot.close();
    }
    return { type, ...common };
  }

  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(stagedPath));
  } catch {
    throw wrongType();
  }
  if (!/<[!?a-z]/i.test(html) || html.includes("\0")) throw wrongType();
  if (htmlReferencesOtherFiles(html)) {
    context.warnings.push(`${field} は相対パスで別のファイルを参照しています。HTML には CSS・JavaScript・画像を埋め込んでください。`);
  }
  return { type, ...common, width };
}
