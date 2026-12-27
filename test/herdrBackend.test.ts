// herdrBackend.test.ts — herdr backend（HerdrSessionManager / sessionBackend / launch herdr 経路）
// 実 herdr は起動しない（モックランナー / モック ProcessRunner）。

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  HERDR_LAUNCH_GRACE_SECONDS,
  HerdrFailedError,
  HerdrSessionManager,
  herdrErrorCode,
  herdrExitCode,
  isValidHerdrSessionName,
  resolveHerdrSessionPane,
  inputBoxTextIncludesProbe,
  parseHerdrCreatedTabPaneId,
  parseHerdrForegroundCommand,
  parseHerdrPaneList,
  parseHerdrStartedPaneId,
  screenHasConfirmFooter,
  screenHasSelectionFooter,
  typedTextProbe,
  type HerdrCommandResult,
  type HerdrCommandRunner,
} from "../src/backend/herdr.js";
import { herdrWorkspaceKey, herdrWorkspaceLabel, launchCore, type ProcessRunner } from "../src/commands/launch.js";
import {
  CompositeSessionBackend,
  makeBackendForSession,
  makeSessionBackend,
  resolveHerdrSessionName,
  resolveSessionBackendKind,
  writeHerdrSessionName,
} from "../src/backend/sessionBackend.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { newTerminalShellName } from "../src/terminal/terminalShellName.js";
import {
  CHAT_BLOCKED_BY_DRAFT,
  ChatInjectionDeferredError,
  ChatInjectionRejectedError,
  extractClaudeInputBox,
  extractInputBoxSuggestion,
  inputBoxHasRealPendingText,
  inputBoxRealText,
  inputBoxShowsTextBeingSent,
  inputBoxTextMatchesRecordedPrompt,
  screenHasLoginCodePrompt,
  TmuxSessionManager,
} from "../src/backend/tmux.js";
import { makeTempDir, MockTmuxRunner, ok } from "./helpers.js";

/** 記録付きモック herdr ランナー。 */
class MockHerdrRunner {
  readonly recorded: string[][] = [];
  constructor(private readonly handler: (args: string[]) => HerdrCommandResult) {}

  get runner(): HerdrCommandRunner {
    return async (args) => {
      this.recorded.push(args);
      return this.handler(args);
    };
  }
}

function herdrOk(stdout: string): HerdrCommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

/** herdr `pane list` の JSON stdout を組み立てる。 */
function paneListJson(
  panes: { pane_id: string; label?: string; tab_id?: string; workspace_id?: string; terminal_id?: string }[],
): string {
  return JSON.stringify({ id: "cli:pane:list", result: { type: "pane_list", panes } });
}

/** herdr `tab list` の JSON stdout を組み立てる。 */
function tabListJson(tabs: { tab_id: string; label: string }[]): string {
  return JSON.stringify({ id: "cli:tab:list", result: { type: "tab_list", tabs } });
}

/** herdr `pane process-info` の JSON stdout を組み立てる。 */
function processInfoJson(...names: string[]): string {
  return JSON.stringify({
    id: "cli:pane:process_info",
    result: {
      type: "pane_process_info",
      process_info: { pane_id: "w9:p1", shell_pid: 1, foreground_processes: names.map((name, index) => ({ name, pid: index + 1 })) },
    },
  });
}

function makeStore(): SessionMetadataStore {
  return new SessionMetadataStore(makeTempDir("herdr-backend-store"));
}

describe("resolveSessionBackendKind", () => {
  test("不在/不正は tmux、`herdr`（大文字・空白許容）は herdr", () => {
    const dir = makeTempDir("backend-kind");
    const file = path.join(dir, "backend");
    expect(resolveSessionBackendKind(file)).toBe("tmux");
    fs.writeFileSync(file, "garbage\n");
    expect(resolveSessionBackendKind(file)).toBe("tmux");
    fs.writeFileSync(file, " HERDR \n");
    expect(resolveSessionBackendKind(file)).toBe("herdr");
    fs.writeFileSync(file, "tmux\n");
    expect(resolveSessionBackendKind(file)).toBe("tmux");
  });
});

