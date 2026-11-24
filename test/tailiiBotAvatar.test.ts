import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { decodeControlMessage } from "../src/protocol/decode.js";
import { encodeControlMessage } from "../src/protocol/encode.js";
import { handleTailiiBot } from "../src/tailiiBot/service.js";
import { TailiiBotStore } from "../src/tailiiBot/store.js";

const roots: string[] = [];
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLZkAAAAASUVORK5CYII=", "base64");
const replacement = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tailii-bot-avatar-"));
  roots.push(root);
  const uploads = join(root, "uploads");
  mkdirSync(uploads);
  const store = new TailiiBotStore(join(root, "bots"), Date.now, uploads);
  const bot = store.save({ name: "Tailii bot", avatar: "1.2", execution: { method: "claude" } });
  const source = join(uploads, "img-avatar.jpg");
  writeFileSync(source, image);
  return { root, uploads, store, bot, source };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("添付画像を非公開の Bot フォルダに保存し、現在の参照だけで取得できる", async () => {
  const { source, store, bot } = fixture();
  const saved = store.setAvatarFromUpload(bot.id, source);
  const avatar = saved.avatar!;
  const read = (id: string, reference: string) => handleTailiiBot({
    type: "tailii_bot_request", v: 1, action: "getAvatar", requestId: "read", botId: id, avatar: reference,
  }, { store: new TailiiBotStore(store.root) });
  expect(avatar).toMatch(new RegExp(`^image:${bot.id}:[a-f0-9]{64}$`));
  const directory = join(store.root, bot.id);
  const file = readdirSync(directory).find((name) => name.startsWith("avatar-"))!;
  expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
  expect(store.save({ id: bot.id, name: "Renamed", avatar: bot.avatar }).avatar).toEqual(avatar);
  rmSync(source);
  expect(await read(bot.id, avatar)).toMatchObject({ ok: true, avatarData: image.toString("base64") });
  expect(await read(bot.id, "1.2")).toMatchObject({ ok: false, error: "avatar_not_found" });
  const copy = store.duplicate(bot.id);
  expect(copy.avatar).not.toBe(avatar);
  expect(await read(copy.id, avatar)).toMatchObject({ ok: false, error: "avatar_not_found" });
  expect(await read(copy.id, copy.avatar!)).toMatchObject({ ok: true, avatarData: image.toString("base64") });
  store.delete(bot.id);
  expect(await read(bot.id, avatar)).toMatchObject({ ok: false, error: "avatar_not_found" });
  store.restore(bot.id);
  writeFileSync(join(directory, file), "unexpected contents");
  expect(await read(bot.id, avatar)).toMatchObject({ ok: false, error: "avatar_not_found" });
});

test("アップロード外の経路、リンク、画像以外、上限超過を拒否して現在の画像を保持する", () => {
  const { root, uploads, source, store, bot } = fixture();
  const avatar = store.setAvatarFromUpload(bot.id, source).avatar!;
  const outside = join(root, "image.png");
  const symlink = join(uploads, "symlink.png");
  const hardlink = join(uploads, "hardlink.png");
  const invalid = join(uploads, "invalid.png");
  const truncated = join(uploads, "truncated.png");
  const oversized = join(uploads, "oversized.png");
  writeFileSync(outside, image);
  symlinkSync(outside, symlink);
  linkSync(outside, hardlink);
  writeFileSync(invalid, "text");
  writeFileSync(truncated, image.subarray(0, -1));
  writeFileSync(oversized, Buffer.alloc(5_000_001));
  for (const path of [outside, symlink, hardlink, `${uploads}/../image.png`, "img-avatar.jpg"]) {
    expect(() => store.setAvatarFromUpload(bot.id, path)).toThrow("invalid_avatar_source");
  }
  expect(() => store.setAvatarFromUpload(bot.id, invalid)).toThrow("invalid_avatar_image");
  expect(() => store.setAvatarFromUpload(bot.id, truncated)).toThrow("invalid_avatar_image");
  expect(() => store.setAvatarFromUpload(bot.id, oversized)).toThrow("avatar_too_large");
  expect(store.get(bot.id)?.avatar).toBe(avatar);
  expect(store.getAvatar(bot.id, avatar)).toEqual(image);
});

test("5 MB ちょうどの添付を NDJSON の画像応答として返す", async () => {
  const { source, store, bot } = fixture();
  const textChunk = Buffer.alloc(5_000_000 - image.length, 0x61);
  textChunk.writeUInt32BE(textChunk.length - 12, 0);
  textChunk.write("tEXtComment\0", 4, "ascii");
  textChunk.writeUInt32BE(crc32(textChunk.subarray(4, -4)), textChunk.length - 4);
  const data = Buffer.concat([image.subarray(0, -12), textChunk, image.subarray(-12)]);
  writeFileSync(source, data);
  const saved = store.setAvatarFromUpload(bot.id, source);
  const result = await handleTailiiBot({
    type: "tailii_bot_request", v: 1, action: "getAvatar", requestId: "max", botId: bot.id, avatar: saved.avatar,
  }, { store });
  const line = encodeControlMessage(result);
  expect(Buffer.byteLength(line)).toBeLessThan(7_000_000);
  const decoded = decodeControlMessage(line);
  expect(decoded.type === "tailii_bot_result" && decoded.ok).toBe(true);
  expect(decoded.type === "tailii_bot_result" && decoded.avatarData === data.toString("base64")).toBe(true);
});

test("写真の差し替え時に古いファイルを削除し、明示的かつ最新のプリセット変更を受け付ける", async () => {
  const { source, store, bot } = fixture();
  const old = store.setAvatarFromUpload(bot.id, source).avatar!;
  writeFileSync(source, replacement);
  const current = store.setAvatarFromUpload(bot.id, source).avatar!;
  const files = () => readdirSync(join(store.root, bot.id)).filter((name) => name.startsWith("avatar-"));
  expect(current).not.toBe(old);
  expect(() => store.getAvatar(bot.id, old)).toThrow("avatar_not_found");
  expect(store.getAvatar(bot.id, current)).toEqual(replacement);
  expect(files()).toHaveLength(1);
  const choosePreset = (avatar: string) => handleTailiiBot({
    type: "tailii_bot_request", v: 1, action: "save", requestId: "choose-preset",
    replaceAvatar: true, avatar, bot: { id: bot.id, avatar: "2.3" },
  }, { store });
  expect(await choosePreset(old)).toMatchObject({ ok: false, error: "avatar_changed" });
  expect(await choosePreset(current)).toMatchObject({ ok: true, bot: { avatar: "2.3" } });
  expect(files()).toHaveLength(0);
});

test.each([
  ["JPEG", "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYwLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsAUX9//9k="],
  ["WebP", "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQABAAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA=="],
])("%s の添付は画像データを含む場合に受け付ける", (_, encoded) => {
  const { source, store, bot } = fixture();
  const data = Buffer.from(encoded, "base64");
  writeFileSync(source, data);
  const avatar = store.setAvatarFromUpload(bot.id, source).avatar!;
  expect(store.getAvatar(bot.id, avatar)).toEqual(data);
  writeFileSync(source, data.subarray(0, -4));
  expect(() => store.setAvatarFromUpload(bot.id, source)).toThrow("invalid_avatar_image");
});
