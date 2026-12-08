// agyInlineSystemMessage.ts
// agy が応答の本文に混ぜて流す「システムの知らせ」を、応答の本文から除く。
//
// agy 1.5.26（gemini-4-neon-high）で、応答の本文の途中に、改行・`user`・改行に続けて
// システムの知らせ（`The following is a <SYSTEM_MESSAGE> … </SYSTEM_MESSAGE>`。背景コマンドの完了・経過など）
// がそのまま入って届き、会話ログの応答の行にも残った。中身は本物の結果（背景コマンドの出力と一致する）。
// 知らせは別の行（SYSTEM_MESSAGE）でも届くので、応答の本文からは `</SYSTEM_MESSAGE>` までを除き、
// その後ろに本文が続けばそのまま出す。

/** 混ざった知らせの始まり。行の頭の `user` + 改行に、知らせの書き出しが続く。 */
const INLINE_SYSTEM_MESSAGE_MARKERS = [
  "\nuser\nThe following is a <SYSTEM_MESSAGE>",
  "\nuser\n<SYSTEM_MESSAGE>",
] as const;

/** 混ざった知らせの終わり。 */
const SYSTEM_MESSAGE_CLOSE = "</SYSTEM_MESSAGE>";

const LONGEST_MARKER_LENGTH = Math.max(...INLINE_SYSTEM_MESSAGE_MARKERS.map((marker) => marker.length));

/**
 * 流れてくる応答の本文から、混ざった知らせを除く。1 つの発言ごとに 1 つ使う。
 * 知らせの始まり・終わりの途中かもしれない末尾は、次の差分が来るか `flush` されるまで出さずに持っておく。
 * 差分の切れ目がどこでも、出した文字をつなぐと `stripAgyInlineSystemMessages` と同じになる。
 */
export class AgyAssistantTextGuard {
  private held = "";
  private started = false;
  private cut = false;

  /** 混ざった知らせの中にいて、`</SYSTEM_MESSAGE>` まで捨てているところか。 */
  get isCut(): boolean {
    return this.cut;
  }

  /** 次の差分を受け取り、いま出してよい文字を返す。 */
  push(chunk: string): string {
    if (this.cut) {
      const buffer = this.held + chunk;
      const closeAt = buffer.indexOf(SYSTEM_MESSAGE_CLOSE);
      if (closeAt < 0) {
        this.held = buffer.slice(Math.max(0, buffer.length - (SYSTEM_MESSAGE_CLOSE.length - 1)));
        return "";
      }
      this.cut = false;
      this.held = "";
      return this.push(buffer.slice(closeAt + SYSTEM_MESSAGE_CLOSE.length));
    }
    // 発言の頭は行の頭として扱うため、まだ何も出していない間は前に改行を 1 つ置いて探す。
    const lead = this.started ? "" : "\n";
    const buffer = lead + this.held + chunk;
    const markerAt = findMarker(buffer);
    if (markerAt >= 0) {
      const before = this.take(buffer, lead.length, Math.max(markerAt, lead.length));
      this.cut = true;
      this.held = "";
      return before + this.push(buffer.slice(markerAt + 1));
    }
    const emitEnd = Math.max(buffer.length - pendingMarkerPrefixLength(buffer), lead.length);
    this.held = buffer.slice(emitEnd);
    return this.take(buffer, lead.length, emitEnd);
  }

  /** 発言の終わり。持っていた末尾を返して、次の発言に使える状態へ戻す。 */
  flush(): string {
    const rest = this.cut ? "" : this.held;
    this.held = "";
    this.started = false;
    this.cut = false;
    return rest;
  }

  private take(buffer: string, start: number, end: number): string {
    const out = buffer.slice(start, end);
    if (out.length > 0) this.started = true;
    return out;
  }
}

/** 完成した応答の本文から、混ざった知らせを除く（会話の読み込み直し・子の会話ログ用）。 */
export function stripAgyInlineSystemMessages(text: string): string {
  const guard = new AgyAssistantTextGuard();
  return guard.push(text) + guard.flush();
}

function findMarker(buffer: string): number {
  let earliest = -1;
  for (const marker of INLINE_SYSTEM_MESSAGE_MARKERS) {
    const at = buffer.indexOf(marker);
    if (at >= 0 && (earliest < 0 || at < earliest)) earliest = at;
  }
  return earliest;
}

/** 末尾が知らせの始まりの途中（最後まで揃っていない頭の部分）に当たる長さ。当たらなければ 0。 */
function pendingMarkerPrefixLength(buffer: string): number {
  const longest = Math.min(buffer.length, LONGEST_MARKER_LENGTH - 1);
  for (let length = longest; length > 0; length -= 1) {
    const tail = buffer.slice(buffer.length - length);
    if (INLINE_SYSTEM_MESSAGE_MARKERS.some((marker) => marker.startsWith(tail))) return length;
  }
  return 0;
}