describe("SessionMetadataStore backend 欄", () => {
  test("backend / herdrPaneId を往復し、不正 pane ID は落とす", () => {
    const store = makeStore();
    store.put({ name: "s-h", cwd: "/tmp", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    expect(store.get("s-h")).toEqual({
      name: "s-h", cwd: "/tmp", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2",
    });
    // 手書き等で壊れた pane ID は decode で落とす（backend は残る）。
    const file = path.join((store as unknown as { base: string })["base"], "s-bad.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ name: "s-bad", cwd: "/tmp", createdAt: 2, backend: "herdr", herdrPaneId: "%5" }),
    );
    expect(store.get("s-bad")).toEqual({ name: "s-bad", cwd: "/tmp", createdAt: 2, backend: "herdr" });
  });
});

describe("herdr JSON パーサ", () => {
  test("pane list / agent start / process-info を読める", () => {
    expect(
      parseHerdrPaneList(
        paneListJson([{ pane_id: "w4:p2", label: "s-a", tab_id: "w4:t2" }, { pane_id: "w4:p3" }]),
      ),
    ).toEqual([
      { paneId: "w4:p2", label: "s-a", tabId: "w4:t2", workspaceId: null, terminalId: null, cwd: null },
      { paneId: "w4:p3", label: null, tabId: null, workspaceId: null, terminalId: null, cwd: null },
    ]);
    expect(
      parseHerdrPaneList(JSON.stringify({ result: { panes: [
        { pane_id: "w4:p2", label: "s-a", tab_id: "w4:t2", workspace_id: "w4", terminal_id: "term_1a" },
      ] } })),
    ).toEqual([{ paneId: "w4:p2", label: "s-a", tabId: "w4:t2", workspaceId: "w4", terminalId: "term_1a", cwd: null }]);
    expect(parseHerdrPaneList("not json")).toEqual([]);
    expect(
      parseHerdrStartedPaneId(
        JSON.stringify({ result: { type: "agent_started", agent: { pane_id: "w4:p2" } } }),
      ),
    ).toBe("w4:p2");
    expect(
      parseHerdrCreatedTabPaneId(
        JSON.stringify({
          result: {
            type: "tab_created",
            root_pane: { pane_id: "w4:p9", tab_id: "w4:t3" },
            tab: { tab_id: "w4:t3", label: "8" },
          },
        }),
      ),
    ).toBe("w4:p9");
    // 10 個目からのワークスペースは英字（`wA`。0.9.5 実測）。数字だけに絞ると作った pane を解決できない。
    expect(parseHerdrCreatedTabPaneId(JSON.stringify({
      result: { type: "tab_created", root_pane: { pane_id: "wA:p1", tab_id: "wA:t1" } },
    }))).toBe("wA:p1");
    expect(parseHerdrCreatedTabPaneId(JSON.stringify({ result: { type: "tab_created" } }))).toBeNull();
    expect(parseHerdrCreatedTabPaneId("not json")).toBeNull();
    expect(parseHerdrForegroundCommand(processInfoJson("claude"))).toBe("claude");
    // 一時スクリプト経由の起動ではシェルが親に残る。並びは macOS が新しい順、Linux が pid の小さい順。
    expect(parseHerdrForegroundCommand(processInfoJson("claude", "zsh"))).toBe("claude");
    expect(parseHerdrForegroundCommand(processInfoJson("bash", "claude"))).toBe("claude");
    expect(parseHerdrForegroundCommand(processInfoJson("bash"))).toBe("bash");
    expect(parseHerdrForegroundCommand("{}")).toBe("");
  });
});

describe("inputBoxTextIncludesProbe", () => {
  test("折り返し（改行+trim 痕）をまたいでも一致し、別内容には一致しない", () => {
    // 全角24字=48桁 > 内幅の狭ペインで折り返された描画（各行 trim 済み・\n 連結）。
    expect(
      inputBoxTextIncludesProbe("このメッセージが二重に\nなっていないか確認した\nいので、ZQ", "が二重になっていないか確認したいので、ZQ"),
    ).toBe(true);
    expect(inputBoxTextIncludesProbe("全く別の内容が残っている", "確認したいので、ZQ")).toBe(false);
    expect(inputBoxTextIncludesProbe("何か入っている", "")).toBe(false);
    // 既知の割り切り: 空白除去照合なので語境界の違いは偽陽性になり得る（残留 flush が
    // 先に走るため実発生は稀。REFUTE レビュー P2）。
    expect(inputBoxTextIncludesProbe("git status を\n見て", "を見て")).toBe(true);
  });

  test("不可視文字は両辺から落として照合する（2.1.277+ で入力欄からだけ消える）", () => {
    const zwsp = String.fromCodePoint(0x200b);
    // 送信本文にはゼロ幅文字があるが、端末セル（capture）には載らない。
    expect(inputBoxTextIncludesProbe("確認したいので、ZQ", `確認し${zwsp}たいので、ZQ`)).toBe(true);
    // 逆向き（入力欄側にだけ残る）でも一致する。
    expect(inputBoxTextIncludesProbe(`確認し${zwsp}たいので、ZQ`, "確認したいので、ZQ")).toBe(true);
    // 不可視文字だけの probe は照合材料にならない（従来の空 probe と同じ扱い）。
    expect(inputBoxTextIncludesProbe("何か入っている", zwsp)).toBe(false);
  });
});

describe("typedTextProbe（不可視文字）", () => {
  test("probe は不可視文字を除いた可視本文から取る", () => {
    const zwsp = String.fromCodePoint(0x200b);
    expect(typedTextProbe(`abc${zwsp}def`)).toBe("abcdef");
    // 末尾 24 字は「可視 24 字」になる（不可視混じりで短くならない）。
    const body = "あ".repeat(30);
    const dirty = body.split("").join(zwsp);
    expect(typedTextProbe(dirty)).toBe("あ".repeat(24));
    // 不可視文字だけの本文は検証不能（null）。
    expect(typedTextProbe(`${zwsp}${String.fromCodePoint(0xfeff)}`)).toBeNull();
  });
});

describe("HerdrSessionManager", () => {
  test("list は herdr メタだけを列挙し、pane ID/label 一致で alive を判定する", async () => {
    const store = makeStore();
    store.put({ name: "s-live", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    store.put({ name: "s-dead", cwd: "/b", createdAt: 2, backend: "herdr", herdrPaneId: "w4:p9" });
    store.put({ name: "s-label", cwd: "/c", createdAt: 3, backend: "herdr" });
    store.put({ name: "s-tmux", cwd: "/d", createdAt: 4 }); // tmux メタは列挙しない
    const runner = new MockHerdrRunner(() =>
      herdrOk(paneListJson([{ pane_id: "w4:p2" }, { pane_id: "w4:p5", label: "s-label" }])),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    const infos = await manager.list();
    expect(infos.map((info) => [info.name, info.alive])).toEqual([
      ["s-dead", false],
      ["s-label", true],
      ["s-live", true],
    ]);
  });

  test("list は herdr server 不通（非0 exit）で全員 alive:false に倒す", async () => {
    const store = makeStore();
    store.put({ name: "s-x", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner(() => ({ exitCode: 1, stdout: "", stderr: "connect error" }));
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    expect((await manager.list()).map((info) => info.alive)).toEqual([false]);
  });

  // reaper はこの区別で「消滅」判定を止める。list() の空集合と混同すると、CLI の一時的な
  // 失敗で生存中の会話を retire してしまう。
  test("listLive は取得失敗を null で返し、成功時は list と同じ内容を返す", async () => {
    const store = makeStore();
    store.put({ name: "s-x", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });

    const failing = new MockHerdrRunner(() => ({ exitCode: 1, stdout: "", stderr: "connect error" }));
    expect(await new HerdrSessionManager({ runner: failing.runner, store }).listLive()).toBeNull();
    // 同じ失敗でも list() は従来どおり alive:false の配列に倒す（呼び出し側の契約は不変）。
    expect((await new HerdrSessionManager({ runner: failing.runner, store }).list())
      .map((info) => info.alive)).toEqual([false]);

    const ok = new MockHerdrRunner(() => herdrOk(paneListJson([{ pane_id: "w4:p2" }])));
    const manager = new HerdrSessionManager({ runner: ok.runner, store });
    expect(await manager.listLive()).toEqual(await manager.list());
  });

  test("listLive は herdr メタが皆無なら CLI を呼ばず空配列（null ではない）", async () => {
    const store = makeStore();
    store.put({ name: "s-tmux", cwd: "/d", createdAt: 1 });
    const runner = new MockHerdrRunner(() => { throw new Error("呼ばれてはいけない"); });
    expect(await new HerdrSessionManager({ runner: runner.runner, store }).listLive()).toEqual([]);
  });

  test("sendKeys: literal はテキスト、既知キーは send-keys、BTab は生シーケンス、数字はテキスト", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) =>
      args[0] === "pane" && args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w4:p2" }])) : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await manager.sendKeys("s-a", ["hello world"], true);
    await manager.sendKeys("s-a", ["Enter"]);
    await manager.sendKeys("s-a", ["Down"]);
    await manager.sendKeys("s-a", ["BTab"]);
    await manager.sendKeys("s-a", ["1"]);
    const sends = runner.recorded.filter((args) => args[1]?.startsWith("send-"));
    expect(sends).toEqual([
      ["pane", "send-text", "w4:p2", "hello world"],
      // Enter は生 CR（send-keys Enter は Ink が submit と認識しない。実測 2026-07-22）。
      ["pane", "send-text", "w4:p2", "\r"],
      ["pane", "send-keys", "w4:p2", "Down"],
      ["pane", "send-text", "w4:p2", "\u001b[Z"],
      ["pane", "send-text", "w4:p2", "1"],
    ]);
  });

  test("list はタブラベルがセッション名/既定連番/自動適用値と異なるときだけ displayTitle を載せる（逆方向同期）", async () => {
    const store = makeStore();
    store.put({ name: "s-titled", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    store.put({ name: "s-plain", cwd: "/b", createdAt: 2, backend: "herdr", herdrPaneId: "w4:p3" });
    store.put({ name: "s-default", cwd: "/c", createdAt: 3, backend: "herdr", herdrPaneId: "w4:p4" });
    // hub tick が自動適用したタイトル（meta.autoTabTitle と一致）は人為リネームではない。
    store.put({
      name: "s-auto", cwd: "/e", createdAt: 5, backend: "herdr", herdrPaneId: "w4:p5",
      autoTabTitle: "自動タイトル",
    });
    store.put({ name: "s-dead", cwd: "/d", createdAt: 4, backend: "herdr", herdrPaneId: "w4:p9" });
    const runner = new MockHerdrRunner((args) => {
      if (args[0] === "pane" && args[1] === "list") {
        return herdrOk(paneListJson([
          { pane_id: "w4:p2", label: "s-titled", tab_id: "w4:t2" },
          { pane_id: "w4:p3", label: "s-plain", tab_id: "w4:t3" },
          { pane_id: "w4:p4", label: "s-default", tab_id: "w4:t4" },
          { pane_id: "w4:p5", label: "s-auto", tab_id: "w4:t5" },
        ]));
      }
      if (args[0] === "tab" && args[1] === "list") {
        return herdrOk(tabListJson([
          { tab_id: "w4:t2", label: "認証バグの調査" },
          { tab_id: "w4:t3", label: "s-plain" },
          // 0.7.5 tab create の既定連番ラベル → 人為リネームではないので載せない。
          { tab_id: "w4:t4", label: "7" },
          { tab_id: "w4:t5", label: "自動タイトル" },
        ]));
      }
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    const infos = await manager.list();
    expect(infos.find((info) => info.name === "s-titled")?.displayTitle).toBe("認証バグの調査");
    expect(infos.find((info) => info.name === "s-plain")?.displayTitle).toBeUndefined();
    expect(infos.find((info) => info.name === "s-default")?.displayTitle).toBeUndefined();
    expect(infos.find((info) => info.name === "s-auto")?.displayTitle).toBeUndefined();
    expect(infos.find((info) => info.name === "s-dead")?.displayTitle).toBeUndefined();
  });

  test("tabInfoByName は生存 pane の name → タブ情報を返す", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) => {
      if (args[0] === "pane" && args[1] === "list") {
        return herdrOk(paneListJson([
          { pane_id: "w4:p2", label: "s-a", tab_id: "w4:t2" },
          { pane_id: "w4:p3" }, // label 無しは含めない
        ]));
      }
      if (args[0] === "tab" && args[1] === "list") {
        return herdrOk(tabListJson([{ tab_id: "w4:t2", label: "タイトル" }]));
      }
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    expect(await manager.tabInfoByName()).toEqual(
      new Map([["s-a", { tabId: "w4:t2", label: "タイトル" }]]),
    );
  });

  test("setDisplayTitle: pane の tab を tab rename で書き換える（pane label は触らない）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) =>
      args[0] === "pane" && args[1] === "list"
        ? herdrOk(paneListJson([{ pane_id: "w4:p2", label: "s-a", tab_id: "w4:t2" }]))
        : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await manager.setDisplayTitle("s-a", " 認証バグの調査 ");
    expect(runner.recorded).toContainEqual(["tab", "rename", "w4:t2", "認証バグの調査"]);
    expect(runner.recorded.some((args) => args[0] === "pane" && args[1] === "rename")).toBe(false);
  });

  test("setDisplayTitle: 空/null はセッション名へ戻す", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) =>
      args[0] === "pane" && args[1] === "list"
        ? herdrOk(paneListJson([{ pane_id: "w4:p2", label: "s-a", tab_id: "w4:t2" }]))
        : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await manager.setDisplayTitle("s-a", "");
    await manager.setDisplayTitle("s-a", null);
    expect(runner.recorded.filter((args) => args[0] === "tab")).toEqual([
      ["tab", "rename", "w4:t2", "s-a"],
      ["tab", "rename", "w4:t2", "s-a"],
    ]);
  });

  test("setDisplayTitle: pane 不在 / tab_id 不明（旧 herdr）は throw する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const gone = new HerdrSessionManager({
      runner: new MockHerdrRunner(() => herdrOk(paneListJson([]))).runner,
      store,
    });
    await expect(gone.setDisplayTitle("s-a", "t")).rejects.toThrow(HerdrFailedError);
    const noTab = new HerdrSessionManager({
      runner: new MockHerdrRunner((args) =>
        args[0] === "pane" && args[1] === "list"
          ? herdrOk(paneListJson([{ pane_id: "w4:p2", label: "s-a" }]))
          : herdrOk(""),
      ).runner,
      store,
    });
    await expect(noTab.setDisplayTitle("s-a", "t")).rejects.toThrow(HerdrFailedError);
  });

  /** sendTextSubmit 検証用の pane 状態機械（send 内容で画面を遷移させ、read は現在画面を返す）。 */
  function makeSubmitHarness(options: {
    agentStatuses?: string[];
    /** send-text（本文）を反映しない回数（RC 切断 limbo の黙殺挙動）。 */
    swallowTextInputs?: number;
    /** 最初の CR を飲む回数（実測: 300ms 未満で CR が飲まれる挙動）。 */
    swallowEnters?: number;
    /** CR の send-text を失敗で返す回数（入力欄は変えない。herdr CLI のタイムアウト等）。 */
    failEnters?: number;
    /** 本文の send-text を、入力欄へ反映したうえで失敗で返す回数。 */
    failTextAfterApply?: number;
    /** CR の結果ダイアログを開く（RC active 中の /remote-control）。 */
    openDialogOnEnter?: boolean;
    /** 初期状態でダイアログが開いている。 */
    dialogInitiallyOpen?: boolean;
    /** Esc を打ってもダイアログが閉じない。 */
    escapeStuck?: boolean;
    /** 初期状態で入力欄に残存テキストがある（中断で queued が書き戻された状態）。 */
    initialInput?: string;
    /** 初期状態でシェルモード（プロンプトが `!`）に入ったままになっている。 */
    initiallyShellMode?: boolean;
    /** 入力欄をこの表示幅（コードポイント数）で折り返して描画する（折り返し照合の検証用）。 */
    wrapWidth?: number;
    /** 最初の N 回の pane read は入力欄を空で描画する（TUI 描画遅延=反映検証の偽陰性の再現）。 */
    hideInputReads?: number;
    /** 入力欄に常にこのテキストを描画する（C-u/Backspace で消えない残骸の再現）。 */
    ghostInput?: string;
    /** 入力欄の表示行を末尾 N 行に制限する（composer スクロールで先頭行が窓外に出る再現）。 */
    visibleTailLines?: number;
    /** 本文の send-text が届いた瞬間に選択ダイアログを開く（注入がダイアログを誘発する再現）。 */
    openDialogOnText?: boolean;
    /** 選択ダイアログの代わりに表示する承認・確認画面。 */
    dialogScreen?: string;
    /** 最初の C-u が届いた直後にダイアログを開く。 */
    openDialogOnClear?: boolean;
    /** pane read が常にこの画面を返す（罫線なし=入力欄不可視の再現）。 */
    plainScreen?: string;
    /** 最初の N 回の pane read は起動中の画面（入力欄の罫線なし）を返す（TUI 起動待ちの再現, boot-gate）。 */
    bootReads?: number;
    /** 最新位置へ戻すキーが届くまで pane read はこの画面を返す（fullscreen で上へスクロールされた再現）。 */
    scrolledScreen?: string;
    /** 最新位置へ戻すキーの後は pane read が失敗する（画面を読めない）。 */
    readFailsAfterJump?: boolean;
    /** 最新位置へ戻すキーが効かない（隠れたまま）。 */
    jumpIgnored?: boolean;
    /** 隠れた画面で Esc を送ると、隠れていたダイアログが閉じて入力欄が下に出る（実測 2.1.306）。 */
    escapeRevealsInput?: boolean;
    /** Esc の後、2 回目以降の pane read が失敗する（閉じたのは確かめた直後に画面を読めなくなる）。 */
    readFailsAfterEscape?: boolean;
    /**
     * CLI の読み取り・描画が止まっている: 本文・C-u は受け取るが入力欄へ反映せず、N 通目の本文が届いた時点で
     * それまでの入力を届いた順に反映する（負荷の高い中で起動した直後の Claude。画面は空のまま、後から全部入る）。
     */
    stallTextInputsUntil?: number;
  } = {}) {
    const state = {
      input: options.initialInput ?? "",
      shellMode: options.initiallyShellMode ?? false,
      dialogOpen: options.dialogInitiallyOpen ?? false,
      swallowTextInputs: options.swallowTextInputs ?? 0,
      swallowEnters: options.swallowEnters ?? 0,
      failEnters: options.failEnters ?? 0,
      failTextAfterApply: options.failTextAfterApply ?? 0,
      statusReads: 0,
      hideInputReads: options.hideInputReads ?? 0,
      bootReads: options.bootReads ?? 0,
      scrolled: options.scrolledScreen !== undefined,
      jumped: false,
      readsAfterEscape: -1,
      stalled: options.stallTextInputsUntil !== undefined,
      stalledInputs: [] as string[][],
      stalledTexts: 0,
      /** Enter で送信された入力欄の中身（届いた発話）。 */
      submitted: [] as string[],
    };
    // 起動中の画面: 初期シェルのプロンプト + launcher がタイプした exec 行 + 起動バナー
    // （角付き枠。入力欄の罫線 `─…` は無い）。
    const bootScreen = [
      "alice@macbook-air ~ % exec zsh -lc 'claude --session-id 0000 --settings {}'",
      "╭──────────────────────────────╮",
      "│ ✻ Welcome to Claude Code!    │",
      "╰──────────────────────────────╯",
      "",
    ].join("\n");
    const dialogScreen = options.dialogScreen ?? [
      "   Remote Control",
      "     Disconnect this session",
      "   ❯ Continue",
      "   Enter to select · Esc to continue",
    ].join("\n");
    const handler = (args: string[]): HerdrCommandResult => {
      if (state.stalled && args[0] === "pane" && args[1] === "send-text") {
        state.stalledInputs.push(args);
        if (!/^[\u0015\r]+$/.test(String(args[3])) &&
          (state.stalledTexts += 1) >= (options.stallTextInputsUntil ?? Number.POSITIVE_INFINITY)) {
          // CLI が動き出し、受け取っていた入力を届いた順に反映する。
          state.stalled = false;
          for (const queued of state.stalledInputs.splice(0)) handler(queued);
        }
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      // 0.7.5: 準備ゲートは `agent get <name>`（agent_not_found になる）ではなく
      // pane 解決 → `pane get` の agent_status を読む。
      if (args[0] === "pane" && args[1] === "get") {
        const statuses = options.agentStatuses ?? ["idle"];
        const status = statuses[Math.min(state.statusReads, statuses.length - 1)];
        state.statusReads += 1;
        return herdrOk(JSON.stringify({
          result: { pane: { pane_id: "w4:p2", agent_status: status } },
        }));
      }
      if (args[0] === "agent" && args[1] === "get") {
        return { exitCode: 1, stdout: "", stderr: "agent target not found" };
      }
      if (args[0] === "pane" && args[1] === "send-keys" && args[3] === "Escape") {
        if (options.escapeStuck !== true) state.dialogOpen = false;
        if (state.scrolled && options.escapeRevealsInput === true) state.scrolled = false;
        state.readsAfterEscape = 0;
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "send-keys" && args[3] === "Backspace") {
        // 空入力の Backspace はシェルモード記号を消す（本文があれば 1 文字削る）。
        if (state.input.length > 0) state.input = state.input.slice(0, -1);
        else state.shellMode = false;
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "send-text" && /^\u0015+$/.test(String(args[3]))) {
        // C-u(kill-line): 「末尾行のテキスト → その改行」の順に消える（実測 2.1.220。
        // `AAA\nBBB\nCCC` へ連打すると CCC→改行→BBB→…と 2N-1 回で空になる）。まとめて打った分は 1 回ずつ効く。
        for (let kill = 0; kill < String(args[3]).length; kill += 1) {
          if (state.input.endsWith("\n")) {
            state.input = state.input.slice(0, -1);
          } else {
            const lines = state.input.split("\n");
            lines[lines.length - 1] = "";
            state.input = lines.length === 1 ? "" : lines.join("\n");
          }
        }
        if (options.openDialogOnClear === true) state.dialogOpen = true;
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "send-text" && args[3] === "\u001b[1;5F") {
        // 最新位置へ戻すキー（ctrl+end）。入力欄の中身は変えない。
        if (options.jumpIgnored !== true) state.scrolled = false;
        state.jumped = true;
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "send-text" && args[3] === "\r") {
        if (state.failEnters > 0) {
          state.failEnters -= 1;
          return { exitCode: 1, stdout: "", stderr: "herdr: request timed out" };
        }
        if (state.swallowEnters > 0) {
          state.swallowEnters -= 1;
        } else if (options.openDialogOnEnter) {
          state.dialogOpen = true;
          state.input = "";
          state.shellMode = false;
        } else {
          if (state.input.length > 0) state.submitted.push(state.input);
          state.input = "";
          state.shellMode = false;
        }
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "send-text") {
        if (state.dialogOpen || state.swallowTextInputs > 0) {
          if (state.swallowTextInputs > 0) state.swallowTextInputs -= 1;
          // ダイアログ/limbo は本文を反映しない。
        } else {
          // 空入力の先頭 `!` はモード記号として吸われ、本文には残らない（実測 2.1.220）。
          let typed = String(args[3]);
          if (state.input.length === 0 && !state.shellMode && typed.startsWith("!")) {
            state.shellMode = true;
            typed = typed.slice(1);
          }
          state.input += typed;
          if (options.openDialogOnText === true) state.dialogOpen = true;
          if (state.failTextAfterApply > 0) {
            state.failTextAfterApply -= 1;
            return { exitCode: 1, stdout: "", stderr: "herdr: request timed out" };
          }
        }
        return herdrOk("");
      }
      if (args[0] === "pane" && args[1] === "read") {
        if (state.bootReads > 0) {
          state.bootReads -= 1;
          return herdrOk(bootScreen);
        }
        if (state.jumped && options.readFailsAfterJump === true) return { exitCode: 1, stdout: "", stderr: "pane read failed" };
        if (state.readsAfterEscape >= 0) {
          state.readsAfterEscape += 1;
          if (options.readFailsAfterEscape === true && state.readsAfterEscape > 1) return { exitCode: 1, stdout: "", stderr: "pane read failed" };
        }
        if (state.scrolled && options.scrolledScreen !== undefined) return herdrOk(options.scrolledScreen);
        if (options.plainScreen !== undefined) return herdrOk(options.plainScreen);
        if (state.dialogOpen) return herdrOk(dialogScreen);
        const rule = "─".repeat(40);
        const sigil = state.shellMode ? "!" : "❯";
        const footer = state.shellMode ? "  ! for shell mode" : "  ⏸ manual mode on";
        let shown = options.ghostInput ?? state.input;
        if (state.hideInputReads > 0) {
          state.hideInputReads -= 1;
          shown = "";
        }
        const wrap = options.wrapWidth ?? 0;
        const inputLines: string[] = [];
        for (const logical of shown.split("\n")) {
          if (wrap <= 0 || [...logical].length <= wrap) {
            inputLines.push(logical);
            continue;
          }
          const chars = [...logical];
          for (let start = 0; start < chars.length; start += wrap) {
            inputLines.push(chars.slice(start, start + wrap).join(""));
          }
        }
        const tail = options.visibleTailLines ?? 0;
        const visibleLines = tail > 0 ? inputLines.slice(-tail) : inputLines;
        const scrolled = tail > 0 && visibleLines.length < inputLines.length;
        const rendered = visibleLines
          .map((line, index) =>
            // スクロール時は先頭に sigil が付かない継続行だけが見える（実測の簡略化）。
            index === 0 && !scrolled ? `${sigil} ${line}` : `  ${line}`,
          )
          .join("\n");
        return herdrOk([`❯ 古いメッセージのエコー`, rule, rendered, rule, footer].join("\n"));
      }
      return herdrOk("");
    };
    const runner = new MockHerdrRunner(handler);
    return { runner, state };
  }

  const submitSends = (runner: MockHerdrRunner) =>
    runner.recorded.filter((args) => args[1]?.startsWith("send-"));

  test("sendTextSubmit: 入力欄に残っていた文字は送らずに消してから注入し、消した内容を知らせる（residue-clear）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 設問の回答キーの取り残し「1」やホスト側の打ちかけ。以前は Enter で独立送信していた。
    const { runner, state } = makeSubmitHarness({ initialInput: "前回の本文" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const discarded: string[] = [];
    await manager.sendTextSubmit("s-a", "今回の本文", { onResidueDiscarded: (text) => discarded.push(text) });
    // 残存は C-u で消す → 本文 → CR。残存を Enter で送らない・連結（"前回の本文今回の本文"）にもしない。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", "今回の本文"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual(["前回の本文"]);
    expect(state.input).toBe("");
  });

  test("sendTextSubmit: 残っていたのが今回の本文そのもの（hub の再起動で途切れた前の試行）なら、知らせずに消して打ち直す", async () => {
    // 実機 2026-10-26: 処理中に送った発話を打った直後に hub が再起動し、Enter の前に途切れた。アプリが
    // 同じ発話を明示再送し、自分の本文の覚えを持たない新しい hub が「ホスト側の入力欄に残っていた
    // 「…」は送らずに消しました」と知らせていた（実際には打ち直して 1 回だけ届いていた）。
    const text = "縦に槍を持った時にもっと身体に寄せた方がいい 槍は顔の後ろにした方がいいかも";
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness({ initialInput: text });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const discarded: string[] = [];
    const sameText: string[] = [];
    await manager.sendTextSubmit("s-a", text, {
      recordedPromptText: () => "足パーツを作り直した方がいい 足首はない方がいい",
      onResidueDiscarded: (residue) => discarded.push(residue),
      onSameTextResidueCleared: (residue) => sameText.push(residue),
    });
    // 残りは Enter で送り出さずに消し（二重に届かない）、本文を打ち直して 1 回だけ送る。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", text],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual([]);
    expect(sameText).toEqual([text]);
    expect(state.input).toBe("");
  });

  test("sendTextSubmit: hub が終了の準備に入ったら、打ち始める前（起動待ち・描画待ちの間も）に 1 キーも打たずに見送る", async () => {
    // 独立検証 2026-10-26: 起動待ち（最大 10 秒）・描画待ち（最大 20 秒）の注入まで hub の終了が待たされていた。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // [ハーネス, 何回目の確認で終了の準備に入るか]: 入口 / claude の起動待ち / 入力欄の描画待ち / 残り物の直前
    const cases: Array<[Parameters<typeof makeSubmitHarness>[0], number]> = [
      [{}, 1],
      [{ agentStatuses: ["unknown"] }, 3],
      [{ bootReads: 1000 }, 4],
      [{ initialInput: "Mac 側の下書き" }, 4],
    ];
    for (const [harnessOptions, stopAt] of cases) {
      const { runner, state } = makeSubmitHarness(harnessOptions);
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 1, inputBoxReadyTimeoutMs: 5000,
      });
      let checks = 0;
      const startedAt = Date.now();
      await expect(manager.sendTextSubmit("s-a", "本文", {
        mayStartTyping: () => (checks += 1) < stopAt, onResidueDiscarded: () => {},
      })).rejects.toBeInstanceOf(ChatInjectionDeferredError);
      expect(checks).toBe(stopAt);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(submitSends(runner)).toEqual([]);
      expect(state.input).toBe(harnessOptions?.initialInput ?? "");
    }
  });

  test("sendTextSubmit: 入力欄に触る直前に 1 回だけ知らせ、そこで見送られたら 1 キーも打たない", async () => {
    for (const deferred of [false, true]) {
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      const { runner, state } = makeSubmitHarness({ initialInput: "利用者の書きかけ" });
      const manager = new HerdrSessionManager({
        runner: runner.runner, store, submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      });
      const beforeTyping = vi.fn(() => {
        expect(submitSends(runner)).toEqual([]);
        return deferred ? Promise.reject(new ChatInjectionDeferredError()) : Promise.resolve();
      });
      const sent = manager.sendTextSubmit("s-a", "本文", { beforeTyping, onResidueDiscarded: () => {} });
      if (deferred) await expect(sent).rejects.toBeInstanceOf(ChatInjectionDeferredError);
      else await sent;
      expect(beforeTyping).toHaveBeenCalledTimes(1);
      expect(state.input).toBe(deferred ? "利用者の書きかけ" : "");
      expect(submitSends(runner).length > 0).toBe(!deferred);
    }
  });

  test("sendTextSubmit: 本文を打った後に失敗で返した（配送不明）発話の明示再送は、残りを送り出さずに消して 1 回だけ送る", async () => {
    // 独立検証 2026-10-26: 例外で抜けても自分の本文の覚えが残り、明示再送で残りを「自分の本文」として
    // 送り出してから打ち直し、同じ発話が 2 回届いていた（Enter の送出の失敗 / 本文は入ったのに失敗で返る）。
    const text = "槍は顔の後ろにした方がいいかも";
    for (const failure of [{ failEnters: 1 }, { failTextAfterApply: 1 }]) {
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      const { runner, state } = makeSubmitHarness(failure);
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 0,
      });
      await expect(manager.sendTextSubmit("s-a", text, { onResidueDiscarded: () => {} }))
        .rejects.toBeInstanceOf(HerdrFailedError);
      expect(state.input).toBe(text);
      runner.recorded.length = 0;
      const discarded: string[] = [];
      const sameText: string[] = [];
      await manager.sendTextSubmit("s-a", text, {
        onResidueDiscarded: (residue) => discarded.push(residue),
        onSameTextResidueCleared: (residue) => sameText.push(residue),
      });
      expect(submitSends(runner)).toEqual([
        ["pane", "send-text", "w4:p2", "\u0015"],
        ["pane", "send-text", "w4:p2", text],
        ["pane", "send-text", "w4:p2", "\r"],
      ]);
      expect(discarded).toEqual([]);
      expect(sameText).toEqual([text]);
      expect(state.input).toBe("");
    }
  });

  test("sendTextSubmit: 同じ本文を別の発話として 2 回送ったとき、送信を確かめられなかった 1 通目は送り出す（2 回届ける）", async () => {
    // 今回の本文と同文でも、自分の本文の覚えにあるなら「前の別の発話」なので消さない（消すと 1 通目が失われる）。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness({ swallowEnters: 1000 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "はい", { onUnconfirmedSubmit: () => {} });
    expect(state.input).toBe("はい");
    state.swallowEnters = 0;
    runner.recorded.length = 0;
    const discarded: string[] = [];
    const sameText: string[] = [];
    await manager.sendTextSubmit("s-a", "はい", {
      recordedPromptText: () => "もっと前の発話",
      onResidueDiscarded: (residue) => discarded.push(residue),
      onSameTextResidueCleared: (residue) => sameText.push(residue),
    });
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\r"],
      ["pane", "send-text", "w4:p2", "はい"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual([]);
    expect(sameText).toEqual([]);
  });

  test("sendTextSubmit: 残存が transcript の直近の発話と同文なら Enter で送り直さず C-u で破棄して注入する", async () => {
    // 実機 2026-09-08: 出力前に中断（C-c）すると claude 2.1.263 は中断した発話本文を入力欄へ
    // 書き戻す。旧実装は残存を一律 Enter で flush していたため、次の送信で中断前の発話が
    // 重複投稿された（transcript にも同文の user 行が 2 本）。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ initialInput: "中周(r≈175)を1枚足す" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    let asked = 0;
    await manager.sendTextSubmit("s-a", "軌道は抽選でいい", {
      recordedPromptText: () => { asked += 1; return "中周(r≈175)を1枚足す"; },
    });
    expect(asked).toBe(1);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", "軌道は抽選でいい"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: 送信を確かめられなかった自分の本文が中断で書き戻されたら、送り直さずに黙って消す（二重送信の防止）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 1 通目は CR が飲まれて送信を確かめられない（実際には届いていた想定）→ 自分の未確定本文として覚える。
    const { runner, state } = makeSubmitHarness({ swallowEnters: 1000 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    let unconfirmed = 0;
    await manager.sendTextSubmit("s-a", "届いていた本文", { onUnconfirmedSubmit: () => { unconfirmed += 1; } });
    expect(unconfirmed).toBe(1);
    expect(state.input).toBe("届いていた本文");
    // Mac 側で中断 → 書き戻し。transcript の直近の発話と同文なので、自分の本文としては送り出さない。
    state.swallowEnters = 0;
    runner.recorded.length = 0;
    const discarded: string[] = [];
    await manager.sendTextSubmit("s-a", "次の本文", {
      recordedPromptText: () => "届いていた本文", onResidueDiscarded: (text) => discarded.push(text),
    });
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", "次の本文"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual([]);
  });

  test("sendTextSubmit: 消したことを知らせる手段の無い呼び出しは、書きかけに触れずに断る", async () => {
    // 公式アプリで開く `/remote-control`。以前は先に Enter を打ち、書きかけが発話として届いていた。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness({ initialInput: "Mac 側の下書き" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "/remote-control")).rejects.toEqual(new ChatInjectionRejectedError(CHAT_BLOCKED_BY_DRAFT));
    expect(submitSends(runner)).toEqual([]);
    expect(state.input).toBe("Mac 側の下書き");
  });

  test("sendTextSubmit: 残存が記録本文と別文なら消したことを知らせ、同文（中断の書き戻し）なら黙って消す（照合は遅延評価）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ initialInput: "queued だった本文" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const discarded: string[] = [];
    await manager.sendTextSubmit("s-a", "今回の本文", {
      recordedPromptText: () => "直近の発話", onResidueDiscarded: (text) => discarded.push(text),
    });
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", "今回の本文"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual(["queued だった本文"]);
    // 中断で書き戻された直前の発話（transcript の直近と同文）は配送済みなので、知らせずに消す。
    const restored = makeSubmitHarness({ initialInput: "直近の発話" });
    const managerR = new HerdrSessionManager({
      runner: restored.runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const discardedR: string[] = [];
    await managerR.sendTextSubmit("s-a", "今回の本文", {
      recordedPromptText: () => "直近の発話", onResidueDiscarded: (text) => discardedR.push(text),
    });
    expect(discardedR).toEqual([]);
    // 残存が無ければ transcript は読まない（chat_send ごとの I/O を増やさない）。
    const empty = makeSubmitHarness();
    const manager2 = new HerdrSessionManager({
      runner: empty.runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    let asked = 0;
    await manager2.sendTextSubmit("s-a", "本文", { recordedPromptText: () => { asked += 1; return "x"; } });
    expect(asked).toBe(0);
  });

  test("sendTextSubmit: 折り返し描画された書き戻し本文も同文と判定して破棄する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const prompt = "軌道は抽選でいいが全ての軌道に対して型で重み付けして抽選で良いと思う\n全ての軌道が出る可能性を捨てない";
    const { runner } = makeSubmitHarness({ initialInput: prompt, wrapWidth: 20 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "次の本文", { recordedPromptText: () => prompt });
    const sends = submitSends(runner);
    expect(sends.filter((args) => args[3] === "\u0015").length).toBeGreaterThan(0);
    expect(sends.filter((args) => args[3] === "\r")).toHaveLength(1);
    expect(sends.at(-2)).toEqual(["pane", "send-text", "w4:p2", "次の本文"]);
  });

  test("sendTextSubmit: 書き戻し本文を空にできなければ何も打たずに throw する（連結送信より明示再送）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // ghostInput: C-u で消えない残骸の再現。
    const { runner } = makeSubmitHarness({ ghostInput: "中周(r≈175)を1枚足す" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 1 キーも本文を打っていない「打つ前の拒否」（配送不明に積まない）。
    await expect(manager.sendTextSubmit("s-a", "次の本文", {
      recordedPromptText: () => "中周(r≈175)を1枚足す",
    })).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    const sends = submitSends(runner);
    expect(sends.every((args) => args[3] === "\u0015")).toBe(true);
  });

  test("inputBoxTextMatchesRecordedPrompt: 空白・折り返し・先頭 `!` を無視し、末尾一致は 24 字以上に限る", () => {
    expect(inputBoxTextMatchesRecordedPrompt("中周(r≈175)を1枚足す", "中周(r≈175)を1枚足す")).toBe(true);
    expect(inputBoxTextMatchesRecordedPrompt("中周(r≈175)を\n1枚足す", "中周(r≈175)を 1枚足す")).toBe(true);
    expect(inputBoxTextMatchesRecordedPrompt("ls -la", "!ls -la")).toBe(true);
    expect(inputBoxTextMatchesRecordedPrompt("中周(r≈175)を1枚足す", "中周(r≈175)を2枚足す")).toBe(false);
    expect(inputBoxTextMatchesRecordedPrompt("", "中周")).toBe(false);
    expect(inputBoxTextMatchesRecordedPrompt("中周", "")).toBe(false);
    // composer スクロールで先頭行が窓外: 末尾 24 字以上が一致すれば同文。
    const long = "あ".repeat(40) + "い".repeat(40);
    expect(inputBoxTextMatchesRecordedPrompt("い".repeat(30), long)).toBe(true);
    // 2.1.277+ は送信時に不可視文字を落とすため、記録本文と入力欄で食い違う。
    const zwsp = String.fromCodePoint(0x200b);
    expect(inputBoxTextMatchesRecordedPrompt("中周を1枚足す", `中周を${zwsp}1枚足す`)).toBe(true);
    expect(inputBoxTextMatchesRecordedPrompt(`中周を${zwsp}1枚足す`, "中周を1枚足す")).toBe(true);
    // 短い断片の末尾一致は偶然（Mac 側の下書き）とみなして不一致。
    expect(inputBoxTextMatchesRecordedPrompt("い".repeat(10), long)).toBe(false);
  });

  test("inputBoxShowsTextBeingSent: 今回の本文そのもの（同文・見えている末尾・途中まで入った一部）だけを真にする", () => {
    const text = "縦に槍を持った時にもっと身体に寄せた方がいい\n槍は顔の後ろにした方がいいかも";
    // 前の試行が打ったまま途切れた本文（折り返し・改行の違いは無視する）。
    expect(inputBoxShowsTextBeingSent(text, text)).toBe(true);
    expect(inputBoxShowsTextBeingSent("縦に槍を持った時にもっと身体に寄せた方がい\nい 槍は顔の後ろにした方がいいかも", text)).toBe(true);
    expect(inputBoxShowsTextBeingSent("1", "1")).toBe(true);
    // 長い本文は、入力欄が末尾側だけを映す。
    const long = "あ".repeat(40) + "い".repeat(40);
    expect(inputBoxShowsTextBeingSent("い".repeat(30), long)).toBe(true);
    // 小分けの貼り付けが途中まで入った形（本文の連続した一部で 24 字以上）。
    expect(inputBoxShowsTextBeingSent("あ".repeat(30), long)).toBe(true);
    // 中ほどが置き換えの表示になった長い本文。
    const huge = "x".repeat(600) + "middle".repeat(2000) + "y".repeat(100);
    expect(inputBoxShowsTextBeingSent(`${"x".repeat(500)}[...Truncated text #1 +0 lines...]${"y".repeat(100)}`, huge)).toBe(true);
    // 24 字に満たない断片は同文に限る（取り残しの「1」が本文に現れても、消したことは知らせる）。
    expect(inputBoxShowsTextBeingSent("1", "1つ目の案で進めて")).toBe(false);
    expect(inputBoxShowsTextBeingSent("あ".repeat(10), long)).toBe(false);
    // 本文に無い文字を含む残り（Mac 側で書き足した・別の下書き）は今回の本文ではない。
    expect(inputBoxShowsTextBeingSent(`${text} それと`, text)).toBe(false);
    expect(inputBoxShowsTextBeingSent("別の下書き", text)).toBe(false);
    expect(inputBoxShowsTextBeingSent("", text)).toBe(false);
  });

  /** 実測 claude 2.1.241 の `/login` コード入力待ち画面（URL は Ink がハード改行する）。 */
  const loginCodeScreen = [
    "❯ /login",
    "──────────────────────────────────────────",
    "  Login",
    "  Browser didn't open? Use the url below to sign in (c to copy)",
    "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=",
    "code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile",
    "  Paste code here if prompted >",
    "  Esc to cancel",
  ].join("\n");

  test("sendTextSubmit: /login のコード入力待ち中は本文を注入せず明示エラーで拒否する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ plainScreen: loginCodeScreen });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 通常経路はフォールバックの `❯ /login` 行を未送信テキストと誤認して Enter・反映検証失敗で
    // C-u 連打とコード欄を壊すため、何も送らずに chat_send を失敗させる。
    await expect(manager.sendTextSubmit("s-a", "こんにちは")).rejects.toThrow(/\/login の途中/);
    expect(submitSends(runner)).toEqual([]);
  });

  /** 誤コード送信後の画面（実測 2.1.241）。コード欄は消え retry 待ちになる。 */
  const loginRetryScreen = [
    "❯ /login",
    "  Login",
    "  OAuth error: Request failed with status code 400",
    "  Press Enter to retry.",
    "  Esc to cancel",
  ].join("\n");

  /** 方式選択画面（実測 2.1.241。フッターは Esc to cancel のみ）。 */
  const loginMethodScreen = [
    "❯ /login",
    "  Login",
    "  Select login method:",
    "  ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise",
    "    2. Anthropic Console account · API usage billing",
    "  Esc to cancel",
  ].join("\n");

  /**
   * コード欄の状態機械: CR を受けるとコード欄が消える（swallow 回数分は飲む）。
   * `afterSubmit` で受理後の画面（既定=通常の入力欄 / retry 画面で OAuth 拒否を再現）を選ぶ。
   */
  /** 受理後の画面（実測: `⎿  Login successful` + 通常入力欄の罫線ペア）。 */
  const loginAcceptedScreen = [
    "  ⎿  Login successful",
    "",
    "────────────────────────",
    "❯ ",
    "────────────────────────",
    "  ⏸ manual mode on",
  ].join("\n");

  function makeLoginCodeRunner(swallowEnters = 0, afterSubmit = loginAcceptedScreen) {
    let submitted = false;
    let swallow = swallowEnters;
    let typed = "";
    const runner = new MockHerdrRunner((args) => {
      if (args[0] === "pane" && args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args[0] === "pane" && args[1] === "read") {
        if (submitted) return herdrOk(afterSubmit);
        // コード欄は末尾 6 文字以外をマスクしてエコーする（実測）。
        const masked = typed.length > 0 ? " " + "*".repeat(Math.max(0, typed.length - 6)) + typed.slice(-6) : "";
        return herdrOk(loginCodeScreen.replace("  Paste code here if prompted >", `  Paste code here if prompted >${masked}`));
      }
      if (args[0] === "pane" && args[1] === "send-text" && args[3] === "\r") {
        if (swallow > 0) swallow -= 1;
        else submitted = true;
      } else if (args[0] === "pane" && args[1] === "send-text") {
        typed += String(args[3]);
      }
      return herdrOk("");
    });
    return runner;
  }

  test("sendTextSubmit: /login の方式選択・retry 画面でも本文を注入せず拒否する（選択リスト/再試行の誤操作防止）", async () => {
    for (const screen of [loginMethodScreen, loginRetryScreen]) {
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      const { runner } = makeSubmitHarness({ plainScreen: screen });
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 0,
      });
      await expect(manager.sendTextSubmit("s-a", "こんにちは")).rejects.toThrow(/\/login の途中/);
      expect(submitSends(runner)).toEqual([]);
    }
  });

  test.each(["plan-approval-dialog", "plan-approval-dialog-narrow", "plan-approval-2.1.337-herdr-60x16"])(
    "sendTextSubmit: プランの承認の画面（%s）では 1 キーも打たずに断る（Enter で auto 承認・Esc で却下しない, plan-approval-wait）",
    async (fixture) => {
      const screen = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "pane", `${fixture}.ansi`), "utf8");
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      // herdr の選択フッター探索窓には、スクロールバックの引用が残ることもある。
      const { runner } = makeSubmitHarness({ plainScreen: `   Enter to select · Esc to cancel\n\n${screen}` });
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 0,
      });
      await expect(manager.sendTextSubmit("s-a", "どう言う状況？", { cancelChoiceDialog: true }))
        .rejects.toThrow(/ダイアログの表示中はメッセージを送信できません/);
      expect(submitSends(runner)).toEqual([]);
      expect(runner.recorded.some((args) => args.includes("Escape"))).toBe(false);
      expect(await manager.clearInputBox("s-a")).toBe(false);
      expect(submitSends(runner)).toEqual([]);
    });

  test.each(["question-draft-2.1.340", "approval-person-only-draft-2.1.340", "approval-plan-draft-2.1.340"])(
    "sendTextSubmit: %s で下書きとダイアログをそのまま保つ（herdr）",
    async (fixture) => {
      const screen = fs.readFileSync(new URL(`./fixtures/pane/${fixture}.ansi`, import.meta.url), "utf8");
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      const { runner } = makeSubmitHarness({ plainScreen: screen });
      const manager = new HerdrSessionManager({ runner: runner.runner, store, readyTimeoutMs: 0, readyPollMs: 0 });
      await expect(manager.sendTextSubmit("s-a", "テスト本文", { cancelChoiceDialog: true }))
        .rejects.toThrow("dialog_waiting_for_draft");
      expect(submitSends(runner)).toEqual([]);
      expect(runner.recorded.some((args) => args.includes("Escape"))).toBe(false);
    },
  );

  test("sendTextSubmit: いつも届ける確認画面で本文も Esc も打たない（herdr）", async () => {
    const screen = fs.readFileSync(new URL("./fixtures/pane/held-message-always-confirm-2.1.333-60x14.ansi", import.meta.url), "utf8");
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ plainScreen: screen });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, readyTimeoutMs: 0, readyPollMs: 0, inputBoxReadyTimeoutMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "テスト本文", { cancelChoiceDialog: true }))
      .rejects.toThrow(/ダイアログの表示中はメッセージを送信できません/);
    expect(submitSends(runner)).toEqual([]);
    expect(runner.recorded.some((args) => args.includes("Escape"))).toBe(false);
  });

  test("sendLoginCode: OAuth 拒否（Press Enter to retry）は理由つきで throw し、余分な CR で retry を押さない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = makeLoginCodeRunner(0, loginRetryScreen);
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await expect(manager.sendLoginCode("s-a", "WrOnG#code")).rejects.toThrow(/status code 400/);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "WrOnG#code"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendLoginCode: 本文がコード欄に反映されなければ CR を撃たずに throw する（切り詰めたコードを焼かない）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ plainScreen: loginCodeScreen }); // エコーしない画面
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await expect(manager.sendLoginCode("s-a", "AbC123")).rejects.toThrow(/反映されませんでした/);
    expect(submitSends(runner).filter((args) => args[3] === "\r")).toEqual([]);
  });

  test("sendLoginCode: 前の入力が残った欄は C-u で空にしてから打ち、幅で切られた欄（…）でも反映を確かめて CR を撃つ", async () => {
    // 実測 2.1.325・pane 幅 119 桁: 長いコードはコード欄の行が幅で切られ `…` で終わり、末尾 6 文字は見えない。
    const marker = "  Paste code here if prompted >";
    const truncated = "*".repeat(119 - marker.length - 1) + "…";
    let field = truncated; // 前の試行で打ったコードが Enter されずに残っている
    let submitted = false;
    const runner = new MockHerdrRunner((args) => {
      if (args[0] === "pane" && args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args[0] === "pane" && args[1] === "read") {
        return herdrOk(submitted ? loginAcceptedScreen : loginCodeScreen.replace(marker, `${marker}${field}`));
      }
      if (args[0] === "pane" && args[1] === "send-text") {
        const text = String(args[3]);
        if (text === "\r") submitted = true;
        else if (text === "\u0015") field = "";
        else field = truncated;
      }
      return herdrOk("");
    });
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    const code = `${"a1B2c3D4e5".repeat(10)}#StAtE_xyz`;
    await manager.sendLoginCode("s-a", code);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u0015"],
      ["pane", "send-text", "w4:p2", code],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendLoginCode: CR を 2 回送ってもコード欄が残れば ok を返さず throw する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = makeLoginCodeRunner(99);
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await expect(manager.sendLoginCode("s-a", "AbC123")).rejects.toThrow(/受理されませんでした/);
    expect(submitSends(runner).filter((args) => args[3] === "\r")).toHaveLength(2);
  });

  test("sendLoginCode: コード入力待ち画面へ literal + CR を送り、コード欄が消えたら終える", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = makeLoginCodeRunner();
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await manager.sendLoginCode("s-a", "AbC123-xyz#StAtE456");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "AbC123-xyz#StAtE456"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendLoginCode: CR が飲まれてコード欄が残れば 1 回だけ CR を再送する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = makeLoginCodeRunner(1);
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await manager.sendLoginCode("s-a", "AbC123");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "AbC123"],
      ["pane", "send-text", "w4:p2", "\r"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendLoginCode: コード入力待ちでなければ何も送らず throw する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({});
    const manager = new HerdrSessionManager({
      runner: runner.runner, store, submitDelayMs: 0, loginPollMs: 0, loginSettleMs: 0,
    });
    await expect(manager.sendLoginCode("s-a", "AbC123")).rejects.toThrow(/入力待ちではありません/);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: 本文反映を検証し、CR が飲まれたら CR を再送する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness({
      agentStatuses: ["unknown", "idle"],
      swallowEnters: 1,
    });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "こんにちは");
    // agent 検出待ち(unknown→idle) → 本文 → CR（飲まれる） → CR 再送 → 空検知で終了。
    expect(state.statusReads).toBe(2);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "こんにちは"],
      ["pane", "send-text", "w4:p2", "\r"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: retry 直前の transcript 照合が成立したら CR は 1 回だけ（herdr）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ swallowEnters: 1 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const beforeFirstSubmit = vi.fn(() =>
      expect(submitSends(runner)).toEqual([["pane", "send-text", "w4:p2", "今回の本文"]]));
    const onUnconfirmedSubmit = vi.fn();
    const confirmSubmitted = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    await manager.sendTextSubmit("s-a", "今回の本文", { beforeFirstSubmit, confirmSubmitted, onUnconfirmedSubmit });

    expect(beforeFirstSubmit).toHaveBeenCalledTimes(1);
    expect(confirmSubmitted).toHaveBeenCalledTimes(3);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "今回の本文"], ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(onUnconfirmedSubmit).not.toHaveBeenCalled();
  });

  test("sendTextSubmit: 本文が入力欄に入らなければ、打ち直さずに throw する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ swallowTextInputs: 99 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 空の画面でも、CLI がまだ読んでいない本文は PTY に残りうる。重ね打ちも Enter も送らない。
    // 後から入っても消えるよう、本文の後ろへ C-u だけを並べる（1 行 8 字 → 3 回）。
    await expect(manager.sendTextSubmit("s-a", "重要なメッセージ")).rejects.toThrow();
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "重要なメッセージ"],
      ["pane", "send-text", "w4:p2", "\u0015".repeat(3)],
    ]);
  });

  test("sendTextSubmit: limbo が明けた後の明示再送で、1 通だけ届ける", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ swallowTextInputs: 1 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "重要なメッセージ")).rejects.toThrow(/typed text did not reach/);
    await manager.sendTextSubmit("s-a", "重要なメッセージ");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "重要なメッセージ"],
      ["pane", "send-text", "w4:p2", "\u0015".repeat(3)],
      ["pane", "send-text", "w4:p2", "重要なメッセージ"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: 入力欄で折り返された本文も反映済みと判定し再投入しない（初回送信二重化の根因①）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 全角24文字=48桁 > 内幅となる狭ペインを模す（表示幅10で折り返し）。
    const { runner } = makeSubmitHarness({ wrapWidth: 10 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const text = "このメッセージが二重になっていないか確認したいので、ZQ とだけ返して。";
    await manager.sendTextSubmit("s-a", text);
    // 折り返しをまたぐ probe でも反映済みと判定でき、本文は 1 回だけ送られる。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", text],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: 描画が遅れても、打ち直さずに反映を待って送る", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 本文を打っても画面はしばらく空のまま。空表示を「消せた」と読んで重ね打ちしない。
    const { runner, state } = makeSubmitHarness({ hideInputReads: 6 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 1000,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "はじめまして。よろしくお願いします。");
    // C-u も再投入もせず、届いた 1 通ぶんだけを送る。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "はじめまして。よろしくお願いします。"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(state.input).toBe("");
  });

  test("sendTextSubmit: 起動待ちが 12 秒を越えても、打った本文の描画を待つ猶予を残す", async () => {
    vi.useFakeTimers();
    try {
      const store = makeStore();
      store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
      const { runner } = makeSubmitHarness({ hideInputReads: 6 });
      let delayed = false;
      const manager = new HerdrSessionManager({
        store,
        runner: async (args) => {
          if (!delayed && args[0] === "pane" && args[1] === "read") {
            delayed = true;
            await new Promise((resolve) => setTimeout(resolve, 13_000));
          }
          return runner.runner(args);
        },
      });
      const send = manager.sendTextSubmit("s-a", "起動後の最初の本文");
      await vi.advanceTimersByTimeAsync(15_000);
      await send;
      expect(submitSends(runner)).toEqual([
        ["pane", "send-text", "w4:p2", "起動後の最初の本文"],
        ["pane", "send-text", "w4:p2", "\r"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("sendTextSubmit: 入力欄を空にできないときは再投入せず throw する（二重化より明示再送）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // C-u/Backspace で消えない残骸が入力欄に居座る状態を模す。
    const { runner } = makeSubmitHarness({ ghostInput: "消えない別の残骸テキスト" });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 残存が居座る画面では、本文を打つ前の残存クリアが成立しない時点で失敗する
    // （消せたつもりで打つと今回の本文が残存の後ろへ連結される）。
    await expect(manager.sendTextSubmit("s-a", "重要なメッセージ", { onResidueDiscarded: () => {} })).rejects.toThrow(
      /残っていた文字を消せなかった/,
    );
    // 本文は 1 文字も打っていない（クリアを確信できないまま重ね打ちしない）。
    const bodySends = runner.recorded.filter(
      (args) => args[1] === "send-text" && args[3] === "重要なメッセージ",
    );
    expect(bodySends).toHaveLength(0);
  });

  test("sendTextSubmit: composer がスクロールして先頭行が窓外でも末尾側 probe で反映済みと判定する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 3 論理行のうち末尾 1 行しか見えない（実測: 10行ペーストで先頭4行が capture から消失）。
    const { runner } = makeSubmitHarness({ visibleTailLines: 1 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const text = "一行目は窓の外に消える\n二行目も見えない\n三行目の末尾だけが見えている";
    await manager.sendTextSubmit("s-a", text);
    // 旧実装（本文1行目の先頭24字 probe）では構造的に偽陰性 → 再投入だった。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", text],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: 注入がダイアログを開いたら clearInputBox は書き込まず throw する（誤操作防止）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ openDialogOnText: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "ダイアログを開く本文")).rejects.toThrow(
      /did not reach the input box/,
    );
    // ダイアログへ C-u を撃ち込まない（誤 Esc/誤 Continue と同型の実害防止）。
    expect(runner.recorded.some((args) => args[1] === "send-text" && args[3] === "\u0015")).toBe(false);
    expect(
      runner.recorded.filter((args) => args[1] === "send-text" && args[3] === "ダイアログを開く本文"),
    ).toHaveLength(1);
  });

  test.each([
    ["ツール承認", "   ❯ 1. Yes\n     2. No\n\n  Esc to cancel · Tab to amend"],
    ["確認", "   ❯ Open System Settings → Screen Recording\n     Try again\n\n  Enter to confirm · Esc to cancel"],
    ["複数 MCP の承認", "   ❯ [✔] first-server\n     [✔] second-server\n     Enable selected\n  Space to select · Esc to reject all"],
  ])("sendTextSubmit: 反映待ちの間に%s画面が出ても、後片付けでキーを送らない", async (_label, dialogScreen) => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ openDialogOnText: true, dialogScreen });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "反映を待っている本文")).rejects.toThrow(/did not reach the input box/);
    expect(submitSends(runner)).toEqual([["pane", "send-text", "w4:p2", "反映を待っている本文"]]);
  });

  test("sendTextSubmit: 映らなかった本文は後から入っても消え、送り直しの本文と連結しない（CLI の描画が止まっている）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 1 回目に打った本文は画面に映らないまま、送り直しの本文が届いた時点でまとめて入る
    // （2026-12-01 実機: 負荷の高い中で起動した新規会話の初回送信が、同じ本文 2 回ぶんで届いた）。
    const { runner, state } = makeSubmitHarness({ stallTextInputsUntil: 2 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const text = "設問のその他に未確定文字を入れると勝手に確定される";
    await expect(manager.sendTextSubmit("s-a", text)).rejects.toThrow(/did not reach the input box/);
    // 打った本文の後ろへ、本文を消すのに足りる C-u を並べてから諦める（画面は空に見えている）。
    const firstAttempt = submitSends(runner);
    expect(firstAttempt[0]).toEqual(["pane", "send-text", "w4:p2", text]);
    expect(firstAttempt.slice(1).map((args) => args[3]).join("")).toMatch(/^\u0015{3,}$/);
    // アプリの送り直し。打った本文が届いた時点で、止まっていた前回の本文と C-u も順に入る。
    await manager.sendTextSubmit("s-a", text);
    expect(state.submitted).toEqual([text]);
  });

  test("clearInputBox: 消している途中で承認画面に切り替わったら、その時点でキーを止める", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({
      initialInput: "先頭の本文\n末尾の本文", openDialogOnClear: true,
      dialogScreen: "   ❯ 1. Yes\n     2. No\n\n  Esc to cancel · Tab to amend",
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store, clearKeyDelayMs: 0 });
    expect(await manager.clearInputBox("s-a")).toBe(false);
    expect(submitSends(runner)).toEqual([["pane", "send-text", "w4:p2", "\u0015"]]);
  });

  test("sendTextSubmit: 入力欄が見えない画面では 1 キーも打たずに throw する（boot-gate）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 罫線のない画面（描画崩れ/罫線が窓外/起動中）: 入力欄を特定できない。
    // 旧実装は本文を打ってから throw していた（打った本文は TUI に残留 → 明示再送で二重ターン）。
    const { runner } = makeSubmitHarness({ plainScreen: "ただのシェル出力\n$ " });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 0,
    });
    // 打つ前の拒否（配送不明にしない = 利用者の判断待ちで後ろの送信を止めない）。
    const error = await manager.sendTextSubmit("s-a", "見えない本文").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatInjectionRejectedError);
    expect(String(error)).toMatch(/ホスト側の入力欄が表示されなかったため/);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: 承認の確認（番号なしの ❯ No / Yes を含む）が出ている間は、入力欄を待たずに 1 キーも打たず断る", async () => {
    // 実機 2026-12-03（2.1.335 の auto モード・破壊的な MCP ツール）: 本人だけが答えられる確認は hook の許可を受け付けずに
    // 端末へ残る。送信のたびに入力欄を 20 秒待って「入力欄不可視」で失敗し、失敗した送信が後の送信まで止めていた。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 実測の画面は右に変更ファイルの欄が並ぶ（2.1.335）。左の列の罫線の行にも欄の文字が続くので、罫線だけの行が
    // 無く、入力欄の枠に見える行が 1 本も無い（旧実装はここで 20 秒待っていた）。
    const withPanel = (left: string[]): string =>
      left.map((line, index) => `${line.padEnd(80)}│${index === 0 ? "   No changes this session" : ""}`).join("\n");
    const rule = "─".repeat(80);
    const approvals = [
      withPanel([rule, " Tool use", " Example — Delete this item Tool: (MCP)", "", " Do you want to proceed?", " ❯ No",
        "   Yes", "", " Esc to cancel · Tab to amend"]),
      // 端末で矢印を動かした後はフッターが `Esc to cancel` 単独になり得る。
      withPanel([rule, " Do you want to proceed?", "   No", " ❯ Yes", "", " Esc to cancel"]),
      // 番号つきの承認も同じ（hook を通らない起動）。
      withPanel([rule, " Bash command", "", "   rm -rf build", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "",
        " Esc to cancel · Tab to amend"]),
    ];
    for (const plainScreen of approvals) {
      const { runner } = makeSubmitHarness({ plainScreen });
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 20_000,
      });
      const startedAt = Date.now();
      const error = await manager.sendTextSubmit("s-a", "消さないで").catch((e: unknown) => e);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      // 打つ前の拒否（配送不明にしない = 後の送信を止めない）。Esc も Enter も送らない（Esc は承認の却下になる）。
      expect(error).toBeInstanceOf(ChatInjectionRejectedError);
      expect(String(error)).toMatch(/ダイアログの表示中はメッセージを送信できません/);
      expect(submitSends(runner)).toEqual([]);
    }
  });

  test("sendTextSubmit: 起動中（入力欄未描画）の pane には打たず、入力欄が描画されてから 1 回だけ注入する（boot-gate）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2", claudeLaunchId: "prewarm" });
    // 実機 2026-09-07: 新規会話の初回送信。herdr の agent 検出は通過済みだが TUI はまだ
    // 起動バナーだけ（host 高負荷で数秒〜10 秒超）。
    const { runner, state } = makeSubmitHarness({ bootReads: 3 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
    });
    await manager.sendTextSubmit("s-a", "はじめまして");
    const firstBodyIndex = runner.recorded.findIndex(
      (args) => args[1] === "send-text" && args[3] === "はじめまして",
    );
    const readsBeforeBody = runner.recorded
      .slice(0, firstBodyIndex)
      .filter((args) => args[0] === "pane" && args[1] === "read").length;
    // 起動中の 3 読みは打たずに待ち、描画後の読み（4 回目以降）を経てから本文を打つ。
    expect(readsBeforeBody).toBeGreaterThanOrEqual(4);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "はじめまして"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(state.input).toBe("");
  });

  test("sendTextSubmit: Claude の初回は capture が失敗すると本文もキーも打たない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2", claudeLaunchId: "reopen" });
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      return { exitCode: 1, stdout: "", stderr: "pane read failed" };
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store, inputBoxReadyTimeoutMs: 0 });
    await expect(manager.sendTextSubmit("s-a", "送らない")).rejects.toThrow(/Claude の入力欄を確認できなかった/);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: Remote Control の起動時確認を Esc や本文で進めない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2", claudeLaunchId: "startup" });
    const { runner } = makeSubmitHarness({
      plainScreen: "Turn on Remote Control?\n❯ 1. Turn on\n  2. Keep off\nEnter to select",
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store, inputBoxReadyTimeoutMs: 0 });
    await expect(manager.sendTextSubmit("s-a", "最初の本文", { cancelChoiceDialog: true }))
      .rejects.toThrow(/Remote Control の起動時設定を確認/);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: fullscreen で上へスクロールされ入力欄が画面外なら、最新位置へ戻してから注入する（実機 2026-10-21）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 入力欄もダイアログのフッターも無く、最下行に herdr の案内だけが重なる画面。本文に罫線だけの行
    // （図・区切り線）があっても入力欄と取り違えない（取り違えると隠れたダイアログへ本文を打つ）。
    const scrolledScreen = [
      "⏺ 提出の前に、決めていただきたいことが3つあります。",
      "",
      "  " + "─".repeat(60),
      "  1. 1.1 にする",
      "  2. 1.0.1 にする",
      "",
      "⏺ 本文の続き                         2 new messages (click) ↓                ",
    ].join("\n");
    const { runner, state } = makeSubmitHarness({ scrolledScreen });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => true,
    });
    await manager.sendTextSubmit("s-a", "どういう状況？");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\u001b[1;5F"],
      ["pane", "send-text", "w4:p2", "どういう状況？"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(state.input).toBe("");
  });

  test("sendTextSubmit: 戻した後に画面を読めなければ、隠れたダイアログへ打たないよう 1 キーも打たずに拒否する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文\n  1. 1.1 にする\n⏺ 続き                    Jump to bottom: fn+↓ to scroll          ";
    const { runner } = makeSubmitHarness({ scrolledScreen, readFailsAfterJump: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => true,
    });
    await expect(manager.sendTextSubmit("s-a", "本文")).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    expect(submitSends(runner)).toEqual([["pane", "send-text", "w4:p2", "\u001b[1;5F"]]);
  });

  test("sendTextSubmit: 戻すキーが効かず隠れたままなら、答えずに送る指定の無い送信は 1 キーも打たずに拒否する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文                     Jump to bottom: fn+↓ to scroll        ";
    const { runner } = makeSubmitHarness({ scrolledScreen, jumpIgnored: true, escapeRevealsInput: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 20_000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => true,
    });
    // 1 キーも打っていない「打つ前の拒否」として返す（配送不明にすると hub が以降の送信を止める）。
    // 入力欄待ちの上限（20 秒）は待たない（戻すのは 1 回だけ試す）。
    const startedAt = Date.now();
    const error = await manager.sendTextSubmit("s-a", "本文").catch((e: unknown) => e);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(error).toBeInstanceOf(ChatInjectionRejectedError);
    expect(String(error)).toMatch(/上へスクロールされていて入力欄が見えない/);
    // Esc は送らない（答えずに送る指定が無い送信で、隠れたダイアログを閉じない）。
    expect(submitSends(runner)).toEqual([["pane", "send-text", "w4:p2", "\u001b[1;5F"]]);
  });

  test("sendTextSubmit: 「一番下へ戻る」の割り当てが既定でなければ戻すキーを送らない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文                     Jump to bottom (meta+g) ↓        ";
    const { runner } = makeSubmitHarness({ scrolledScreen });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 20_000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => false,
    });
    await expect(manager.sendTextSubmit("s-a", "本文")).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: 戻せないとき、答えずに送る送信は隠れたダイアログを Esc で 1 回だけ閉じて入力欄へ送る", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文\n  " + "─".repeat(60) + "\n⏺ 続き                    Jump to bottom: fn+↓ to scroll          ";
    for (const jumpAllowed of [true, false]) {
      // 戻すキーが効かない環境 / 割り当てが既定でない環境のどちらでも、Esc で閉じれば入力欄が下に出る。
      const { runner, state } = makeSubmitHarness({ scrolledScreen, jumpIgnored: true, escapeRevealsInput: true });
      const manager = new HerdrSessionManager({
        runner: runner.runner, store,
        submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
        readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
        jumpSettleMs: 0, scrollBottomKeyAvailable: () => jumpAllowed,
      });
      let cancelled = 0;
      await manager.sendTextSubmit("s-a", "（設問への回答）\n・テスト → B", {
        cancelChoiceDialog: true, onChoiceDialogCancelled: () => { cancelled += 1; },
      });
      const sends = submitSends(runner).map((args) => args.slice(1));
      expect(sends.filter((args) => args[2] === "Escape")).toHaveLength(1);
      expect(sends.some((args) => args[2] === "\u001b[1;5F")).toBe(jumpAllowed);
      // Esc の後に本文と CR。
      const escAt = sends.findIndex((args) => args[2] === "Escape");
      expect(sends.slice(escAt + 1).map((args) => args[2])).toEqual(["（設問への回答）\n・テスト → B", "\r"]);
      expect(cancelled).toBe(1);
      expect(state.input).toBe("");
    }
  });

  test("sendTextSubmit: 隠れた設問を Esc で閉じた直後に画面を読めなくなっても、閉じたことは必ず伝え、本文は打たない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文                     Jump to bottom: fn+↓ to scroll        ";
    const { runner } = makeSubmitHarness({
      scrolledScreen, jumpIgnored: true, escapeRevealsInput: true, readFailsAfterEscape: true,
    });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => false,
    });
    let cancelled = 0;
    const error = await manager.sendTextSubmit("s-a", "本文", {
      cancelChoiceDialog: true, onChoiceDialogCancelled: () => { cancelled += 1; },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatInjectionRejectedError);
    // 伝え漏れると hub が閉じた設問を再提示し、答え直した回答が「設問が出ていなかった」で捨てられる。
    expect(cancelled).toBe(1);
    expect(String(error)).toMatch(/設問は閉じましたが/);
    expect(submitSends(runner)).toEqual([["pane", "send-keys", "w4:p2", "Escape"]]);
  });

  test("sendTextSubmit: 送信を確かめられなかった自分の本文が残っていたら、消さずに送り出してから注入する（知らせない）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    // 1 通目は CLI が止まっていて CR が効かない → 自分の未確定本文として覚える（アプリでは送信済み）。
    const { runner, state } = makeSubmitHarness({ swallowEnters: 1000 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "止まっていた間の本文", { onUnconfirmedSubmit: () => {} });
    expect(state.input).toBe("止まっていた間の本文");
    state.swallowEnters = 0;
    runner.recorded.length = 0;
    const discarded: string[] = [];
    await manager.sendTextSubmit("s-a", "次の本文", {
      recordedPromptText: () => "もっと前の発話", onResidueDiscarded: (text) => discarded.push(text),
    });
    // 消すと送ったはずの発話が失われる。送り出してから今回の本文。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "\r"],
      ["pane", "send-text", "w4:p2", "次の本文"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(discarded).toEqual([]);
  });

  test("sendTextSubmit: Esc でも入力欄が出なければ、閉じた扱いにして本文は 1 キーも打たずに拒否する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const scrolledScreen = "⏺ 本文                     Jump to bottom: fn+↓ to scroll        ";
    const { runner } = makeSubmitHarness({ scrolledScreen, jumpIgnored: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 5000,
      jumpSettleMs: 0, scrollBottomKeyAvailable: () => false,
    });
    let cancelled = 0;
    const error = await manager.sendTextSubmit("s-a", "本文", {
      cancelChoiceDialog: true, onChoiceDialogCancelled: () => { cancelled += 1; },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatInjectionRejectedError);
    // Esc は送ったので「閉じた」扱い（設問を再提示して Esc を重ねない）。本文は打たない。
    expect(String(error)).toMatch(/設問は閉じましたが/);
    expect(cancelled).toBe(1);
    // Esc は 1 回だけ（2 回目は巻き戻し画面を開く）。
    expect(submitSends(runner)).toEqual([["pane", "send-keys", "w4:p2", "Escape"]]);
  });

  test("sendTextSubmit: 入力欄が上限まで描画されなければ 1 キーも打たずに throw する（残留→明示再送の二重ターンを作らない）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ bootReads: 1000 });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, clearKeyDelayMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0, inputBoxReadyTimeoutMs: 0,
    });
    await expect(manager.sendTextSubmit("s-a", "はじめまして")).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: 送出が選択ダイアログを開いたら Enter を再送しない（誤 Continue 防止）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ openDialogOnEnter: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "/remote-control");
    // ダイアログのカーソル行（❯ Continue）を未送信テキスト扱いして CR を再送しない。
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "/remote-control"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("screenHasConfirmFooter: 確認系ダイアログのフッターを行頭照合で拾い、送信前 Esc の判定には混ぜない", () => {
    // 実測 2.1.318: Computer Use の権限案内（番号なし ❯ メニュー + `Enter to confirm · Esc to cancel`）。
    const screen = "   ❯ Open System Settings → Screen Recording\n     Try again\n\n\n  Enter to confirm · Esc to cancel";
    expect(screenHasConfirmFooter(screen)).toBe(true);
    expect(screenHasConfirmFooter("\u001b[2m  Enter to confirm · Esc to cancel\u001b[0m")).toBe(true);
    expect(screenHasConfirmFooter("フッターに「Enter to confirm」が出ます")).toBe(false);
    // フォルダ信頼確認の Esc は Claude を終了させるので、送信前に閉じる判定（選択フッター）には入れない。
    expect(screenHasSelectionFooter(screen)).toBe(false);
  });

  test("selectionDialogVisible: 本文が「Enter to select」を引用しても偽陽性にしない（行頭照合）", () => {
    // 実フッター（行頭）は検出する。
    expect(screenHasSelectionFooter("   ❯ Continue\n   Enter to select · Esc to continue")).toBe(true);
    // チャット本文の引用（文中・箇条書き・かぎ括弧）は検出しない。
    expect(screenHasSelectionFooter("  - ダイアログ表示中（\"Enter to select\"）は再送しない")).toBe(false);
    expect(screenHasSelectionFooter("フッターに「Enter to select」が出ます")).toBe(false);
    // /login のコード入力待ち（実測 2.1.241 / 2.1.281）も行頭一致だけを採用する。
    // 実画面には必ず `Login` タイトルとサインイン URL があり、それを /login 固有の陽性根拠として
    // 要求する（マーカー + `Esc to cancel` だけでは、本文の折り返し + 別ダイアログのフッターで
    // 誤発火して送信が偽の理由で止まる。2026-09-24 のセルフレビューで実測再現）。
    expect(screenHasLoginCodePrompt(
      "  Login\n  Paste code here if prompted >\n  Esc to cancel",
    )).toBe(true);
    expect(screenHasLoginCodePrompt("本文で「Paste code here if prompted」に触れただけ")).toBe(false);
    // 陽性根拠が無い（タイトル / 案内行 / サインイン URL のどれも無い）フレームは採らない。
    expect(screenHasLoginCodePrompt("  Paste code here if prompted >\n  Esc to cancel")).toBe(false);
  });

  test("sendTextSubmit: 注入前にダイアログが開いていたら Esc で閉じてから本文を流す", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ dialogInitiallyOpen: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    await manager.sendTextSubmit("s-a", "こんにちは");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-keys", "w4:p2", "Escape"],
      ["pane", "send-text", "w4:p2", "こんにちは"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: Esc でダイアログが閉じなければ本文を打たずに失敗する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ dialogInitiallyOpen: true, escapeStuck: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, choiceCancelPollMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    let cancelled = 0;
    const attempt = manager.sendTextSubmit("s-a", "こんにちは", {
      cancelChoiceDialog: true, onChoiceDialogCancelled: () => { cancelled += 1; },
    });
    await expect(attempt).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    await expect(attempt).rejects.toThrow(/選択肢を閉じられなかった/);
    // Esc は 1 回だけ（撃ち直すと、閉じた後の入力欄で巻き戻し画面が開く）。本文は打たない。
    expect(submitSends(runner)).toEqual([["pane", "send-keys", "w4:p2", "Escape"]]);
    expect(cancelled).toBe(0);
  });

  test("sendTextSubmit: ダイアログを閉じたら onChoiceDialogCancelled を 1 回だけ呼ぶ", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ dialogInitiallyOpen: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, choiceCancelPollMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    let cancelled = 0;
    await manager.sendTextSubmit("s-a", "こんにちは", {
      cancelChoiceDialog: true, onChoiceDialogCancelled: () => { cancelled += 1; },
    });
    expect(cancelled).toBe(1);
    expect(submitSends(runner)).toEqual([
      ["pane", "send-keys", "w4:p2", "Escape"],
      ["pane", "send-text", "w4:p2", "こんにちは"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
  });

  test("sendTextSubmit: cancelChoiceDialog で画面を判別できなければ 1 キーも打たない", async () => {
    // hub は「未回答の設問がある」と知っている。判別できない画面へ本文を打つと選択肢へ落ちる。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const rule = "─".repeat(40);
    // 罫線はある（描画ゲートは通る）が、バーもダイアログのフッターも見えない。
    const { runner } = makeSubmitHarness({
      plainScreen: [rule, "  1. りんご", "  2. みかん", rule].join("\n"),
    });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, choiceCancelPollMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    const attempt = manager.sendTextSubmit("s-a", "1", { cancelChoiceDialog: true });
    await expect(attempt).rejects.toBeInstanceOf(ChatInjectionRejectedError);
    await expect(attempt).rejects.toThrow(/設問の画面を確認できなかった/);
    expect(submitSends(runner)).toEqual([]);
  });

  test("sendTextSubmit: 本文がフッター文言を引用していても、入力欄を見ているなら Esc を打たない", async () => {
    // Esc は処理中の Claude を中断するキーでもある。30 行窓は会話本文を含むので、
    // ボトムバーが見えているフレームでは撃たない。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const rule = "─".repeat(40);
    const { runner } = makeSubmitHarness({
      plainScreen: ["Enter to select · Esc to cancel", rule, "❯ ", rule, "  ⏸ manual mode on"].join("\n"),
    });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0, choiceCancelPollMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 画面を固定しているので本文の反映検証は通らない（ここで見たいのは Esc の有無だけ）。
    await manager.sendTextSubmit("s-a", "ふつうの本文", { cancelChoiceDialog: true }).catch(() => {});
    expect(submitSends(runner).some((args) => args[3] === "Escape")).toBe(false);
  });

  test("sendTextSubmit: シェルモード（先頭 `!`）は 1 回の注入で成立し重ね打ちしない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness();
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 先頭 `!` はモード記号に吸われ入力欄には `! ls -la` と描画される。旧実装は `❯` 行が
    // 消えるため反映検証が必ず失敗し、3 回重ね打ちしてから throw していた（実障害 2026-08-03）。
    await manager.sendTextSubmit("s-a", "!ls -la");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-text", "w4:p2", "!ls -la"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(state.input).toBe("");
    expect(state.shellMode).toBe(false);
  });

  test("sendTextSubmit: シェルモードのまま残った入力欄は Backspace で通常入力へ戻してから注入する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner, state } = makeSubmitHarness({ initiallyShellMode: true });
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });
    // 戻さずに注入すると通常メッセージがそのままシェルコマンドとして実行される。
    await manager.sendTextSubmit("s-a", "こんにちは");
    expect(submitSends(runner)).toEqual([
      ["pane", "send-keys", "w4:p2", "Backspace"],
      ["pane", "send-text", "w4:p2", "こんにちは"],
      ["pane", "send-text", "w4:p2", "\r"],
    ]);
    expect(state.shellMode).toBe(false);
  });

  test("sendTextSubmit: 入力欄判定は viewport 全体を読む（--lines で切らない）", async () => {
    // `--source visible` は viewport 全行を返す（--lines は無視される）。末尾 N 行へ
    // 切ると大きな端末で上罫線が窓外に出て入力欄を見失う（63 行端末で 26 行 /
    // 120 行端末で 55 行まで入力欄が伸びる実測）。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness();
    const manager = new HerdrSessionManager({
      runner: runner.runner, store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });

    await manager.sendTextSubmit("s-a", "こんにちは");

    const reads = runner.recorded.filter((args) => args[0] === "pane" && args[1] === "read");
    expect(reads.length).toBeGreaterThan(0);
    for (const args of reads) {
      expect(args).toContain("--source");
      expect(args).toContain("visible");
      expect(args).not.toContain("--lines");
    }
  });

  test("sendTextSubmit: Backspace 送出が失敗してもシェルモード離脱は諦めて本文注入へ進む", async () => {
    // 補助操作のエラーを表に出すと「送信できない」原因が Backspace 失敗に見えてしまう。
    // 実エラーは続く send-text の失敗として顕在化させる（fail-open）。
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const { runner } = makeSubmitHarness({ initiallyShellMode: true });
    const manager = new HerdrSessionManager({
      // Backspace だけ失敗させ、他はハーネスへ委譲する。
      runner: async (args) => {
        if (args[1] === "send-keys" && args[3] === "Backspace") {
          return { exitCode: 1, stdout: "", stderr: "pane not found" };
        }
        return runner.runner(args);
      },
      store,
      submitDelayMs: 0, submitVerifyDelayMs: 0, inputVerifyTimeoutMs: 0,
      readyTimeoutMs: 5000, readyPollMs: 0,
    });

    // throw せず本文注入まで進む（シェルモードのままなので TUI 側の実行結果は claude 任せ）。
    await expect(manager.sendTextSubmit("s-a", "こんにちは")).resolves.toBeUndefined();
    expect(runner.recorded.some((args) => args[1] === "send-text" && args[3] === "こんにちは")).toBe(true);
  });

  test("extractClaudeInputBox: 罫線に挟まれた領域だけを入力欄として読み、モード記号を分離する", () => {
    const rule = "─".repeat(40);
    const normal = [`❯ 過去のエコー`, rule, "❯ 未送信の本文", rule, "  ⏸ manual mode on"].join("\n");
    expect(extractClaudeInputBox(normal)).toEqual({ prompt: "❯", text: "未送信の本文" });
    // シェルモード: プロンプトが `!` になり、記号は本文に残らない。
    const shell = [`⏺ ok`, rule, "! ls -la", rule, "  ! for shell mode"].join("\n");
    expect(extractClaudeInputBox(shell)).toEqual({ prompt: "!", text: "ls -la" });
    // 名前付き会話は上罫線中央にタイトルが埋まる（全文字一致では外れる）。
    const titled = ["───── 会話タイトル ──", "❯ 本文", rule, "  ⏸ manual"].join("\n");
    expect(extractClaudeInputBox(titled)).toEqual({ prompt: "❯", text: "本文" });
    // 罫線が無い画面は最後の `❯` 行 1 行だけ（フッターを未送信本文と誤認しない）。
    expect(extractClaudeInputBox("❯ のこり\n  ⏸ manual mode on")).toEqual({
      prompt: "❯", text: "のこり",
    });
    expect(extractClaudeInputBox("何も無い画面")).toBeNull();
  });

  test("typedTextProbe: シェルモードの先頭 `!` は照合キーから落とす", () => {
    expect(typedTextProbe("!ls -la")).toBe("ls -la");
    expect(typedTextProbe("こんにちは")).toBe("こんにちは");
    expect(typedTextProbe("!")).toBeNull();
  });

  test("capturePane: joinWrappedLines は recent-unwrapped、空なら visible 末尾へフォールバック", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const visibleBody = ["l1", "l2", "l3", "l4", "", ""].join("\n");
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args.includes("recent-unwrapped")) return herdrOk("");
      if (args.includes("visible")) return herdrOk(visibleBody);
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    // recent が空 → visible の末尾 N 行（末尾空行は削る）。
    expect(await manager.capturePane("s-a", { lines: 2, joinWrappedLines: true })).toBe("l3\nl4");
    // 非 join は最初から visible。
    expect(await manager.capturePane("s-a", { lines: 3 })).toBe("l2\nl3\nl4");
    // recent に中身があればそのまま採用。
    const runner2 = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args.includes("recent-unwrapped")) return herdrOk("recent-tail\n");
      return herdrOk(visibleBody);
    });
    const manager2 = new HerdrSessionManager({ runner: runner2.runner, store });
    expect(await manager2.capturePane("s-a", { lines: 2, joinWrappedLines: true })).toBe("recent-tail");
  });

  test("capturePane: recent-unwrapped に残ったアカウント確認より viewport を優先する", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const stale = [
      "▔▔▔▔▔▔▔▔▔▔▔▔▔", "This session belongs to another account",
      "Started as    another account", "Logged in as  current@example.invalid",
      "❯ Exit Claude Code", "  Change login", "  Copy to current@example.invalid and continue",
      "Enter to confirm · Esc to exit",
    ].join("\n");
    let viewport = "Copy this session to current@example.invalid?\n\n❯ Go Back\n\nEnter to confirm · Esc to cancel";
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args.includes("recent-unwrapped")) return herdrOk(stale);
      if (args.includes("visible")) return herdrOk(viewport);
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    expect(await manager.capturePane("s-a", { lines: 60, joinWrappedLines: true })).toBe(viewport);
    viewport = "";
    expect(await manager.capturePane("s-a", { lines: 60, joinWrappedLines: true })).toBe("");
  });

  test("agentProcessAlive: claude は生存、シェルは死亡、herdr 失敗は安全側 true", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const make = (result: HerdrCommandResult): HerdrSessionManager =>
      new HerdrSessionManager({
        runner: new MockHerdrRunner((args) =>
          args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w4:p2" }])) : result,
        ).runner,
        store,
      });
    expect(await make(herdrOk(processInfoJson("claude"))).agentProcessAlive("s-a")).toBe(true);
    expect(await make(herdrOk(processInfoJson("zsh"))).agentProcessAlive("s-a")).toBe(false);
    expect(await make(herdrOk(processInfoJson("bash", "claude"))).agentProcessAlive("s-a")).toBe(true);
    expect(await make({ exitCode: 1, stdout: "", stderr: "x" }).agentProcessAlive("s-a")).toBe(true);
  });

  test("agentProcessIds: 前面 pid を返し、pane 不在・herdr 失敗・空の結果は取得不能(null)", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const make = (result: HerdrCommandResult | Error, panes = [{ pane_id: "w4:p2" }]): HerdrSessionManager =>
      new HerdrSessionManager({
        runner: new MockHerdrRunner((args) => {
          if (args[1] === "list") return herdrOk(paneListJson(panes));
          if (result instanceof Error) throw result;
          return result;
        }).runner,
        store,
      });
    expect(await make(herdrOk(processInfoJson("claude"))).agentProcessIds("s-a")).toEqual([1]);
    expect(await make(herdrOk(processInfoJson("claude")), []).agentProcessIds("s-a")).toBeNull();
    expect(await make({ exitCode: 1, stdout: "", stderr: "x" }).agentProcessIds("s-a")).toBeNull();
    expect(await make(new Error("boom")).agentProcessIds("s-a")).toBeNull();
    expect(await make(herdrOk(JSON.stringify({ result: { process_info: {} } }))).agentProcessIds("s-a")).toBeNull();
  });

  test("paneProcessId: 前面グループでなく shell_pid を使い、不在・失敗・不正値は null", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const make = (result: HerdrCommandResult | Error, panes = [{ pane_id: "w4:p2" }]): HerdrSessionManager =>
      new HerdrSessionManager({
        runner: new MockHerdrRunner((args) => {
          if (args[1] === "list") return herdrOk(paneListJson(panes));
          if (result instanceof Error) throw result;
          return result;
        }).runner,
        store,
      });
    const info = (shell_pid: unknown): HerdrCommandResult => herdrOk(JSON.stringify({
      result: { process_info: { shell_pid, foreground_process_group_id: 300, foreground_processes: [{ pid: 310 }] } },
    }));
    expect(await make(info(100)).paneProcessId("s-a")).toBe(100);
    expect(await make(info(100), []).paneProcessId("s-a")).toBeNull();
    expect(await make({ exitCode: 1, stdout: "", stderr: "error" }).paneProcessId("s-a")).toBeNull();
    expect(await make(new Error("unavailable")).paneProcessId("s-a")).toBeNull();
    for (const invalid of [undefined, "100", 0, -1, 1.5]) {
      expect(await make(info(invalid)).paneProcessId("s-a")).toBeNull();
    }
  });

  test("agentProcessAlive: launch 直後の猶予窓ではシェル前面を起動中として生存扱い", async () => {
    // pane 作成 → 初期シェル → `exec zsh -lc` → claude exec の間は前面がシェルに見える。
    // 窓内（createdAt が HERDR_LAUNCH_GRACE_SECONDS 未満前）は true、窓外は従来どおり false。
    const store = makeStore();
    const now = 10_000;
    store.put({ name: "s-fresh", cwd: "/a", createdAt: now - 3, backend: "herdr", herdrPaneId: "w4:p2" });
    store.put({
      name: "s-old", cwd: "/b", createdAt: now - HERDR_LAUNCH_GRACE_SECONDS, backend: "herdr",
      herdrPaneId: "w4:p3",
    });
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") {
        return herdrOk(paneListJson([{ pane_id: "w4:p2" }, { pane_id: "w4:p3" }]));
      }
      if (args[1] === "process-info") return herdrOk(processInfoJson("zsh"));
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store, now: () => now });
    expect(await manager.agentProcessAlive("s-fresh")).toBe(true);
    expect(await manager.agentProcessAlive("s-old")).toBe(false);
    // 時計の巻き戻り（createdAt が未来）は窓外: 猶予が恒久化しない。
    store.put({ name: "s-future", cwd: "/c", createdAt: now + 5, backend: "herdr", herdrPaneId: "w4:p2" });
    expect(await manager.agentProcessAlive("s-future")).toBe(false);
  });

  test("reattach: launch 直後のシェル前面 pane は掃除せず attached（2026-09-06 実機回帰）", async () => {
    // iOS は prepare ack の直後に reattach を送る。起動中の pane を「シェル化＝死亡」と
    // 誤判定して pane close → resume 再起動すると、二重起動と backend 欄無し応答を招く。
    const store = makeStore();
    const now = 20_000;
    store.put({ name: "s-boot", cwd: "/work", createdAt: now - 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2", label: "s-boot" }]));
      if (args[1] === "process-info") return herdrOk(processInfoJson("zsh"));
      if (args[1] === "read") return herdrOk("booting\n");
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store, now: () => now });
    const result = await manager.reattach("s-boot");
    expect(result).toEqual({
      kind: "attached",
      info: { name: "s-boot", cwd: "/work", alive: true, backend: "herdr" },
      recentOutput: "booting",
    });
    expect(runner.recorded).not.toContainEqual(["pane", "close", "w4:p2"]);
  });

  test("reattach: pane 不在は session_not_found、シェル化 pane は掃除して再起動導線へ", async () => {
    const store = makeStore();
    store.put({ name: "s-gone", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p9" });
    store.put({ name: "s-stale", cwd: "/b", createdAt: 2, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2", label: "s-stale" }]));
      if (args[1] === "process-info") return herdrOk(processInfoJson("zsh"));
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });

    const gone = await manager.reattach("s-gone");
    expect(gone.kind).toBe("notFound");

    const stale = await manager.reattach("s-stale");
    expect(stale.kind).toBe("notFound");
    expect(runner.recorded).toContainEqual(["pane", "close", "w4:p2"]);
  });

  test("reattach: 生存 claude は attached で末尾出力を返す", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/work", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) => {
      if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w4:p2" }]));
      if (args[1] === "process-info") return herdrOk(processInfoJson("claude"));
      if (args[1] === "read") return herdrOk("recent output\n");
      return herdrOk("");
    });
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    const result = await manager.reattach("s-a");
    expect(result).toEqual({
      kind: "attached",
      info: { name: "s-a", cwd: "/work", alive: true, backend: "herdr" },
      recentOutput: "recent output",
    });
  });

  test("stopServerIfEmpty: pane ゼロなら server stop、pane ありや server 不通は何もしない", async () => {
    const cases: { panes: { pane_id: string }[] | null; expectStop: boolean }[] = [
      { panes: [], expectStop: true },
      { panes: [{ pane_id: "w1:p1" }], expectStop: false },
      { panes: null, expectStop: false }, // server 不通(list 非0)
    ];
    for (const c of cases) {
      const runner = new MockHerdrRunner((args) => {
        if (args[1] === "list") {
          return c.panes === null
            ? { exitCode: 1, stdout: "", stderr: "connect error" }
            : herdrOk(paneListJson(c.panes));
        }
        return herdrOk("");
      });
      const manager = new HerdrSessionManager({ runner: runner.runner, store: makeStore() });
      await manager.stopServerIfEmpty();
      const stops = runner.recorded.filter((args) => args[0] === "server" && args[1] === "stop");
      expect(stops.length, JSON.stringify(c)).toBe(c.expectStop ? 1 : 0);
    }
  });

  test("kill: 記録済み pane を閉じる。pane 不在は HerdrFailedError", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w4:p2" });
    const runner = new MockHerdrRunner((args) =>
      args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w4:p2" }])) : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await manager.kill("s-a");
    expect(runner.recorded).toContainEqual(["pane", "close", "w4:p2"]);

    const emptyRunner = new MockHerdrRunner(() => herdrOk(paneListJson([])));
    const manager2 = new HerdrSessionManager({ runner: emptyRunner.runner, store });
    await expect(manager2.kill("s-a")).rejects.toBeInstanceOf(HerdrFailedError);
  });
});

