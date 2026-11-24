import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

// Matches the Claude image attachment limit and keeps each base64 response under 7 MB.
const maxAvatarBytes = 5_000_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function validPng(data: Buffer): boolean {
  if (data.length < 45 || !data.subarray(0, 8).equals(pngSignature) ||
    data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR" ||
    data.readUInt32BE(16) === 0 || data.readUInt32BE(20) === 0) return false;
  let hasImageData = false;
  for (let offset = 33; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    const kind = data.toString("ascii", offset + 4, offset + 8);
    offset += 12 + length;
    if (offset > data.length) return false;
    if (kind === "IDAT" && length > 0) hasImageData = true;
    if (kind === "IEND") return length === 0 && offset === data.length && hasImageData;
  }
  return false;
}

function validJpeg(data: Buffer): boolean {
  if (data.length < 16 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false;
  let hasFrame = false;
  let offset = 2;
  while (offset + 4 < data.length) {
    if (data[offset++] !== 0xff) return false;
    while (data[offset] === 0xff) offset++;
    if (offset + 3 >= data.length) return false;
    const marker = data.readUInt8(offset++);
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length - 2) return false;
    if (jpegFrameMarkers.has(marker)) {
      hasFrame = length >= 8 && data.readUInt16BE(offset + 3) > 0 && data.readUInt16BE(offset + 5) > 0;
    }
    if (marker === 0xda) return hasFrame && length >= 6 && offset + length < data.length - 2;
    offset += length;
  }
  return false;
}

function validGif(data: Buffer): boolean {
  if (data.length < 27 || !["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6)) ||
    data.readUInt16LE(6) === 0 || data.readUInt16LE(8) === 0) return false;
  const colorTableBytes = (flags: number): number => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + colorTableBytes(data.readUInt8(10));
  let hasImage = false;
  while (offset < data.length) {
    const block = data[offset++];
    if (block === 0x3b) return offset === data.length && hasImage;
    if (block === 0x21) offset++;
    else if (block === 0x2c && offset + 9 < data.length) {
      if (data.readUInt16LE(offset + 4) === 0 || data.readUInt16LE(offset + 6) === 0) return false;
      offset += 9 + colorTableBytes(data.readUInt8(offset + 8));
      if (offset >= data.length) return false;
      const lzwSize = data.readUInt8(offset++);
      if (lzwSize < 2 || lzwSize > 8 || !data[offset]) return false;
      hasImage = true;
    } else return false;
    while (offset < data.length && data[offset] !== 0) offset += 1 + data.readUInt8(offset);
    offset++;
  }
  return false;
}

function validWebp(data: Buffer): boolean {
  if (data.length < 20 || data.toString("ascii", 0, 4) !== "RIFF" ||
    data.readUInt32LE(4) !== data.length - 8 || data.toString("ascii", 8, 12) !== "WEBP") return false;
  return validWebpChunks(data.subarray(12), true);
}

function validWebpChunks(data: Buffer, allowsAnimation: boolean): boolean {
  let hasImage = false;
  let offset = 0;
  while (offset + 8 <= data.length) {
    const kind = data.toString("ascii", offset, offset + 4);
    const length = data.readUInt32LE(offset + 4);
    const content = offset + 8;
    offset = content + length + (length % 2);
    if (offset > data.length) return false;
    if (kind === "VP8 " && length > 10 && data.readUIntBE(content + 3, 3) === 0x9d012a &&
      (data.readUInt16LE(content + 6) & 0x3fff) !== 0 && (data.readUInt16LE(content + 8) & 0x3fff) !== 0) hasImage = true;
    if (kind === "VP8L" && length > 5 && data[content] === 0x2f) hasImage = true;
    if (allowsAnimation && kind === "ANMF" && length > 24 &&
      validWebpChunks(data.subarray(content + 16, content + length), false)) hasImage = true;
  }
  return offset === data.length && hasImage;
}

export function avatarDigest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function avatarReferenceDigest(botId: string, reference: string | undefined): string | undefined {
  const prefix = `image:${botId}:`;
  if (typeof reference !== "string" || !reference.startsWith(prefix)) return undefined;
  const digest = reference.slice(prefix.length);
  return digest.length === 64 && /^[a-f0-9]+$/.test(digest) ? digest : undefined;
}

function readBoundedImage(file: string): Buffer {
  if (!lstatSync(file).isFile()) throw new Error("invalid_avatar_source");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("invalid_avatar_source");
    if (stat.size === 0) throw new Error("invalid_avatar_image");
    if (stat.size > maxAvatarBytes) throw new Error("avatar_too_large");
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const read = readSync(fd, data, offset, data.length - offset, null);
      if (read === 0) throw new Error("invalid_avatar_image");
      offset += read;
    }
    if (fstatSync(fd).size !== stat.size) throw new Error("invalid_avatar_image");
    return data;
  } finally {
    closeSync(fd);
  }
}

export function readAvatarUpload(source: string, uploads: string): Buffer {
  if (typeof source !== "string" || !isAbsolute(source) || source.includes("\0") || source !== join(uploads, basename(source))) {
    throw new Error("invalid_avatar_source");
  }
  let data: Buffer;
  try {
    if (!lstatSync(uploads).isDirectory()) throw new Error("invalid_avatar_source");
    const directory = realpathSync(uploads);
    if (directory !== join(realpathSync(dirname(uploads)), basename(uploads))) throw new Error("invalid_avatar_source");
    data = readBoundedImage(join(directory, basename(source)));
  } catch (error) {
    if (error instanceof Error && ["invalid_avatar_image", "avatar_too_large"].includes(error.message)) throw error;
    throw new Error("invalid_avatar_source");
  }
  if (!validJpeg(data) && !validPng(data) && !validGif(data) && !validWebp(data)) throw new Error("invalid_avatar_image");
  return data;
}

export function readStoredAvatar(file: string, digest: string): Buffer {
  try {
    const data = readBoundedImage(file);
    if (avatarDigest(data) === digest) return data;
  } catch {
    // A missing or unreadable file uses the same result as a mismatched reference.
  }
  throw new Error("avatar_not_found");
}
