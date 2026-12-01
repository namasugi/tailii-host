import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConversation } from "../src/reviewCards/conversation.js";
import { ReviewCardsStore } from "../src/reviewCards/store.js";
import { ReviewDeliveryNotStarted, type ReviewConversation } from "../src/reviewCards/types.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRe8AAAAASUVORK5CYII=", "base64");
function box(type: string, contents: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(contents.length + header.length);
  header.write(type, 4);
  return Buffer.concat([header, contents]);
}

const MP4_HEADER = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
const MP4 = Buffer.concat([
  MP4_HEADER,
  box("mdat", Buffer.from([1])),
  box("moov", box("trak", box("mdia", box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide")]))))),
]);
const card = (properties: object = {}) => ({
  kind: "look", title: "設定画面", ask: "位置は合っていますか。", show: [{ type: "text", text: "右寄せ" }], ...properties,
});

describe("確認カードの保存", () => {
  let root: string;
  let store: ReviewCardsStore;
  let conversation: ReviewConversation;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "review-cards-"));
    const cwd = join(root, "work");
    await mkdir(cwd);
    store = new ReviewCardsStore(join(root, "store"));
    conversation = { conversation: "s-one", conversationId: "id-one", title: "会話の題", cwd };
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("元の作業先を消しても独立した画像、動画と HTML の写しを開ける", async () => {
    const html = '<link rel="stylesheet" href="./style.css"><p>表示</p>';
    await writeFile(join(conversation.cwd, "one.png"), PNG);
    await writeFile(join(conversation.cwd, "one.mp4"), MP4);
    await writeFile(join(conversation.cwd, "one.html"), html);
    const { deck, warnings } = await store.put(conversation, { cards: [card({
      show: [
        { type: "image", path: "one.png" },
        { type: "video", path: join(conversation.cwd, "one.mp4") },
        { type: "html", path: "one.html", width: 1280 },
        { type: "url", url: "http://127.0.0.1:5173/demo" },
      ],
      before: { type: "image", path: "one.png" },
    })] });
    await rm(conversation.cwd, { recursive: true });
    expect(warnings).toEqual([expect.stringContaining("cards[0].show[2].path")]);
    const [image, video, page, url] = store.get(deck.deckId)!.cards[0]!.show;
    expect(image).toMatchObject({ type: "image", width: 1, height: 1, bytes: PNG.length, mime: "image/png" });
    expect(video).toMatchObject({ type: "video", bytes: MP4.length, mime: "video/mp4" });
    expect(page).toMatchObject({ type: "html", width: 1280, bytes: Buffer.byteLength(html), mime: "text/html" });
    expect(url).toMatchObject({ type: "url", url: "http://127.0.0.1:5173/demo" });
    if (image?.type !== "image" || video?.type !== "video" || page?.type !== "html") throw new Error("写しがありません");
    expect(await readFile(image.path)).toEqual(PNG);
    expect(await readFile(video.path)).toEqual(MP4);
    expect(await readFile(page.path, "utf8")).toBe(html);
    expect(await readdir(dirname(page.path))).toEqual(["asset.html"]);
    expect(store.openHtml(deck.deckId, page.path)).toEqual({ cwd: dirname(page.path), file: "asset.html" });
    expect(store.openHtml(deck.deckId, image.path)).toBeUndefined();
  });

  it("HTML の静的な相対 fetch と import を警告する", async () => {
    for (const [file, content] of [
      ["fetch.html", "<script>fetch('./example.json')</script>"],
      ["import.html", '<script type="module">import { helper } from "../helper.js"</script>'],
      ["embedded.html", '<style>p { background: url(data:image/png;base64,aaaa) }</style><a href="#intro">目次</a>'],
    ] as const) await writeFile(join(conversation.cwd, file), content);
    const { warnings } = await store.put(conversation, { cards: [card({
      show: ["fetch.html", "import.html", "embedded.html"].map((path) => ({ type: "html", path })),
    })] });
    expect(warnings).toEqual([expect.stringContaining("show[0]"), expect.stringContaining("show[1]")]);
  });

  it("失敗した追加や置き換えを公開しない", async () => {
    const { deck } = await store.put(conversation, { cards: [card()] });
    await writeFile(join(conversation.cwd, "ok.png"), PNG);
    await writeFile(join(conversation.cwd, "wrong.png"), "画像ではない");
    const payload = { cards: [card({ show: [
      { type: "image", path: "ok.png" }, { type: "image", path: "wrong.png" },
    ] })] };
    for (const add of [false, true]) {
      await expect(store.put(conversation, payload, add)).rejects.toMatchObject({
        code: "invalid_card", hint: "cards[0].show[1].path",
      });
    }
    expect(store.currentOpen(conversation.conversationId)).toMatchObject({ deckId: deck.deckId, cards: 1 });
    expect(await readdir(store.root)).toHaveLength(2);
    expect(await readdir(join(store.root, deck.deckId))).toEqual(["deck.json"]);
  });

  it("配列・欄・個別の写しの上限を検査する", async () => {
    const size = join(conversation.cwd, "size.png");
    await writeFile(size, PNG);
    await writeFile(join(conversation.cwd, "only-header.mp4"), MP4_HEADER);
    await truncate(size, 20 * 1024 * 1024 + 1);
    for (const [input, field] of [
      [{ cards: [] }, "cards"],
      [{ cards: Array.from({ length: 25 }, () => card()) }, "cards"],
      [{ cards: [card({ id: "無効" })] }, "cards[0].id"],
      [{ cards: [card({ show: [] })] }, "cards[0].show"],
      [{ cards: [card({ show: [{ type: "text", text: "文".repeat(2001) }] })] }, "cards[0].show[0].text"],
      [{ cards: [card({ refs: ["file.swift"] })] }, "cards[0].refs[0]"],
      [{ cards: [card({ show: [{ type: "image", path: "missing.png" }] })] }, "cards[0].show[0].path"],
      [{ cards: [card({ show: [{ type: "image", path: "size.png" }] })] }, "cards[0].show[0].path"],
      [{ cards: [card({ show: [{ type: "video", path: "only-header.mp4" }] })] }, "cards[0].show[0].path"],
      [{ cards: [card({ show: [{ type: "url", url: "http://localhost:123@www.example.com/" }] })] }, "cards[0].show[0].url"],
    ] as const) {
      await expect(store.put(conversation, input)).rejects.toMatchObject({ code: "invalid_card", hint: expect.stringContaining(field) });
    }
    expect(store.list()).toEqual([]);
  });

  it("差分の 200 行を写し、続きがあることを記録する", async () => {
    const patch = Array.from({ length: 202 }, (_, index) => `+${index}`).join("\n");
    const { deck } = await store.put(conversation, { cards: [card({ show: [{ type: "diff", patch }] })] });
    expect(deck.cards[0]!.show[0]).toMatchObject({
      type: "diff", patch: patch.split("\n").slice(0, 200).join("\n"), truncated: true,
    });
  });

  it("作業ツリーとステージ済みの差分を指定のファイルから保存する", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: conversation.cwd, stdio: "ignore" });
    const path = join(conversation.cwd, "review.txt");
    git("init", "-q");
    await writeFile(path, "最初\n");
    git("add", "review.txt");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
    await writeFile(path, "ステージ済み\n");
    git("add", "review.txt");
    await writeFile(path, "作業ツリー\n");
    const { deck } = await store.put(conversation, { cards: [card({
      show: ["staged", "working"].map((range) => ({ type: "diff", file: "review.txt", range })),
    })] });
    expect(deck.cards[0]!.show[0]).toMatchObject({ patch: expect.stringContaining("+ステージ済み") });
    expect(deck.cards[0]!.show[1]).toMatchObject({ patch: expect.stringContaining("+作業ツリー") });
  });

  it("同時登録と追加の後に開いている組は一つで、以前の組も残る", async () => {
    const [first, second] = await Promise.all([
      store.put(conversation, { cards: [card()] }),
      new ReviewCardsStore(store.root).put(conversation, { cards: [card({ id: "c2" })] }),
    ]);
    const added = await store.put(conversation, { cards: [card(), card({ id: "c3" })] }, true);
    expect(added.deck.deckId).toBe(second.deck.deckId);
    expect(added.deck.cards.map(({ id }) => id)).toEqual(["c2", "c4", "c3"]);
    expect(added.deck.title).toBe("会話の題");
    expect(store.list({ conversationIds: [conversation.conversationId] })).toEqual([
      expect.objectContaining({ deckId: second.deck.deckId, state: "open", cards: 3 }),
      expect.objectContaining({ deckId: first.deck.deckId, state: "superseded", cards: 1 }),
    ]);
    await expect(store.put(conversation, { cards: [card({ id: "c2" })] }, true)).rejects.toMatchObject({ code: "invalid_card" });
    await store.dismiss(second.deck.deckId);
    expect(store.currentOpen(conversation.conversationId)).toBeUndefined();
    expect(store.get(second.deck.deckId)?.state).toBe("dismissed");
  });

  it("すべて OK の文を一度だけ送り、再開後も同じ結果を返す", async () => {
    const { deck } = await store.put(conversation, { cards: [card()] });
    const answers = [{ cardId: "c1", verdict: "ok" }];
    const send = vi.fn(async () => {});
    const [first, second] = await Promise.all([
      store.answer(deck.deckId, "same-id", answers, undefined, send),
      new ReviewCardsStore(store.root).answer(deck.deckId, "same-id", answers, undefined, send),
    ]);
    expect(first.text).toBe("全部 OK です。");
    expect(second).toEqual(first);
    const reopened = new ReviewCardsStore(store.root);
    expect(reopened.get(deck.deckId)).toMatchObject({ state: "answered", result: first });
    expect(reopened.currentOpen(conversation.conversationId)).toBeUndefined();
    await expect(reopened.answer(deck.deckId, "same-id", answers, undefined, send)).resolves.toEqual(first);
    await expect(reopened.answer(deck.deckId, "same-id", [], undefined, send)).rejects.toMatchObject({ code: "request_conflict" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("指摘の理由と文、未確認、まとめの補足を含む結果を組み立てる", async () => {
    const { deck } = await store.put(conversation, { cards: [
      card({ id: "badge", options: ["淡く"] }), card({ id: "sort" }), card({ id: "unseen" }),
    ] });
    const send = vi.fn(async () => {});
    await expect(store.answer(deck.deckId, "invalid", [{ cardId: "badge", verdict: "fix" }], undefined, send))
      .rejects.toMatchObject({ code: "invalid_answer" });
    const result = await store.answer(deck.deckId, "result", [
      { cardId: "sort", verdict: "ok" },
      { cardId: "badge", verdict: "fix", reasons: ["淡く", "色・コントラスト"], note: "橙が強い" },
    ], "一覧でも確認", send);
    expect(result.text).toBe([
      "確認カードの結果です（3 枚: OK 1・指摘 1・未確認 1）。", "",
      "指摘", "- [badge] 設定画面: 淡く / 色・コントラスト — 橙が強い", "",
      "OK: sort", "未確認: unseen", "", "ほかに伝えること:", "一覧でも確認", "",
      "指摘のカードを直したら、同じ id でもう一度 tailii-host review put で出してください。直したことで見た目が変わったほかのカードも出してください。",
      `詳しい形: tailii-host review show ${deck.deckId} --json`,
    ].join("\n"));
    expect(result.answers.at(-1)).toEqual({ cardId: "unseen", verdict: "skip" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("確実な未送信の後は答え直せる。送信が不明なら同じ依頼で続ける", async () => {
    const { deck } = await store.put(conversation, { cards: [card()] });
    const send = vi.fn(async () => {});
    const answers = [{ cardId: "c1", verdict: "ok" }];
    await expect(store.answer(deck.deckId, "before-send", answers, undefined, async () => {
      throw new ReviewDeliveryNotStarted("conversation_unavailable", "会話を開いてください。");
    })).rejects.toMatchObject({ code: "conversation_unavailable" });
    await expect(store.answer(deck.deckId, "unknown-send", answers, undefined, async () => {
      throw new Error("送信の結果が不明");
    })).rejects.toThrow("送信の結果が不明");
    expect(store.get(deck.deckId)).toMatchObject({ state: "open", result: undefined });
    await expect(store.answer(deck.deckId, "different", answers, undefined, send)).rejects.toMatchObject({ code: "deck_busy" });
    await expect(store.answer(deck.deckId, "unknown-send", answers, undefined, send)).resolves.toMatchObject({ requestId: "unknown-send" });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deckId: deck.deckId }), expect.objectContaining({ requestId: "unknown-send" }), true);
  });

  it("会話削除は送信の確定を待ち、写しと索引を削除する", async () => {
    await writeFile(join(conversation.cwd, "asset.png"), PNG);
    const { deck } = await store.put(conversation, { cards: [card({ show: [{ type: "image", path: "asset.png" }] })] });
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const answer = store.answer(deck.deckId, "sent", [{ cardId: "c1", verdict: "ok" }], undefined, async () => {
      started.resolve();
      await hold.promise;
    });
    await started.promise;
    const deletion = store.removeConversation(conversation.conversationId);
    expect(store.get(deck.deckId)).toBeDefined();
    hold.resolve();
    await Promise.all([answer, deletion]);
    expect(store.list()).toEqual([]);
    expect(await readdir(store.root)).toEqual(["index.json"]);
  });
});

describe("確認カードを出す会話", () => {
  const alpha = { conversation: "s-alpha", conversationId: "alpha", cwd: "/work/a", active: true };
  const beta = { conversation: "s-beta", conversationId: "beta", cwd: "/work/b", active: true, codexThreadId: "beta" };
  const archived = { conversation: "s-old", conversationId: "old", cwd: "/work/a", active: false };
  const candidates = [alpha, beta, archived];

  it("明示・環境変数・既知の Codex 会話・作業先を順に優先する", () => {
    expect(resolveConversation(candidates, { conversation: "old", environmentConversation: "s-beta", codexThreadId: "beta", cwd: alpha.cwd })).toBe(archived);
    expect(resolveConversation(candidates, { environmentConversation: "s-alpha", codexThreadId: "beta", cwd: beta.cwd })).toBe(alpha);
    expect(resolveConversation(candidates, { codexThreadId: "beta", cwd: alpha.cwd })).toBe(beta);
    expect(resolveConversation(candidates, { codexThreadId: "foreign", cwd: alpha.cwd })).toBe(alpha);
  });

  it("同じ会話 ID の古い別名は明示指定で選べる。作業先で決めるときは稼働中の別名を使う", () => {
    const alias = { ...alpha, conversation: "s-old-alias", active: false };
    expect(resolveConversation([alpha, alias], { conversation: alias.conversation, cwd: alpha.cwd })).toBe(alias);
    expect(resolveConversation([alpha, alias], { cwd: alpha.cwd })).toBe(alpha);
  });

  it("候補が一つに決まらないとき、候補の会話名を返す", () => {
    expect(() => resolveConversation([alpha, { ...beta, cwd: alpha.cwd }], { cwd: alpha.cwd })).toThrow(
      expect.objectContaining({ code: "conversation_ambiguous", candidates: ["s-alpha", "s-beta"] }),
    );
    expect(() => resolveConversation(candidates, { cwd: "/work/other" })).toThrow(
      expect.objectContaining({ code: "conversation_ambiguous", candidates: [] }),
    );
  });
});