describe("resolveHerdrSessionPane（記録 pane ID の取り違え防止）", () => {
  const pane = (paneId: string, label: string | null, terminalId: string | null = null) =>
    ({ paneId, label, tabId: null, workspaceId: null, terminalId, cwd: null });
  const known = new Set(["s-a", "s-other"]);
  const names = (label: string) => known.has(label);

  test("端末 ID を記録していれば、pane ID が同じでも端末が違う pane は採らない（振り直し後の取り違え）", () => {
    expect(resolveHerdrSessionPane([pane("w1:p1", null, "term_new")], "s-a", "w1:p1", names, { terminalId: "term_old" }))
      .toBeNull();
    expect(resolveHerdrSessionPane([pane("w1:p1", "my work", "term_old")], "s-a", "w1:p1", names, { terminalId: "term_old" })
      ?.paneId).toBe("w1:p1");
  });

  test("専用セッション以外では、端末 ID が記録と違う pane は label が一致しても採らない（復元されたタブ, レビュー指摘 3）", () => {
    expect(resolveHerdrSessionPane([pane("w1:p9", "s-a", "term_restored")], "s-a", "w1:p1", names,
      { terminalId: "term_mine", herdrSession: "default" })).toBeNull();
    // 専用セッションは従来どおり label で採る（stale 掃除 → 自前の起動で resume）。
    expect(resolveHerdrSessionPane([pane("w1:p9", "s-a", "term_restored")], "s-a", "w1:p1", names,
      { terminalId: "term_mine" })?.paneId).toBe("w1:p9");
  });

  test("専用セッション以外では、端末 ID の記録が無い pane ID だけの一致は採らない（利用者の pane を指し得る）", () => {
    expect(resolveHerdrSessionPane([pane("w1:p1", null)], "s-a", "w1:p1", names, { herdrSession: "default" })).toBeNull();
    // label（= セッション名）が一致すれば採る。
    expect(resolveHerdrSessionPane([pane("w1:p2", "s-a")], "s-a", "w1:p1", names, { herdrSession: "default" })?.paneId)
      .toBe("w1:p2");
    // 専用セッションの旧記録は従来どおり。
    expect(resolveHerdrSessionPane([pane("w1:p1", null)], "s-a", "w1:p1", names)?.paneId).toBe("w1:p1");
  });

  test("記録 ID の pane が同じ label なら採用する", () => {
    expect(resolveHerdrSessionPane([pane("w1:p1", "s-a")], "s-a", "w1:p1", names)?.paneId).toBe("w1:p1");
  });

  test("記録 ID が振り直されて別の Tailii 会話の pane を指すときは label で引き直す", () => {
    const panes = [pane("w1:p1", "s-other"), pane("w1:p2", "s-a")];
    expect(resolveHerdrSessionPane(panes, "s-a", "w1:p1", names)?.paneId).toBe("w1:p2");
    expect(resolveHerdrSessionPane([pane("w1:p1", "s-other")], "s-a", "w1:p1", names)).toBeNull();
  });

  test("利用者が herdr 上で pane 名を変えた会話は記録 ID で追い続ける", () => {
    expect(resolveHerdrSessionPane([pane("w1:p1", "my work")], "s-a", "w1:p1", names)?.paneId).toBe("w1:p1");
  });

  test("label の無い pane は記録 ID を信じる", () => {
    expect(resolveHerdrSessionPane([pane("w1:p1", null)], "s-a", "w1:p1", names)?.paneId).toBe("w1:p1");
  });

  test("記録 ID か label で解決できるときは Tailii セッション名を引かない（メタ読み込みは重い）", () => {
    let calls = 0;
    const counting = (label: string) => {
      calls += 1;
      return known.has(label);
    };
    resolveHerdrSessionPane([pane("w1:p1", "s-a")], "s-a", "w1:p1", counting);
    resolveHerdrSessionPane([pane("w1:p1", "s-other"), pane("w1:p2", "s-a")], "s-a", "w1:p1", counting);
    expect(calls).toBe(0);
  });
});

describe("pane 名を変えられた会話・旧サーバー（HerdrSessionManager）", () => {
  const mismatch = JSON.stringify({
    id: "cli:pane:list",
    error: { code: "protocol_mismatch", message: "client protocol 22 is newer than server protocol 17" },
  });

  test("利用者が pane 名を変えても生存扱い（reaper の誤回収・二重起動を防ぐ）", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const runner = new MockHerdrRunner((args) =>
      args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w1:p1", label: "my work" }])) : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    expect((await manager.list()).find((info) => info.name === "s-a")?.alive).toBe(true);
    expect((await manager.listLive())?.find((info) => info.name === "s-a")?.alive).toBe(true);
  });

  test("通常の入出力経路（findPane）はメタ全件を読まない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const all = vi.spyOn(store, "all");
    const runner = new MockHerdrRunner((args) =>
      args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w1:p1", label: "s-a" }])) : herdrOk("x"),
    );
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await manager.capturePane("s-a");
    await manager.sendKeys("s-a", ["Escape"]);
    expect(all).not.toHaveBeenCalled();
  });

  test("旧サーバーで pane list が拒否されると、送信・読み取りの失敗は更新の案内になる", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const runner = new MockHerdrRunner(() => ({ exitCode: 1, stdout: "", stderr: mismatch }));
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await expect(manager.sendKeys("s-a", ["Escape"])).rejects.toThrow("herdr session stop tailii");
    await expect(manager.capturePane("s-a")).rejects.toThrow("herdr session stop tailii");
    // reaper 向けの listLive は従来どおり「取得不能 = null」。
    expect(await manager.listLive()).toBeNull();
  });

  test("pane が本当に無いときは従来どおり pane not found", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const runner = new MockHerdrRunner(() => herdrOk(paneListJson([])));
    const manager = new HerdrSessionManager({ runner: runner.runner, store });
    await expect(manager.sendKeys("s-a", ["Escape"])).rejects.toThrow("pane not found");
  });
});

describe("herdr 入出力の pane 一覧", () => {
  const paneNotFound: HerdrCommandResult = {
    exitCode: 1, stdout: "", stderr: '{"error":{"code":"pane_not_found","message":"pane not found"}}',
  };

  test("同じセッションの画面取得は一覧を再利用し、キー送信は期限内でも最新の端末 ID を照合する", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const store = makeStore();
      store.put({
        name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr",
        herdrSession: "shared", herdrPaneId: "w1:p1", herdrTerminalId: "term_original",
      });
      store.put({
        name: "s-b", cwd: "/b", createdAt: 2, backend: "herdr", herdrSession: "shared", herdrPaneId: "w1:p2",
      });
      const sibling = { pane_id: "w1:p2", label: "s-b" };
      let panes: Parameters<typeof paneListJson>[0] = [
        { pane_id: "w1:p1", label: "s-a", terminal_id: "term_original" },
        sibling,
      ];
      const runner = new MockHerdrRunner((args) =>
        args[1] === "list" ? herdrOk(paneListJson(panes)) : herdrOk("first\nlast\n"));
      const manager = new HerdrSessionManager({ runner: runner.runner, store });
      const listCalls = () => runner.recorded.filter((args) => args[1] === "list");

      expect(await Promise.all([manager.capturePane("s-a", { lines: 1 }), manager.captureVisibleAnsi("s-b")]))
        .toEqual(["last", "first\nlast"]);
      expect(listCalls()).toHaveLength(1);
      expect(runner.recorded).toContainEqual(["pane", "read", "w1:p2", "--source", "visible", "--format", "ansi"]);
      vi.advanceTimersByTime(250);
      expect(await manager.capturePane("s-a", { lines: 1 })).toBe("last");
      await manager.captureVisibleAnsi("s-a");
      expect(listCalls()).toHaveLength(1);
      expect(runner.recorded.at(-1)).toEqual(["pane", "read", "w1:p1", "--source", "visible", "--format", "ansi"]);

      // 古い ID へも送信できる状態で、同じ端末の新しい ID にだけ送信する。
      panes = [
        { pane_id: "w1:p1", label: "s-a", terminal_id: "term_recycled" },
        { pane_id: "w1:p3", label: "s-a", terminal_id: "term_original" },
        sibling,
      ];
      await manager.sendKeys("s-a", ["Escape"]);
      expect(listCalls()).toHaveLength(2);
      expect(runner.recorded.at(-1)).toEqual(["pane", "send-keys", "w1:p3", "Escape"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("ペインが消えたら同じ herdr セッションの一覧を引き直し、ラベルと端末 ID で再解決する", async () => {
    const store = makeStore();
    const meta = {
      name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr" as const,
      herdrPaneId: "w1:p1", herdrSession: "shared", herdrTerminalId: "term_original",
    };
    store.put(meta);
    let moved = false;
    const calls: string[][] = [];
    const manager = new HerdrSessionManager({ store, runnerFor: (session) => async (args) => {
      calls.push([session, ...args]);
      if (args[1] === "list") {
        return herdrOk(paneListJson(moved
          ? [{ pane_id: "w1:p1", label: "s-a", terminal_id: "term_reused" },
            { pane_id: "w1:p2", label: "s-a", terminal_id: "term_original" }]
          : [{ pane_id: "w1:p1", label: "s-a", terminal_id: "term_original" }]));
      }
      if (args[1] === "send-keys" && args[2] === "w1:p1") {
        moved = true;
        return paneNotFound;
      }
      return herdrOk("screen");
    } });
    await manager.capturePane("s-a");
    await manager.sendKeys("s-a", ["Escape"]);
    expect(await manager.captureVisibleAnsi("s-a")).toBe("screen");
    expect(calls).toEqual([
      ["shared", "pane", "list"],
      ["shared", "pane", "read", "w1:p1", "--source", "visible"],
      ["shared", "pane", "list"],
      ["shared", "pane", "send-keys", "w1:p1", "Escape"],
      ["shared", "pane", "list"],
      ["shared", "pane", "send-keys", "w1:p2", "Escape"],
      ["shared", "pane", "read", "w1:p2", "--source", "visible", "--format", "ansi"],
    ]);
    expect(store.get("s-a")).toEqual(meta);
  });

  test("ペイン消失前に始まった一覧を待たずに引き直し、古い応答で上書きしない", async () => {
    const oldList = Promise.withResolvers<HerdrCommandResult>();
    const failedSend = Promise.withResolvers<HerdrCommandResult>();
    const oldListing = herdrOk(paneListJson([
      { pane_id: "w1:p1", label: "s-a", terminal_id: "term_original" },
    ]));
    const newListing = herdrOk(paneListJson([
      { pane_id: "w1:p2", label: "s-a", terminal_id: "term_original" },
    ]));
    const store = makeStore();
    store.put({
      name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr",
      herdrPaneId: "w1:p1", herdrTerminalId: "term_original",
    });
    let listCalls = 0;
    const calls: string[][] = [];
    const manager = new HerdrSessionManager({ store, runner: async (args) => {
      calls.push(args);
      if (args[1] === "list") {
        listCalls++;
        if (listCalls <= 2) return oldListing;
        if (listCalls === 3) return oldList.promise;
        return newListing;
      }
      if (args[1] === "send-keys" && args[2] === "w1:p1") return failedSend.promise;
      return herdrOk(args[2] ?? "");
    } });
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      expect(await manager.capturePane("s-a")).toBe("w1:p1");
      const send = Promise.allSettled([manager.sendKeys("s-a", ["Escape"])]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls.at(-1)).toEqual(["pane", "send-keys", "w1:p1", "Escape"]);
      const pending = manager.paneProcessId("s-a");
      expect(listCalls).toBe(3);

      failedSend.resolve(paneNotFound);
      // モックの応答を処理するマイクロタスクを先に進め、古い一覧を待っていないことを確かめる。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(listCalls).toBe(4);
      expect(await send).toEqual([{ status: "fulfilled", value: undefined }]);
      expect(calls.at(-1)).toEqual(["pane", "send-keys", "w1:p2", "Escape"]);

      oldList.resolve(oldListing);
      await pending;
      expect(await manager.capturePane("s-a")).toBe("w1:p2");
      expect(listCalls).toBe(4);
    } finally {
      failedSend.resolve(paneNotFound);
      oldList.resolve(oldListing);
      vi.useRealTimers();
    }
  });

  test("pane close が失敗しても次の読み取りでは一覧を引き直す", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const store = makeStore();
      store.put({
        name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr",
        herdrPaneId: "w1:p1", herdrTerminalId: "term_original",
      });
      let closeAttempted = false;
      const runner = new MockHerdrRunner((args) => {
        if (args[1] === "list") return herdrOk(paneListJson([
          { pane_id: closeAttempted ? "w1:p2" : "w1:p1", label: "s-a", terminal_id: "term_original" },
        ]));
        if (args[1] === "close") {
          closeAttempted = true;
          return paneNotFound;
        }
        return herdrOk(args[2] ?? "");
      });
      const manager = new HerdrSessionManager({ runner: runner.runner, store });

      await expect(manager.kill("s-a")).rejects.toBeInstanceOf(HerdrFailedError);
      expect(await manager.capturePane("s-a")).toBe("w1:p2");
      expect(runner.recorded).toEqual([
        ["pane", "list"],
        ["pane", "close", "w1:p1"],
        ["pane", "list"],
        ["pane", "read", "w1:p2", "--source", "visible"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("送信済みのキーを含む操作や応答不明の書き込みは再送しない", async () => {
    const store = makeStore();
    store.put({ name: "s-a", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    for (const failure of [paneNotFound, { exitCode: 124, stdout: "", stderr: "" }]) {
      const runner = new MockHerdrRunner((args) => {
        if (args[1] === "list") return herdrOk(paneListJson([{ pane_id: "w1:p1" }]));
        return args[3] === "Down" ? failure : herdrOk("");
      });
      const manager = new HerdrSessionManager({ runner: runner.runner, store });
      await expect(manager.sendKeys("s-a", failure === paneNotFound ? ["Up", "Down"] : ["Down"]))
        .rejects.toBeInstanceOf(HerdrFailedError);
      expect(runner.recorded.filter((args) => args[1] === "list")).toHaveLength(1);
      expect(runner.recorded.filter((args) => args[3] === "Down")).toHaveLength(1);
    }
  });
});

describe("herdr のエラー JSON（herdr 更新後の旧サーバー）", () => {
  const mismatch = JSON.stringify({
    id: "cli:pane:list",
    error: {
      code: "protocol_mismatch",
      message: "client protocol 22 is newer than server protocol 17; restart the Herdr server before using this command.",
    },
  });

  test("stderr のエラー JSON から code を読む。JSON でなければ null", () => {
    expect(herdrErrorCode(mismatch)).toBe("protocol_mismatch");
    expect(herdrErrorCode('{"error":{"code":"workspace_not_found"}}\n')).toBe("workspace_not_found");
    expect(herdrErrorCode("")).toBeNull();
    expect(herdrErrorCode("pane not found")).toBeNull();
    expect(herdrErrorCode('{"result":{}}')).toBeNull();
  });

  test("protocol_mismatch の失敗は再起動の手順を伝える（送信・読み取りの失敗表示に出る）", () => {
    const error = new HerdrFailedError(["pane", "read", "w1:p1"], 1, mismatch);
    expect(error.message).toContain("herdr session stop tailii && herdr session delete tailii");
    const other = new HerdrFailedError(["pane", "read", "w1:p1"], 1, "pane not found");
    expect(other.message).toBe("herdr pane read w1:p1 failed (exit 1): pane not found");
  });
});

describe("CompositeSessionBackend", () => {
  test("メタの backend 欄で tmux / herdr へルーティングし、list は和になる", async () => {
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1, tmuxPaneId: "%1" });
    store.put({ name: "s-h", cwd: "/h", createdAt: 2, backend: "herdr", herdrPaneId: "w4:p2" });
    const tmuxRunner: string[][] = [];
    const tmux = new TmuxSessionManager({
      runner: async (args) => {
        tmuxRunner.push(args);
        return args[0] === "ls" ? ok("s-t\n") : ok("");
      },
      store,
    });
    const herdrRunner = new MockHerdrRunner((args) =>
      args[1] === "list" ? herdrOk(paneListJson([{ pane_id: "w4:p2" }])) : herdrOk(""),
    );
    const herdr = new HerdrSessionManager({ runner: herdrRunner.runner, store });
    const composite = new CompositeSessionBackend({ tmux, herdr, store });

    const infos = await composite.list();
    expect(infos.map((info) => [info.name, info.alive])).toEqual([
      ["s-h", true],
      ["s-t", true],
    ]);

    // send は各 backend へルーティング（tmux 側は send-keys、herdr 側は pane send-text）。
    await composite.sendKeys("s-t", ["Enter"]);
    expect(tmuxRunner.some((args) => args[0] === "send-keys")).toBe(true);
    await composite.sendKeys("s-h", ["x"], true);
    expect(herdrRunner.recorded).toContainEqual(["pane", "send-text", "w4:p2", "x"]);
  });

  test("makeSessionBackend は常に Composite（設定に依らず per-session ルーティング）", () => {
    const store = makeStore();
    expect(makeSessionBackend({ store })).toBeInstanceOf(CompositeSessionBackend);
  });

  test("herdr list はメタ皆無なら CLI を呼ばず空を返す（純 tmux 環境の副作用ゼロ）", async () => {
    const store = makeStore();
    const calls: string[][] = [];
    const manager = new HerdrSessionManager({
      store,
      runner: (args) => {
        calls.push(args);
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });
    expect(await manager.list()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("makeBackendForSession はメタの backend 欄で実装を選ぶ", () => {
    const store = makeStore();
    store.put({ name: "s-h", cwd: "/h", createdAt: 1, backend: "herdr" });
    store.put({ name: "s-t", cwd: "/t", createdAt: 2 });
    expect(makeBackendForSession("s-h", store)).toBeInstanceOf(HerdrSessionManager);
    expect(makeBackendForSession("s-t", store)).toBeInstanceOf(TmuxSessionManager);
    expect(makeBackendForSession("s-none", store)).toBeInstanceOf(TmuxSessionManager);
  });
});

describe("TmuxSessionManager と herdr メタの分離", () => {
  test("tmux list は backend=herdr のメタを列挙しない", async () => {
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1 });
    store.put({ name: "s-h", cwd: "/h", createdAt: 2, backend: "herdr" });
    const manager = new TmuxSessionManager({
      runner: async (args) => (args[0] === "ls" ? ok("") : ok("")),
      store,
    });
    expect((await manager.list()).map((info) => info.name)).toEqual(["s-t"]);
  });

  /** tmux backend の sendTextSubmit 検証用ハーネス（capture-pane が現在の入力欄を返す）。 */
  function makeTmuxSubmitHarness(options: { shellMode?: boolean; input?: string } = {}) {
    const state = { shellMode: options.shellMode ?? false, input: options.input ?? "" };
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        const rule = "─".repeat(40);
        const sigil = state.shellMode ? "!" : "❯";
        const footer = state.shellMode ? "  ! for shell mode" : "  ⏸ manual mode on";
        return ok([rule, `${sigil} ${state.input}`, rule, footer].join("\n"));
      }
      if (args[0] === "send-keys" && args.includes("BSpace")) {
        if (state.input.length > 0) state.input = state.input.slice(0, -1);
        else state.shellMode = false;
        return ok("");
      }
      if (args[0] === "send-keys" && args.includes("Enter")) {
        state.input = "";
        state.shellMode = false;
        return ok("");
      }
      return ok("");
    });
    return { runner, state };
  }

  test("tmux sendTextSubmit: シェルモード残留は BSpace で通常入力へ戻してから注入する", async () => {
    // 戻さずに注入すると通常メッセージがそのままシェルコマンドとして実行される
    // （herdr 側 exitShellMode と同じ防御。tmux は既定 backend なので同様に必要）。
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1 });
    const { runner, state } = makeTmuxSubmitHarness({ shellMode: true });
    const manager = new TmuxSessionManager({ runner: runner.runner, store });

    await manager.sendTextSubmit("s-t", "こんにちは");

    expect(state.shellMode).toBe(false);
    expect(runner.recorded.filter((args) => args[0] === "send-keys")).toEqual([
      ["send-keys", "-t", "s-t", "BSpace"],
      ["send-keys", "-t", "s-t", "-l", "--", "こんにちは"],
      ["send-keys", "-t", "s-t", "Enter"],
    ]);
  });

  test("tmux sendTextSubmit: 通常モードでは余計な BSpace を送らない", async () => {
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1 });
    const { runner } = makeTmuxSubmitHarness();
    const manager = new TmuxSessionManager({ runner: runner.runner, store });

    await manager.sendTextSubmit("s-t", "こんにちは");

    expect(runner.recorded.filter((args) => args[0] === "send-keys")).toEqual([
      ["send-keys", "-t", "s-t", "-l", "--", "こんにちは"],
      ["send-keys", "-t", "s-t", "Enter"],
    ]);
  });

  test("tmux sendTextSubmit: BSpace 送出が失敗しても本文注入は続行する（fail-open）", () => {
    // 補助操作のエラーを表に出すと「送信できない」原因が BSpace 失敗に見えてしまう。
    // 実エラーは続く本文注入の send-keys 失敗として顕在化させる。
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1 });
    const rule = "─".repeat(40);
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        return ok([rule, "! ", rule, "  ! for shell mode"].join("\n"));
      }
      if (args.includes("BSpace")) return { exitCode: 1, stdout: "", stderr: "pane not found" };
      return ok("");
    });
    const manager = new TmuxSessionManager({ runner: runner.runner, store });

    return expect(manager.sendTextSubmit("s-t", "こんにちは")).resolves.toBeUndefined();
  });

  test("extractClaudeInputBox: 大きな端末の巨大な入力欄でも全行を読み取る", () => {
    // 実測 2.1.220: 入力欄の最大高さは端末サイズにほぼ比例する（63 行端末で 26 行 /
    // 120 行端末で 55 行）。固定行数の窓で切ると大きな端末で上罫線が窓外に出て入力欄を
    // 見失い、本文を重ね打ちして送信失敗する。判定は viewport 全体に対して行う。
    const rule = "─".repeat(40);
    const body = Array.from({ length: 55 }, (_, i) =>
      i === 0 ? "❯ line01" : `line${String(i + 1).padStart(2, "0")}`);
    const footer = ["  ⏵⏵ auto mode on", "  ⧉ artifact", "  ⏺ main", "  ◯ agent-a"];
    const screen = ["過去の応答本文", rule, ...body, rule, ...footer].join("\n");

    const box = extractClaudeInputBox(screen);
    expect(box).not.toBeNull();
    expect(box?.text.split("\n").length).toBe(55);
    // 窓で切ると上罫線も `❯` 行も外れて入力欄を特定できない（固定行数が誤りである根拠）。
    expect(extractClaudeInputBox(screen.split("\n").slice(-50).join("\n"))).toBeNull();
  });

  test("入力欄判定は viewport 全体を capture する（末尾 N 行で切らない）", async () => {
    // tmux は `-S` を付けない = viewport のみ。付けるとスクロールバックを引くうえ、
    // 固定行数の窓は大きな端末で入力欄を取りこぼす。
    const store = makeStore();
    store.put({ name: "s-t", cwd: "/t", createdAt: 1 });
    const { runner } = makeTmuxSubmitHarness();
    const manager = new TmuxSessionManager({ runner: runner.runner, store });

    await manager.sendTextSubmit("s-t", "こんにちは");

    const captures = runner.recorded.filter((args) => args[0] === "capture-pane");
    expect(captures.length).toBeGreaterThan(0);
    for (const args of captures) {
      // text 版（判定/ログ用）と ANSI 版（faint でプロンプト提案を見分ける -e 付き）の
      // どちらでも良いが、いずれも viewport のみ（`-S` スクロールバック無し）であること。
      const isPlain = JSON.stringify(args) === JSON.stringify(["capture-pane", "-p", "-t", "s-t"]);
      const isAnsi = JSON.stringify(args) === JSON.stringify(["capture-pane", "-p", "-e", "-t", "s-t"]);
      expect(isPlain || isAnsi).toBe(true);
      expect(args).not.toContain("-S");
    }
  });

  test("extractClaudeInputBox: 空入力時のプレースホルダは未送信テキストと数えない", () => {
    // 数えるとシェルモード離脱（空入力の Backspace）に入れず、次の通常メッセージが
    // シェルコマンドとして実行される（実機フレーム 2026-08-03 で確認）。
    const rule = "─".repeat(40);
    const queued = [rule, "! Press up to edit queued messages", rule, "  ! for shell mode"].join("\n");
    expect(extractClaudeInputBox(queued)).toEqual({ prompt: "!", text: "" });
    const fresh = [rule, '❯ Try "how does src/foo.ts work?"', rule, "  ⏸ manual"].join("\n");
    expect(extractClaudeInputBox(fresh)?.text).toBe("");
  });
});

describe("herdr セッションの振り分け（herdr-session-setting）", () => {
  /** herdr セッションごとに応答を変える runner。呼び出しは `[セッション, ...args]` で記録する。 */
  function sessionRunners(handler: (session: string, args: string[]) => HerdrCommandResult) {
    const recorded: string[][] = [];
    const runnerFor = (session: string): HerdrCommandRunner => async (args) => {
      recorded.push([session, ...args]);
      return handler(session, args);
    };
    return { runnerFor, recorded };
  }
  const notRunning: HerdrCommandResult = {
    exitCode: 1,
    stdout: "",
    stderr: '{"id":"cli:pane:list","error":{"code":"server_not_running","message":"no herdr server"}}',
  };

  test("会話ごとに記録した herdr セッションへ送る（同じ pane ID でも取り違えない）", async () => {
    const store = makeStore();
    store.put({ name: "s-new", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1", herdrSession: "default" });
    store.put({ name: "s-old", cwd: "/b", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const { runnerFor, recorded } = sessionRunners((session, args) =>
      args[0] === "pane" && args[1] === "list"
        ? herdrOk(paneListJson([{ pane_id: "w1:p1", label: session === "default" ? "s-new" : "s-old" }]))
        : herdrOk(""),
    );
    const manager = new HerdrSessionManager({ runnerFor, store });

    await manager.kill("s-new");
    await manager.kill("s-old");
    expect(recorded.filter((call) => call[1] === "pane" && call[2] === "close")).toEqual([
      ["default", "pane", "close", "w1:p1"],
      ["tailii", "pane", "close", "w1:p1"],
    ]);
  });

  test("一覧は使っている herdr セッションをまとめ、server の止まったセッションは 0 件とする", async () => {
    const store = makeStore();
    store.put({ name: "s-new", cwd: "/a", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1", herdrSession: "default" });
    store.put({ name: "s-old", cwd: "/b", createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1" });
    const { runnerFor } = sessionRunners((session, args) => {
      if (args[0] === "pane" && args[1] === "list") {
        return session === "default" ? herdrOk(paneListJson([{ pane_id: "w1:p1", label: "s-new" }])) : notRunning;
      }
      return herdrOk(tabListJson([]));
    });
    const manager = new HerdrSessionManager({ runnerFor, store });

    expect((await manager.listLive())?.map((info) => [info.name, info.alive])).toEqual([
      ["s-new", true],
      ["s-old", false],
    ]);
    expect((await manager.list()).map((info) => info.name)).toEqual(["s-new", "s-old"]);
  });

  test("どれかのセッションが答えられなければ listLive は取得不能（null）", async () => {
    const store = makeStore();
    store.put({ name: "s-new", cwd: "/a", createdAt: 1, backend: "herdr", herdrSession: "default" });
    store.put({ name: "s-old", cwd: "/b", createdAt: 1, backend: "herdr" });
    const { runnerFor } = sessionRunners((session) =>
      session === "tailii" ? { exitCode: 1, stdout: "", stderr: "timeout" } : herdrOk(paneListJson([])),
    );
    expect(await new HerdrSessionManager({ runnerFor, store }).listLive()).toBeNull();
  });

  test("空 server の停止は専用の tailii だけ（既定・名前付きのセッションは止めない）", async () => {
    const { runnerFor, recorded } = sessionRunners((_session, args) =>
      args[0] === "pane" && args[1] === "list" ? herdrOk(paneListJson([])) : herdrOk(""),
    );
    await new HerdrSessionManager({ runnerFor, store: makeStore() }).stopServerIfEmpty();
    expect(recorded).toEqual([["tailii", "pane", "list"], ["tailii", "server", "stop"]]);
  });

  test("設定ファイル: 不在・空・受け付けない名前は default、default の書き込みはファイルを消す", () => {
    const file = path.join(makeTempDir("herdr-session-setting"), "herdr-session");
    expect(resolveHerdrSessionName(file)).toBe("default");
    writeHerdrSessionName("tailii", file);
    expect(fs.readFileSync(file, "utf8")).toBe("tailii\n");
    expect(resolveHerdrSessionName(file)).toBe("tailii");
    fs.writeFileSync(file, "../x\n");
    expect(resolveHerdrSessionName(file)).toBe("default");
    expect(() => writeHerdrSessionName("my work", file)).toThrow();
    writeHerdrSessionName("default", file);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("セッション名の検査は herdr の規則に先頭と長さの制限を足す", () => {
    for (const ok of ["default", "tailii", "work_2", "a.b-c", "_x"]) expect(isValidHerdrSessionName(ok)).toBe(true);
    for (const bad of ["", "-x", ".x", "a b", "a/b", "日本語", "x".repeat(65)]) expect(isValidHerdrSessionName(bad)).toBe(false);
  });
});

describe("herdr のワークスペース名", () => {
  test("フォルダ名をラベルにし、ホームは ~ にする", () => {
    expect(herdrWorkspaceLabel("/Users/x/work/rizm", "/Users/x")).toBe("rizm");
    expect(herdrWorkspaceLabel("/Users/x", "/Users/x")).toBe("~");
    expect(herdrWorkspaceLabel("/Users/x/", "/Users/x")).toBe("~");
    expect(herdrWorkspaceLabel("/", "/Users/x")).toBe("/");
  });

  test("worktree は本体の repo ルートをキーにする", () => {
    expect(herdrWorkspaceKey("/r/app/.claude/worktrees/pr-12")).toBe("/r/app");
    expect(herdrWorkspaceKey("/r/app/sub/")).toBe("/r/app/sub");
  });
});

describe("launchCore herdr backend", () => {
  /**
   * herdr 呼び出しを記録するモック ProcessRunner。
   * 実装は全コマンドに `--session <名前>` を前置する。ここで前置を検証しつつ剥がし、
   * `recorded` にはコア引数（pane/agent/...）だけを積んで各テストの検証を単純に保つ。
   */
  function herdrProcessRunner(overrides?: {
    panes?: { pane_id: string; label?: string; workspace_id?: string; cwd?: string; terminal_id?: string }[];
    processName?: string;
    /** herdr セッションごとの pane 一覧（指定したセッションは panes より優先）。 */
    panesBySession?: Record<string, { pane_id: string; label?: string; workspace_id?: string; cwd?: string; terminal_id?: string }[]>;
  }): { runner: ProcessRunner; recorded: { exe: string; args: string[]; session: string }[] } {
    const recorded: { exe: string; args: string[]; session: string }[] = [];
    const runner: ProcessRunner = async (exe, rawArgs) => {
      if (rawArgs[0] !== "--session" || rawArgs[1] === undefined) {
        return { exitCode: 9, stdout: "" }; // --session 前置漏れを失敗として顕在化
      }
      const session = rawArgs[1];
      const args = rawArgs.slice(2);
      recorded.push({ exe, args, session });
      if (args[0] === "pane" && args[1] === "list" && overrides?.panesBySession?.[session] !== undefined) {
        return { exitCode: 0, stdout: paneListJson(overrides.panesBySession[session]) };
      }
      if (args[0] === "pane" && args[1] === "list") {
        return { exitCode: 0, stdout: paneListJson(overrides?.panes ?? []) };
      }
      if (args[0] === "pane" && args[1] === "process-info") {
        return { exitCode: 0, stdout: processInfoJson(overrides?.processName ?? "claude") };
      }
      if ((args[0] === "tab" || args[0] === "workspace") && args[1] === "create") {
        return { exitCode: 0, stdout: tabCreatedJson("w9:p7") };
      }
      return { exitCode: 0, stdout: "" };
    };
    return { runner, recorded };
  }

  /** herdr `tab create` の JSON stdout を組み立てる（0.7.5 実測形の要約）。 */
  function tabCreatedJson(paneId: string): string {
    return JSON.stringify({
      result: {
        type: "tab_created",
        root_pane: { pane_id: paneId, tab_id: "w9:t9", terminal_id: "term_abc123" },
        tab: { tab_id: "w9:t9", label: "8", pane_count: 1 },
      },
    });
  }

  function launchOptions(dir: string, store: SessionMetadataStore, runner: ProcessRunner) {
    return {
      dir,
      session: "s-h",
      baseDir: null,
      binaryPath: "/usr/local/bin/tailii",
      tmuxPath: "/opt/homebrew/bin/tmux",
      herdrPath: "/Users/x/.local/bin/herdr",
      backend: "herdr" as const,
      innerCommand: "sleep 300",
      path: "/usr/bin:/bin",
      store,
      now: () => 42,
      errorSink: () => {},
      runner,
      ensurePollMs: 0,
      claudeJsonPath: path.join(makeTempDir("herdr-launch-claudejson"), ".claude.json"),
      hookGlobalMarkerPath: path.join(dir, "no-such-marker"),
      launchShell: { file: "/bin/zsh", login: true },
    };
  }

  test("tab create → rename → pane run で起動し backend/herdrPaneId をメタへ権威記録する", async () => {
    const dir = makeTempDir("herdr-launch");
    const scriptDir = makeTempDir("herdr-launch-script0");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();

    const binaryPath = "/Users/alice/Documents/projects/tailii-host/dist/cli.js";
    expect(await launchCore({ ...launchOptions(dir, store, runner), binaryPath, herdrLaunchScriptDir: scriptDir })).toBe(0);

    // tmux は一切呼ばない（すべて herdrPath 宛て）。
    expect(recorded.every((call) => call.exe === "/Users/x/.local/bin/herdr")).toBe(true);
    // 既定は herdr の既定セッション（herdr-session-setting）。
    expect(recorded.every((call) => call.session === "default")).toBe(true);
    // 同じフォルダの会話が無いので、フォルダ名のワークスペースを作る。cwd/PATH を運ぶ
    // （0.7.5: agent start の pane 生成/cwd/env 指定は廃止）。
    const create = recorded.find((call) => call.args[1] === "create");
    expect(create?.args).toEqual([
      "workspace", "create", "--cwd", dir, "--env", "PATH=/usr/bin:/bin", "--no-focus", "--label", path.basename(dir),
    ]);
    // pane label = session 名（セッション解決の権威）。
    expect(recorded).toContainEqual(expect.objectContaining({
      args: ["pane", "rename", "w9:p7", "s-h"],
    }));
    // フックの付いた起動は打ち込める長さを超えるので、一時スクリプトを動かす短いコマンドを打つ。
    const run = recorded.find((call) => call.args[0] === "pane" && call.args[1] === "run");
    const script = path.join(scriptDir, "herdr-launch-s-h.zsh");
    expect(run?.args.slice(2)).toEqual(["w9:p7", `exec env -u HERDR_ENV /bin/zsh -l '${script}'`]);
    const inner = fs.readFileSync(script, "utf8");
    expect(inner).toContain("\nTAILII_CONVERSATION='s-h' sleep 300 --settings ");
    expect(inner).toContain('"remoteControlAtStartup":false');

    expect(store.get("s-h")).toEqual({
      name: "s-h",
      cwd: dir,
      createdAt: 42,
      // フック付きで起動した記録（確認カードを自動で出すスイッチ, review-cards 15.2）。
      claudeHooks: true,
      claudeLaunchId: expect.any(String),
      backend: "herdr",
      herdrPaneId: "w9:p7",
      herdrTerminalId: "term_abc123",
      herdrSession: "default",
    });
  });

  test("displayTitle 指定でもタブへラベルは付けない（タブ名同期撤去）", async () => {
    const dir = makeTempDir("herdr-launch-title");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();

    expect(
      await launchCore({ ...launchOptions(dir, store, runner), displayTitle: "認証バグの調査" }),
    ).toBe(0);
    // タブにはラベルを付けない（ワークスペースのラベルはフォルダ名）。
    const create = recorded.find((call) => call.args[1] === "create");
    expect(create?.args.at(-1)).toBe(path.basename(dir));
    expect(recorded.some((call) => call.args[0] === "tab" && call.args.includes("--label"))).toBe(false);
    // pane label（=セッション解決の権威）は session 名のまま。
    expect(recorded).toContainEqual(expect.objectContaining({
      args: ["pane", "rename", "w9:p7", "s-h"],
    }));
  });

  test("生存 pane があれば再起動せずメタだけ更新する", async () => {
    const dir = makeTempDir("herdr-launch-live");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w9:p7", label: "s-h" }],
      processName: "claude",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.some((call) => call.args[1] === "create")).toBe(false);
    expect(store.get("s-h")?.herdrPaneId).toBe("w9:p7");
  });

  test.each([
    { label: "Codexの同じ会話・paneでは保持", agent: "codex" as const, reuse: true, sameThread: true, preserve: true },
    { label: "Claudeの同じ会話・paneでは保持", agent: "claude" as const, reuse: true, sameThread: true, preserve: true },
    { label: "paneを作り直したら解除", agent: "codex" as const, reuse: false, sameThread: true, preserve: false },
    { label: "別会話に変わったら解除", agent: "codex" as const, reuse: true, sameThread: false, preserve: false },
  ])("タブ自動命名の記録: $label", async ({ agent, reuse, sameThread, preserve }) => {
    const dir = makeTempDir("herdr-launch-auto-title");
    const store = makeStore();
    store.put({
      name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7",
      agent, providerSessionId: "thread-1", autoTabTitle: "自動タイトル",
    });
    const { runner } = herdrProcessRunner({ panes: reuse ? [{ pane_id: "w9:p7", label: "s-h" }] : [] });

    expect(await launchCore({
      ...launchOptions(dir, store, runner), agent,
      providerSessionId: sameThread ? "thread-1" : "thread-2",
    })).toBe(0);
    expect(store.get("s-h")?.autoTabTitle).toBe(preserve ? "自動タイトル" : undefined);
  });

  test("利用者が pane 名を変えた生存 pane は作り直さない（同じ会話の二重起動を防ぐ）", async () => {
    const dir = makeTempDir("herdr-launch-renamed");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w9:p7", label: "my work" }],
      processName: "claude",
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.some((call) => call.args[1] === "create")).toBe(false);
    expect(store.get("s-h")?.herdrPaneId).toBe("w9:p7");
  });

  test("claude が終了しシェル化した pane は閉じて作り直す", async () => {
    const dir = makeTempDir("herdr-launch-stale");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p1" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w9:p1", label: "s-h" }],
      processName: "zsh",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded).toContainEqual(
      expect.objectContaining({ args: ["pane", "close", "w9:p1"] }),
    );
    expect(recorded.some((call) => call.args[1] === "create")).toBe(true);
    expect(store.get("s-h")?.herdrPaneId).toBe("w9:p7");
    // 作り直しでは createdAt（猶予の起点）を起動時刻へ更新する（自己修復の要）。
    expect(store.get("s-h")?.createdAt).toBe(42);
  });

  test("createdAt が未来（時計巻き戻り）の pane は猶予窓外として掃除する", async () => {
    const dir = makeTempDir("herdr-launch-clock");
    const store = makeStore();
    // launchOptions の now は 42。createdAt=50 は負の経過 = 窓外。
    store.put({ name: "s-h", cwd: dir, createdAt: 50, backend: "herdr", herdrPaneId: "w9:p1" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w9:p1", label: "s-h" }],
      processName: "zsh",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded).toContainEqual(expect.objectContaining({ args: ["pane", "close", "w9:p1"] }));
    expect(store.get("s-h")?.herdrPaneId).toBe("w9:p7");
    expect(store.get("s-h")?.createdAt).toBe(42);
  });

  test("launch 直後の猶予窓ではシェル前面の pane も起動中として再利用する", async () => {
    // 連打・再接続直後の二重 prepare（同名 session_start）。起動中の pane を「シェル化」と
    // 誤判定して閉じると、起動しかけた claude を殺して作り直す（二重起動の温床）。
    const dir = makeTempDir("herdr-launch-grace");
    const store = makeStore();
    // launchOptions の now は 42。createdAt=30 は猶予窓（20s）内。
    store.put({ name: "s-h", cwd: dir, createdAt: 30, backend: "herdr", herdrPaneId: "w9:p1" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w9:p1", label: "s-h" }],
      processName: "zsh",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.some((call) => call.args[0] === "pane" && call.args[1] === "close")).toBe(false);
    expect(recorded.some((call) => call.args[1] === "create")).toBe(false);
    expect(store.get("s-h")?.herdrPaneId).toBe("w9:p1");
    // 再利用では createdAt（猶予の起点）を更新しない: 更新すると開き直すたびに窓が延び、
    // 本当にシェル化した pane の自己修復（窓外での掃除→再起動）が永遠に走らない。
    expect(store.get("s-h")?.createdAt).toBe(30);
  });

  test("専用の tailii のサーバーが不在なら detached 起動して待つ", async () => {
    const dir = makeTempDir("herdr-launch-ensure");
    const store = makeStore();
    const spawned: { exe: string; args: string[] }[] = [];
    let serverUp = false;
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs[0] === "--session" ? rawArgs.slice(2) : rawArgs;
      if (args[0] === "pane" && args[1] === "list") {
        return serverUp
          ? { exitCode: 0, stdout: paneListJson([]) }
          // 0.9.5 実測: 未作成・停止中・異常終了のどれでも stderr にこのコード。
          : { exitCode: 1, stdout: "", stderr: '{"id":"cli:pane:list","error":{"code":"server_not_running","message":"no herdr server"}}' };
      }
      if ((args[0] === "tab" || args[0] === "workspace") && args[1] === "create") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p1" } } }),
        };
      }
      return { exitCode: 0, stdout: "" };
    };

    const options = {
      ...launchOptions(dir, store, runner),
      herdrSession: "tailii",
      spawnDetached: (exe: string, args: string[]) => {
        spawned.push({ exe, args });
        serverUp = true;
      },
    };
    expect(await launchCore(options)).toBe(0);
    expect(spawned).toEqual([
      { exe: options.herdrPath, args: ["--session", "tailii", "server"] },
    ]);
    expect(store.get("s-h")?.herdrPaneId).toBe("w1:p1");
  });

  test("設定した herdr セッションで起動し、メタに記録する", async () => {
    const dir = makeTempDir("herdr-launch-configured");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();

    expect(await launchCore({ ...launchOptions(dir, store, runner), herdrSession: "tailii" })).toBe(0);
    expect(recorded.every((call) => call.session === "tailii")).toBe(true);
    expect(store.get("s-h")?.herdrSession).toBe("tailii");
  });

  test("前の pane が別の herdr セッション（未記録は tailii）で生きていれば、そのセッションで続ける", async () => {
    const dir = makeTempDir("herdr-launch-old-session");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7" });
    const { runner, recorded } = herdrProcessRunner({
      panesBySession: { tailii: [{ pane_id: "w9:p7", label: "s-h" }], default: [] },
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.some((call) => call.args[1] === "create")).toBe(false);
    expect(recorded.some((call) => call.session === "default")).toBe(false);
    expect(store.get("s-h")).toMatchObject({ herdrPaneId: "w9:p7", herdrSession: "tailii" });
  });

  test("前の pane が無ければ、設定の herdr セッションで作り直す", async () => {
    const dir = makeTempDir("herdr-launch-old-gone");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p1" });
    const { runner, recorded } = herdrProcessRunner({ panesBySession: { tailii: [], default: [] } });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.session).toBe("default");
    expect(store.get("s-h")).toMatchObject({ herdrPaneId: "w9:p7", herdrSession: "default" });
  });

  test("別の herdr セッションの同じ pane ID を自分の pane と取り違えない", async () => {
    // pane ID はセッションごとに w1:p1 から振られる。tailii で記録した ID が default にもある。
    const dir = makeTempDir("herdr-launch-same-id");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p1", herdrSession: "tailii" });
    store.put({ name: "s-other", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p1", herdrSession: "default" });
    const { runner, recorded } = herdrProcessRunner({
      panesBySession: { tailii: [], default: [{ pane_id: "w9:p1", label: "s-other", workspace_id: "w9" }] },
      processName: "zsh",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.some((call) => call.args[0] === "pane" && call.args[1] === "close")).toBe(false);
    expect(recorded.some((call) => call.args[1] === "create")).toBe(true);
    expect(store.get("s-h")).toMatchObject({ herdrPaneId: "w9:p7", herdrSession: "default" });
  });

  test("サーバーが動いていると確定できない失敗では、サーバーを起動し直さない（同名セッションを二重に起こさない）", async () => {
    const dir = makeTempDir("herdr-launch-busy");
    const store = makeStore();
    const spawned: string[][] = [];
    const errors: string[] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs.slice(2);
      if (args[0] === "pane" && args[1] === "list") return { exitCode: 1, stdout: "", stderr: "timed out" };
      return { exitCode: 0, stdout: "{}" };
    };
    expect(await launchCore({
      ...launchOptions(dir, store, runner),
      errorSink: (message: string) => errors.push(message),
      spawnDetached: (_exe: string, args: string[]) => spawned.push(args),
      herdrSocketExists: () => true,
    })).toBe(1);
    expect(spawned).toEqual([]);
    expect(errors.join("")).toContain("timed out");
    expect(store.get("s-h")).toBeNull();
  });

  test("時間切れ（runner の 124・stderr は空）はソケットのファイルが無くても止まっているとみなさない（3 周目レビュー 4）", async () => {
    const dir = makeTempDir("herdr-launch-timeout-nosocket");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7", herdrSession: "tailii" });
    const recorded: string[] = [];
    const spawned: string[][] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      recorded.push(`${rawArgs[1]} ${rawArgs.slice(2).join(" ")}`);
      if (rawArgs[1] === "tailii") return { exitCode: 124, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: paneListJson([]) };
    };
    expect(await launchCore({
      ...launchOptions(dir, store, runner), errorSink: () => {}, herdrSocketExists: () => false,
      spawnDetached: (_exe: string, args: string[]) => spawned.push(args),
    })).toBe(1);
    expect(recorded.some((call) => call.includes("create"))).toBe(false);
    expect(spawned).toEqual([]);
  });

  test("エラーコードが読めた失敗（protocol_mismatch）はソケットのファイルが無くても止まっているとみなさない（4 周目 低1）", async () => {
    const dir = makeTempDir("herdr-launch-mismatch-nosocket");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7", herdrSession: "tailii" });
    const recorded: string[] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      recorded.push(`${rawArgs[1]} ${rawArgs.slice(2).join(" ")}`);
      if (rawArgs[1] === "tailii") {
        return { exitCode: 1, stdout: "", stderr: JSON.stringify({ error: { code: "protocol_mismatch", message: "old" } }) };
      }
      return { exitCode: 0, stdout: paneListJson([]) };
    };
    expect(await launchCore({
      ...launchOptions(dir, store, runner), errorSink: () => {}, herdrSocketExists: () => false,
    })).toBe(1);
    expect(recorded.some((call) => call.includes("create"))).toBe(false);
  });

  test("execFile の打ち切り（killed / シグナル）は終了コード 124 にする（3 周目レビュー 4）", () => {
    expect(herdrExitCode(null)).toBe(0);
    expect(herdrExitCode(Object.assign(new Error("x"), { code: 2 }))).toBe(2);
    expect(herdrExitCode(Object.assign(new Error("x"), { code: null, killed: true, signal: "SIGTERM" }))).toBe(124);
    expect(herdrExitCode(Object.assign(new Error("x"), { code: null, killed: false, signal: null }))).toBe(1);
  });

  test.each([
    { label: "設定の既定", requested: undefined, previous: undefined, target: "default" },
    { label: "明示指定", requested: "work", previous: undefined, target: "work" },
    { label: "前の起動先が停止中", requested: undefined, previous: "previous", target: "default" },
  ])("$label で収容先が停止中なら $target を起動して記録する", async ({ requested, previous, target }) => {
    const dir = makeTempDir("herdr-launch-stopped");
    const store = makeStore();
    if (previous !== undefined) {
      store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w1:p1", herdrSession: previous });
    }
    const { runner, recorded } = herdrProcessRunner();
    const spawned: string[][] = [];
    const sessions = new Set<string>();
    let running: string | undefined;
    const notRunning = '{"id":"cli:pane:list","error":{"code":"server_not_running","message":"x"}}';
    const tracking: ProcessRunner = async (exe, rawArgs, options) => {
      const session = rawArgs[1]!;
      sessions.add(session);
      if (rawArgs[2] === "pane" && rawArgs[3] === "list" && session !== running) {
        return { exitCode: 1, stdout: "", stderr: notRunning };
      }
      return runner(exe, rawArgs, options);
    };
    expect(await launchCore({
      ...launchOptions(dir, store, tracking), herdrSession: requested,
      spawnDetached: (_exe: string, args: string[]) => {
        spawned.push(args);
        running = args[1];
      },
    })).toBe(0);
    expect(spawned).toEqual([["--session", target, "server"]]);
    expect([...sessions]).toEqual(previous === undefined ? [target] : [previous, target]);
    expect(recorded.find((call) => call.args[1] === "create")?.session).toBe(target);
    expect(store.get("s-h")?.herdrSession).toBe(target);
  });

  test("同じフォルダで利用者が開いているワークスペースに合流する（Tailii の pane が無くても）", async () => {
    const dir = makeTempDir("herdr-launch-user-ws");
    const real = fs.realpathSync(dir);
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        { pane_id: "w5:p1", workspace_id: "w5", cwd: real },
        { pane_id: "w6:p1", workspace_id: "w6", cwd: "/elsewhere" },
      ],
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w5"]);
  });

  test("利用者のワークスペースでも、別のフォルダの Tailii の会話が居れば合流しない", async () => {
    const dir = makeTempDir("herdr-launch-user-ws-mixed");
    const store = makeStore();
    store.put({
      name: "s-other", cwd: makeTempDir("herdr-launch-other-folder"), createdAt: 1, backend: "herdr",
      herdrPaneId: "w5:p2", herdrSession: "default",
    });
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        { pane_id: "w5:p1", workspace_id: "w5", cwd: fs.realpathSync(dir) },
        { pane_id: "w5:p2", label: "s-other", workspace_id: "w5" },
      ],
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.filter((call) => call.args[1] === "create").map((call) => call.args[0])).toEqual(["workspace"]);
  });

  test("開き直し: pane を作って名前を付けた後、pane run の前に相手を終了させる", async () => {
    const dir = makeTempDir("herdr-launch-takeover");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();
    const order: string[] = [];
    const tracking: ProcessRunner = async (exe, args, opts) => {
      const core = args.slice(2);
      if (core[1] === "create" || core[1] === "rename" || core[1] === "run") order.push(`${core[0]} ${core[1]}`);
      return runner(exe, args, opts);
    };
    expect(await launchCore({
      ...launchOptions(dir, store, tracking),
      beforeRun: async () => { order.push("terminate"); return true; },
    })).toBe(0);
    expect(order).toEqual(["workspace create", "pane rename", "terminate", "pane run"]);
    expect(recorded.some((call) => call.args[1] === "close")).toBe(false);
  });

  test("開き直し: 相手を終了できなければ作った pane を閉じて起動しない", async () => {
    const dir = makeTempDir("herdr-launch-takeover-fail");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();
    const scriptDir = makeTempDir("herdr-launch-script4");
    const innerCommand = `sleep 300 # ${"x".repeat(1200)}`;
    const beforeRun = async () => { expect(fs.readdirSync(scriptDir)).toEqual(["herdr-launch-s-h.zsh"]); return false; };
    expect(await launchCore({ ...launchOptions(dir, store, runner), innerCommand, herdrLaunchScriptDir: scriptDir, beforeRun })).toBe(1);
    // 実行されない起動スクリプト（設定と Bot のトークン入り）を残さない。
    expect(fs.readdirSync(scriptDir)).toEqual([]);
    expect(recorded).toContainEqual(expect.objectContaining({ args: ["pane", "close", "w9:p7"] }));
    expect(recorded.some((call) => call.args[0] === "pane" && call.args[1] === "run")).toBe(false);
    expect(store.get("s-h")).toBeNull();
  });

  test("開き直し: 相手のタブと同じワークスペースに新しいタブを作る", async () => {
    const dir = makeTempDir("herdr-launch-takeover-ws");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w7:p2", workspace_id: "w7" }, sameFolderPane(store, dir)],
    });
    expect(await launchCore({
      ...launchOptions(dir, store, runner),
      herdrPlacementPaneId: "w7:p2",
      beforeRun: async () => true,
    })).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w7"]);
  });

  test("前の起動先の herdr セッションが答えられない（時間切れ）なら、設定のセッションへ切り替えず起動しない（レビュー指摘 2）", async () => {
    const dir = makeTempDir("herdr-launch-old-unreachable");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7", herdrSession: "tailii" });
    const recorded: string[] = [];
    const errors: string[] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      recorded.push(`${rawArgs[1]} ${rawArgs.slice(2).join(" ")}`);
      if (rawArgs[1] === "tailii") return { exitCode: 1, stdout: "", stderr: "timed out" };
      return { exitCode: 0, stdout: paneListJson([]) };
    };
    expect(await launchCore({
      ...launchOptions(dir, store, runner), errorSink: (m: string) => errors.push(m), herdrSocketExists: () => true,
    })).toBe(1);
    expect(recorded.some((call) => call.includes("create"))).toBe(false);
    expect(errors.join("")).toContain("二重");
  });

  test("開き直しで同じ名前のタブが残っていたら、相手を終了させず起動もしない（レビュー指摘 5）", async () => {
    const dir = makeTempDir("herdr-launch-takeover-existing");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w9:p7", herdrSession: "default" });
    const { runner, recorded } = herdrProcessRunner({ panes: [{ pane_id: "w9:p7", label: "s-h" }] });
    let terminated = false;
    expect(await launchCore({
      ...launchOptions(dir, store, runner), beforeRun: async () => { terminated = true; return true; },
    })).toBe(1);
    expect(terminated).toBe(false);
    expect(recorded.some((call) => call.args[1] === "run")).toBe(false);
  });

  test("再開時に別のエージェントが同じ名前を使っていれば、そのタブを閉じずに拒否する", async () => {
    const dir = makeTempDir("herdr-launch-resume-conflict");
    const store = makeStore();
    const meta = { name: "s-h", cwd: dir, createdAt: 1, agent: "codex" as const, providerSessionId: "same-id",
      backend: "herdr" as const, herdrPaneId: "w9:p7", herdrSession: "default" };
    store.put(meta);
    const { runner, recorded } = herdrProcessRunner({ panes: [{ pane_id: "w9:p7", label: meta.name }] });
    expect(await launchCore({
      ...launchOptions(dir, store, runner), resumeSessionId: "same-id", providerSessionId: "same-id",
    })).toBe(1);
    expect(store.get(meta.name)).toEqual(meta);
    expect(recorded.map(({ args }) => args[1])).toEqual(["list"]);
  });

  /** 同じフォルダの会話 `s-same` が workspace w3 で生きている状態（メタと pane 一覧）を作る。 */
  function sameFolderPane(store: SessionMetadataStore, cwd: string) {
    store.put({ name: "s-same", cwd, createdAt: 1, backend: "herdr", herdrPaneId: "w3:p1", herdrSession: "default" });
    return { pane_id: "w3:p1", label: "s-same", workspace_id: "w3" };
  }

  /** 失敗を返す herdr を組み立てる。`fail` に当たった呼び出しだけ stderr 付きで非 0 にする。 */
  function failingRunner(options: {
    panes: { pane_id: string; label?: string; workspace_id?: string }[];
    fail: (args: string[]) => string | null;
  }): { runner: ProcessRunner; recorded: string[][] } {
    const recorded: string[][] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs[0] === "--session" ? rawArgs.slice(2) : rawArgs;
      recorded.push(args);
      if (args[0] === "pane" && args[1] === "list") return { exitCode: 0, stdout: paneListJson(options.panes) };
      const code = options.fail(args);
      // 0.7.5 / 0.9.3 実測: エラー JSON は stderr、stdout は空。
      if (code !== null) {
        return { exitCode: 1, stdout: "", stderr: `{"error":{"code":"${code}","message":"x"},"id":"cli:${args[0]}:create"}\n` };
      }
      if (args[1] === "create") {
        return { exitCode: 0, stdout: JSON.stringify({ result: { root_pane: { pane_id: "w1:p1", tab_id: "w1:t1" } } }) };
      }
      return { exitCode: 0, stdout: "{}" };
    };
    return { runner, recorded };
  }

  test("同じフォルダの会話が生きているワークスペースにタブを足す", async () => {
    const dir = makeTempDir("herdr-launch-same");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({ panes: [sameFolderPane(store, dir)] });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    const creates = recorded.filter((call) => call.args[1] === "create");
    expect(creates.map((call) => call.args)).toEqual([
      ["tab", "create", "--workspace", "w3", "--cwd", dir, "--env", "PATH=/usr/bin:/bin", "--no-focus"],
    ]);
  });

  test.each([
    { terminalId: "term_original", create: "tab" },
    { terminalId: "term_restored", create: "workspace" },
  ])("同じ名前の pane の帰属は端末 ID も照合する（$terminalId）", async ({ terminalId, create }) => {
    const dir = makeTempDir("herdr-launch-workspace-identity");
    const store = makeStore();
    store.put({
      name: "s-existing", cwd: dir, createdAt: 1, backend: "herdr", herdrSession: "default",
      herdrPaneId: "w3:p1", herdrTerminalId: "term_original",
    });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{
        pane_id: "w3:p1", label: "s-existing", workspace_id: "w3", terminal_id: terminalId,
        // 同じ端末ならメタの cwd が権威。復元された別端末なら利用者のフォルダで判断する。
        cwd: "/r/company",
      }],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    const created = recorded.find((call) => call.args[1] === "create")?.args;
    expect(created?.[0]).toBe(create);
    if (create === "tab") expect(created?.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);
  });

  test.each([false, true])("未作成の worktree も実パスの本体ワークスペースへ合流する（Tailii pane: %s）", async (hasTailiiPane) => {
    const repo = fs.realpathSync(makeTempDir("herdr-launch-pending-worktree"));
    const alias = path.join(makeTempDir("herdr-launch-repo-alias"), "repo");
    fs.symlinkSync(repo, alias, "dir");
    const worktree = path.join(alias, ".claude", "worktrees", "pr-123");
    expect(fs.existsSync(worktree)).toBe(false);
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        ...(hasTailiiPane ? [sameFolderPane(store, alias)] : []),
        { pane_id: "w3:p8", workspace_id: "w3", cwd: repo },
      ],
    });

    expect(await launchCore({ ...launchOptions(alias, store, runner), recordCwd: worktree })).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);
    expect(store.get("s-h")?.cwd).toBe(worktree);
  });

  test("別のフォルダの会話しかないワークスペースには入れず、フォルダ名で新しく作る", async () => {
    const dir = makeTempDir("herdr-launch-other");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({ panes: [sameFolderPane(store, makeTempDir("herdr-launch-elsewhere"))] });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    const creates = recorded.filter((call) => call.args[1] === "create");
    expect(creates.map((call) => call.args.slice(0, 2))).toEqual([["workspace", "create"]]);
    expect(creates[0]?.args.slice(-2)).toEqual(["--label", path.basename(dir)]);
  });

  test("全会話を 1 つに入れていた頃のワークスペース（フォルダが混ざっている）には足さない", async () => {
    const dir = makeTempDir("herdr-launch-legacy");
    const store = makeStore();
    const same = sameFolderPane(store, dir);
    store.put({
      name: "s-mixed", cwd: makeTempDir("herdr-launch-mixed"), createdAt: 1, backend: "herdr", herdrPaneId: "w3:p2",
      herdrSession: "default",
    });
    const { runner, recorded } = herdrProcessRunner({
      panes: [same, { pane_id: "w3:p2", label: "s-mixed", workspace_id: "w3" }],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.filter((call) => call.args[1] === "create").map((call) => call.args[0])).toEqual(["workspace"]);
  });

  test.each([false, true])("別フォルダの利用者 pane が混在するワークスペースには合流しない（Tailii pane: %s）", async (hasTailiiPane) => {
    const dir = makeTempDir("herdr-launch-mixed-user");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        ...(hasTailiiPane ? [sameFolderPane(store, dir)] : []),
        { pane_id: "w3:p8", workspace_id: "w3", cwd: fs.realpathSync(dir) },
        { pane_id: "w3:p9", label: "company shell", workspace_id: "w3", cwd: "/r/company" },
      ],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    const creates = recorded.filter((call) => call.args[1] === "create");
    expect(creates.map((call) => call.args[0])).toEqual(["workspace"]);
    expect(creates[0]?.args.slice(-2)).toEqual(["--label", path.basename(dir)]);
  });

  test("ターミナルで足したシェルは、中で別フォルダへ移っていても混在に数えない", async () => {
    const dir = makeTempDir("herdr-launch-terminal-shell");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        sameFolderPane(store, dir),
        { pane_id: "w3:p9", label: newTerminalShellName(dir), workspace_id: "w3", cwd: "/r/company" },
      ],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);
  });

  test("足したシェルだけが残っているワークスペースにも、同じフォルダなら合流する", async () => {
    const dir = makeTempDir("herdr-launch-terminal-shell-only");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w3:p9", label: newTerminalShellName(dir), workspace_id: "w3", cwd: fs.realpathSync(dir) }],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);
  });

  test("混在するワークスペースに一致 pane が多くても、同じフォルダだけのワークスペースを選ぶ", async () => {
    const dir = makeTempDir("herdr-launch-pure-user");
    const store = makeStore();
    const cwd = fs.realpathSync(dir);
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        sameFolderPane(store, dir),
        { pane_id: "w3:p8", workspace_id: "w3", cwd },
        { pane_id: "w3:p9", workspace_id: "w3", cwd: "/r/company" },
        { pane_id: "w5:p1", workspace_id: "w5", cwd },
      ],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w5"]);
  });

  test("利用者 pane の cwd が不明なら、同じフォルダの Tailii pane による判定を妨げない", async () => {
    const dir = makeTempDir("herdr-launch-manual");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner({
      panes: [
        sameFolderPane(store, dir),
        { pane_id: "w3:p9", workspace_id: "w3" },
        { pane_id: "w3:p8", label: "my shell", workspace_id: "w3" },
      ],
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);
  });

  test("別の herdr セッションで起動した会話の pane は数えない", async () => {
    const dir = makeTempDir("herdr-launch-other-session");
    const store = makeStore();
    store.put({ name: "s-same", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w3:p1", herdrSession: "tailii" });
    const { runner, recorded } = herdrProcessRunner({ panes: [{ pane_id: "w3:p1", label: "s-same", workspace_id: "w3" }] });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded.filter((call) => call.args[1] === "create").map((call) => call.args[0])).toEqual(["workspace"]);
  });

  test("worktree の会話は本体のフォルダのワークスペースへまとめる", async () => {
    const repo = makeTempDir("herdr-launch-repo");
    const worktree = path.join(repo, ".claude", "worktrees", "fix-bug");
    fs.mkdirSync(worktree, { recursive: true });
    const store = makeStore();
    // 本体で開いた会話が w3 にある → worktree の会話も w3 へ。
    const { runner, recorded } = herdrProcessRunner({ panes: [sameFolderPane(store, repo)] });
    expect(await launchCore(launchOptions(worktree, store, runner))).toBe(0);
    expect(recorded.find((call) => call.args[1] === "create")?.args.slice(0, 4)).toEqual(["tab", "create", "--workspace", "w3"]);

    // 本体の会話が無ければ、本体のフォルダ名でワークスペースを作る（pane の cwd は worktree のまま）。
    const fresh = herdrProcessRunner();
    expect(await launchCore({ ...launchOptions(worktree, makeStore(), fresh.runner), session: "s-wt" })).toBe(0);
    expect(fresh.recorded.find((call) => call.args[1] === "create")?.args).toEqual([
      "workspace", "create", "--cwd", worktree, "--env", "PATH=/usr/bin:/bin", "--no-focus", "--label", path.basename(repo),
    ]);
  });

  test("閉じた stale pane だけが居たワークスペースは使わない", async () => {
    const dir = makeTempDir("herdr-launch-stale-ws");
    const store = makeStore();
    store.put({ name: "s-h", cwd: dir, createdAt: 1, backend: "herdr", herdrPaneId: "w3:p1", herdrSession: "default" });
    const { runner, recorded } = herdrProcessRunner({
      panes: [{ pane_id: "w3:p1", label: "s-h", workspace_id: "w3" }],
      processName: "zsh",
    });

    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded).toContainEqual(expect.objectContaining({ args: ["pane", "close", "w3:p1"] }));
    expect(recorded.filter((call) => call.args[1] === "create").map((call) => call.args[0])).toEqual(["workspace"]);
  });

  test("タブの作成に失敗したら非0で返しメタを書かない", async () => {
    const dir = makeTempDir("herdr-launch-fail");
    const store = makeStore();
    const { runner, recorded } = failingRunner({
      panes: [sameFolderPane(store, dir)],
      fail: (args) => (args[0] === "tab" && args[1] === "create" ? "invalid_cwd" : null),
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(1);
    // workspace_not_found 以外の失敗では workspace を作らない。
    expect(recorded.some((args) => args[0] === "workspace")).toBe(false);
    expect(store.get("s-h")).toBeNull();
  });

  test("ワークスペースの作成に失敗したら非0で返しメタを書かない", async () => {
    const dir = makeTempDir("herdr-launch-ws-fail");
    const store = makeStore();
    const { runner } = failingRunner({
      panes: [],
      fail: (args) => (args[0] === "workspace" && args[1] === "create" ? "invalid_cwd" : null),
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(1);
    expect(store.get("s-h")).toBeNull();
  });

  test("一覧の後にワークスペースが消えていたら（workspace_not_found）フォルダ名で作り直す", async () => {
    const dir = makeTempDir("herdr-launch-vanished");
    const store = makeStore();
    const { runner, recorded } = failingRunner({
      panes: [sameFolderPane(store, dir)],
      fail: (args) => (args[0] === "tab" && args[1] === "create" ? "workspace_not_found" : null),
    });
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(0);
    expect(recorded).toContainEqual([
      "workspace", "create", "--cwd", dir, "--env", "PATH=/usr/bin:/bin", "--no-focus", "--label", path.basename(dir),
    ]);
    expect(recorded).toContainEqual(["pane", "rename", "w1:p1", "s-h"]);
    expect(store.get("s-h")?.herdrPaneId).toBe("w1:p1");
  });

  test("herdr 更新後に旧サーバーが残っている（protocol_mismatch）なら server を起動し直さず原因を伝える", async () => {
    const dir = makeTempDir("herdr-launch-mismatch");
    const store = makeStore();
    const spawned: string[][] = [];
    const errors: string[] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs[0] === "--session" ? rawArgs.slice(2) : rawArgs;
      if (args[0] === "pane" && args[1] === "list") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: JSON.stringify({
            id: "cli:pane:list",
            error: { code: "protocol_mismatch", message: "client protocol 22 is newer than server protocol 17" },
          }),
        };
      }
      return { exitCode: 0, stdout: "{}" };
    };
    const options = {
      ...launchOptions(dir, store, runner),
      errorSink: (message: string) => errors.push(message),
      spawnDetached: (_exe: string, args: string[]) => spawned.push(args),
    };
    expect(await launchCore(options)).toBe(1);
    expect(spawned).toEqual([]);
    // 既定セッションの保存状態は利用者の作業も含むので、消す（delete）案内は出さない。
    expect(errors.join("")).toContain("herdr session stop default");
    expect(errors.join("")).not.toContain("delete");
    expect(store.get("s-h")).toBeNull();
  });

  test("起動コマンドが長いときは一時スクリプトへ書き出して短いコマンドで起動する（端末の行バッファ上限）", async () => {
    const dir = makeTempDir("herdr-launch-long");
    const scriptDir = makeTempDir("herdr-launch-script");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();
    const inner = `sleep 300 # ${"x".repeat(1200)}`;

    expect(
      await launchCore({ ...launchOptions(dir, store, runner), innerCommand: inner, herdrLaunchScriptDir: scriptDir }),
    ).toBe(0);
    const run = recorded.find((call) => call.args[0] === "pane" && call.args[1] === "run");
    const script = path.join(scriptDir, "herdr-launch-s-h.zsh");
    expect(run?.args[3]).toBe(`exec env -u HERDR_ENV /bin/zsh -l '${script}'`);
    const body = fs.readFileSync(script, "utf8");
    expect(body.startsWith('rm -f -- "$0"\n')).toBe(true);
    expect(body).toContain(inner);
    expect(body).toContain("--settings ");
    expect(fs.statSync(script).mode & 0o777).toBe(0o600);
  });

  test.each([
    { shell: { file: "/bin/zsh", login: true }, name: "herdr-launch-s-h.zsh" },
    { shell: { file: "/bin/bash", login: false }, name: "herdr-launch-s-h.bash" },
  ])("pane run が失敗したら書き出した起動スクリプトを消す: $shell.file", async ({ shell, name }) => {
    const dir = makeTempDir("herdr-launch-long-fail");
    const scriptDir = makeTempDir("herdr-launch-script3");
    const store = makeStore();
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs.slice(2);
      if (args[0] === "pane" && args[1] === "list") return { exitCode: 0, stdout: paneListJson([]) };
      if ((args[0] === "tab" || args[0] === "workspace") && args[1] === "create") {
        return { exitCode: 0, stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p7" } } }) };
      }
      if (args[0] === "pane" && args[1] === "run") {
        expect(fs.readdirSync(scriptDir)).toEqual([name]);
        return { exitCode: 1, stdout: "" };
      }
      return { exitCode: 0, stdout: "{}" };
    };
    const inner = `sleep 300 # ${"x".repeat(1200)}`;
    expect(
      await launchCore({ ...launchOptions(dir, store, runner), innerCommand: inner, herdrLaunchScriptDir: scriptDir, launchShell: shell }),
    ).toBe(1);
    expect(fs.readdirSync(scriptDir)).toEqual([]);
  });

  test("短い起動コマンドはスクリプトを書かずそのまま打つ", async () => {
    const dir = makeTempDir("herdr-launch-short");
    const scriptDir = path.join(makeTempDir("herdr-launch-script2"), "run");
    const store = makeStore();
    const { runner, recorded } = herdrProcessRunner();
    expect(
      await launchCore({ ...launchOptions(dir, store, runner), hookGlobalMarkerPath: dir, herdrLaunchScriptDir: scriptDir }),
    ).toBe(0);
    expect(fs.existsSync(scriptDir)).toBe(false);
    // inner は単一文字列 + exec 前置（pane run はタイプ注入でクォート非保持のため。
    // --settings 合成込みで shell single-quote 包み）。
    const run = recorded.find((call) => call.args[0] === "pane" && call.args[1] === "run");
    // HERDR_ENV を外す: herdr の claude 連携が会話 id を申告しないようにし、サーバー再起動後に
    // herdr が Tailii のフック抜きで `claude --resume` するのを防ぐ（0.9.3 実測）。
    expect(run?.args[3]).toMatch(/^exec env -u HERDR_ENV \/bin\/zsh -lc 'TAILII_CONVERSATION='\\''s-h'\\'' sleep 300 --settings /);
    expect(run?.args[3]).toContain('"remoteControlAtStartup":false');
    expect(run?.args).toHaveLength(4);
  });

  test("pane run 失敗は作った pane を閉じ、非0で返しメタを書かない", async () => {
    const dir = makeTempDir("herdr-launch-run-fail");
    const store = makeStore();
    const recorded: string[][] = [];
    const runner: ProcessRunner = async (_exe, rawArgs) => {
      const args = rawArgs[0] === "--session" ? rawArgs.slice(2) : rawArgs;
      recorded.push(args);
      if (args[0] === "pane" && args[1] === "list") return { exitCode: 0, stdout: paneListJson([]) };
      if ((args[0] === "tab" || args[0] === "workspace") && args[1] === "create") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p7" } } }),
        };
      }
      if (args[0] === "pane" && args[1] === "run") return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: "{}" };
    };
    expect(await launchCore(launchOptions(dir, store, runner))).toBe(1);
    expect(recorded).toContainEqual(["pane", "close", "w9:p7"]);
    expect(store.get("s-h")).toBeNull();
  });
});


// ANSI(faint)でプロンプト提案/プレースホルダーを実テキストと見分ける（inputBoxHasRealPendingText）。
// 提案は Enter で即送信されるため、残留 flush 判定がこれを実テキストと誤認すると勝手に
// 送信されてしまう（実障害 2026-09-03）。実測の ANSI 構造（herdr pane read --format ansi）:
//   提案:   ❯␠ESC[0m ESC[2m<本文>ESC[0m   … 本文が faint(SGR 2)
//   実入力: ❯␠<本文>                         … faint 無し
describe("inputBoxHasRealPendingText (faint = 提案/プレースホルダーは実テキスト扱いしない)", () => {
  const ESC = "\u001b";
  const RULE = "─".repeat(40);
  const RESET = ESC + "[0m";
  const FAINT = ESC + "[2m";
  const box = (bodyLines: string[]) => [RULE, ...bodyLines, RULE].join("\n");

  test("薄字のプロンプト提案は実テキストではない", () => {
    const screen = box([`❯ ${RESET}${FAINT}resilient-chat-sync-tasks.md のフォローアップを見せて${RESET}`]);
    expect(inputBoxHasRealPendingText(screen)).toBe(false);
  });

  test("薄字プレースホルダー(Press up to edit queued messages)は実テキストではない", () => {
    const screen = box([`❯ ${FAINT}Press up to edit queued messages${RESET}`]);
    expect(inputBoxHasRealPendingText(screen)).toBe(false);
  });

  test("空の入力欄は実テキストではない", () => {
    expect(inputBoxHasRealPendingText(box(["❯ "]))).toBe(false);
    expect(inputBoxHasRealPendingText(box(["❯ "]))).toBe(false);
  });

  test("利用者の未送信テキスト(faint 無し)は実テキストと判定する", () => {
    expect(inputBoxHasRealPendingText(box(["❯ 本物の本文"]))).toBe(true);
  });

  test("色付き(bright white)の実テキストは faint ではないので実テキスト扱い", () => {
    const screen = box([`❯ ${ESC}[38;2;255;255;255mテスト${RESET}`]);
    expect(inputBoxHasRealPendingText(screen)).toBe(true);
  });

  test("中断後の queued 書き戻し(faint 無し・複数行)は実テキスト扱い", () => {
    const screen = box(["❯ 1行目の本文", "  2行目の本文"]);
    expect(inputBoxHasRealPendingText(screen)).toBe(true);
  });

  test("罫線が無い画面は最後の ❯ 行で判定する(実テキスト/提案)", () => {
    expect(inputBoxHasRealPendingText("会話本文\n❯ 実テキスト")).toBe(true);
    expect(inputBoxHasRealPendingText(`会話本文\n❯ ${FAINT}提案${RESET}`)).toBe(false);
  });

  test("入力欄が見つからない画面は false(fail-open)", () => {
    expect(inputBoxHasRealPendingText("何も無い画面")).toBe(false);
  });

  test("実テキストの直後に薄字ヒントが混じっても実テキスト有りと判定する", () => {
    // 提案は空入力時のみ描画されるため実際には共存しないが、保守的に「faint でない可視文字が
    // 1 つでもあれば実テキスト有り」を保証する。
    const screen = box([`❯ 本文${FAINT} hint${RESET}`]);
    expect(inputBoxHasRealPendingText(screen)).toBe(true);
  });
});


// プロンプト提案文の抽出（extractInputBoxSuggestion）。薄字(faint)の提案本文だけを返し、
// 実テキスト・プレースホルダー・空は null（prompt-suggestion-chip）。
describe("extractInputBoxSuggestion (薄字の提案本文だけを取り出す)", () => {
  const ESC = "\u001b";
  const RULE = "─".repeat(40);
  const RESET = ESC + "[0m";
  const FAINT = ESC + "[2m";
  const box = (bodyLines: string[]) => [RULE, ...bodyLines, RULE, "  auto mode on"].join("\n");

  test("薄字の提案本文を返す", () => {
    const screen = box([`❯ ${RESET}${FAINT}resilient-chat-sync-tasks.md のフォローアップを見せて${RESET}`]);
    expect(extractInputBoxSuggestion(screen)).toBe("resilient-chat-sync-tasks.md のフォローアップを見せて");
  });

  test("実テキスト(faint 無し)は提案ではない → null", () => {
    expect(extractInputBoxSuggestion(box(["❯ 本物の下書き"]))).toBeNull();
  });

  test("プレースホルダー(Press up to edit queued messages)は提案ではない → null", () => {
    expect(extractInputBoxSuggestion(box([`❯ ${FAINT}Press up to edit queued messages${RESET}`]))).toBeNull();
  });

  test("空の入力欄 → null", () => {
    expect(extractInputBoxSuggestion(box(["❯ "]))).toBeNull();
  });

  test("色付き(bright)実テキスト → null", () => {
    const screen = box([`❯ ${ESC}[38;2;255;255;255m色付き下書き${RESET}`]);
    expect(extractInputBoxSuggestion(screen)).toBeNull();
  });

  test("複数行に折り返した薄字提案は結合して返す", () => {
    const screen = box([`❯ ${FAINT}前半の提案テキスト${RESET}`, `  ${FAINT}後半の提案テキスト${RESET}`]);
    expect(extractInputBoxSuggestion(screen)).toBe("前半の提案テキスト\n後半の提案テキスト");
  });

  test("罫線が無い画面でも末尾 ❯ 行の薄字提案を返す", () => {
    expect(extractInputBoxSuggestion(`会話本文\n❯ ${FAINT}次の一手の提案${RESET}`)).toBe("次の一手の提案");
    expect(extractInputBoxSuggestion("会話本文\n❯ 実テキスト")).toBeNull();
  });

  test("入力欄が無い画面 → null", () => {
    expect(extractInputBoxSuggestion("何も無い画面")).toBeNull();
  });
});


// inputBoxRealText: 実テキスト(薄字提案/プレースホルダー除外)の tri-state。null=入力欄不明・
// ""=空 or 提案/プレースホルダー・それ以外=実テキスト。clearInputBox の空判定と
// inputBoxContainsText の probe 照合が提案を実テキストと誤認するのを塞ぐ土台（S2 修正）。
describe("inputBoxRealText (提案/プレースホルダーを除いた実テキストの tri-state)", () => {
  const ESC = "\u001b";
  const RULE = "─".repeat(40);
  const RESET = ESC + "[0m";
  const FAINT = ESC + "[2m";
  const box = (bodyLines: string[]) => [RULE, ...bodyLines, RULE, "  auto mode on"].join("\n");

  test("入力欄が見つからない画面は null", () => {
    expect(inputBoxRealText("何も無い画面")).toBeNull();
  });

  test("空の入力欄は ''", () => {
    expect(inputBoxRealText(box(["❯ "]))).toBe("");
  });

  test("薄字プロンプト提案は '' (実テキスト無し)", () => {
    expect(inputBoxRealText(box([`❯ ${RESET}${FAINT}次の一手の提案${RESET}`]))).toBe("");
  });

  test("薄字プレースホルダーは '' (実テキスト無し)", () => {
    expect(inputBoxRealText(box([`❯ ${FAINT}Press up to edit queued messages${RESET}`]))).toBe("");
  });

  test("実テキスト(faint 無し)はそのまま返す", () => {
    expect(inputBoxRealText(box(["❯ 本物の下書き"]))).toBe("本物の下書き");
  });

  test("色付き(bright)実テキストも返す(truecolor の 2 を faint と誤認しない)", () => {
    expect(inputBoxRealText(box([`❯ ${ESC}[38;2;255;255;255m色付き下書き${RESET}`]))).toBe("色付き下書き");
  });
});

describe("parseHerdrForegroundPids", () => {
  test("前面プロセスグループ id と前面プロセスの pid を重複なく返す（Claude の状態ファイル照合用）", async () => {
    const { parseHerdrForegroundPids } = await import("../src/backend/herdr.js");
    // 実測の形（MCP サーバー等の子も前面グループに並ぶ。先頭が claude とは限らない）。
    const stdout = JSON.stringify({
      id: "cli:pane:process_info",
      result: {
        process_info: {
          foreground_process_group_id: 72209,
          foreground_processes: [
            { name: "node", pid: 72390 },
            { name: "claude", pid: 72209 },
          ],
        },
      },
    });
    expect(parseHerdrForegroundPids(stdout).sort()).toEqual([72209, 72390]);
    expect(parseHerdrForegroundPids("not json")).toEqual([]);
  });
});
