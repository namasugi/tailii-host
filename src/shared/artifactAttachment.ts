// 利用者が会話へ添付したアーティファクト（artifact-attachment）。
//
// Claude Code（2.1.335 実測）は、claude.ai のアーティファクトを会話に添付すると、transcript へ
// `isMeta: true` の user 行を 1 行書く:
//   <artifact-attached url="https://claude.ai/artifact/<id>" title="<題名>" own/> The user attached the
//   artifact https://claude.ai/artifact/<id> to this session as the current artifact of interest. …
// 行はターンを始めない（次の発話のための文脈。ターンの切れ目に、添付した時刻で書かれる）。そのまま
// 流すと、利用者が英文の定型句を発話したように見える（実機 2026-12-03: 発話の吹き出しで出ていた）。
// 会話画面では題名とリンクだけの札で見せる。
//
// host は会話画面へこの行を注記（system 行）の決まった本文で流す（`artifactAttachmentNotice`）。iOS は
// 本文の書き出しで札として描く（`ArtifactAttachment`）。一覧のプレビュー・タイトル・会話検索には使わない
// （発話ではないので、前の実発話へ遡る）。
//
// 門番: `isMeta` の user 行で、本文がこの自己終了タグから始まるときだけ反応する。本文の途中での言及や、
// 利用者がタグを打ち込んだ発話（isMeta が無い）には反応しない。url は https だけを受け付ける。

/** 添付されたアーティファクト。title は空のことがある。 */
export interface ArtifactAttachment {
  url: string;
  title: string;
}

/** 札の注記本文の書き出し（iOS の `ArtifactAttachment.noticePrefix` と同じ値）。 */
export const ARTIFACT_ATTACHMENT_NOTICE_PREFIX = "📎 アーティファクトを添付";

const TAG_OPEN = "<artifact-attached";

/** 添付の行（isMeta の user 行）なら、その url と題名。それ以外は null。 */
export function artifactAttachmentOf(record: Record<string, unknown>, text: string): ArtifactAttachment | null {
  if (record["type"] !== "user" || record["isMeta"] !== true) return null;
  return parseArtifactAttachmentTag(text);
}

/** 本文の先頭の `<artifact-attached …/>` を読む（前の空白は許す）。形が違えば null。 */
export function parseArtifactAttachmentTag(text: string): ArtifactAttachment | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(TAG_OPEN)) return null;
  // タグ名の直後は属性の区切りか終端だけ（`<artifact-attached-x` 等の別タグを読まない）。
  const next = trimmed.charAt(TAG_OPEN.length);
  if (next !== " " && next !== "/" && next !== ">") return null;
  const end = tagEnd(trimmed, TAG_OPEN.length);
  if (end < 0) return null;
  const tag = trimmed.slice(0, end + 1);
  const url = attribute(tag, "url");
  if (url === null || !/^https:\/\/[^\s"<>]+$/u.test(url)) return null;
  const title = (attribute(tag, "title") ?? "").replaceAll(/\s+/gu, " ").trim();
  return { url, title };
}

/** 会話画面へ流す注記の本文。1 行目が書き出しと題名、2 行目が url。 */
export function artifactAttachmentNotice(attachment: ArtifactAttachment): string {
  const head = attachment.title.length > 0
    ? `${ARTIFACT_ATTACHMENT_NOTICE_PREFIX}: ${attachment.title}`
    : ARTIFACT_ATTACHMENT_NOTICE_PREFIX;
  return `${head}\n${attachment.url}`;
}

/** 開始タグの終端 `>` の位置（属性値の "…" の中の `>` は読み飛ばす）。無ければ -1。 */
function tagEnd(text: string, from: number): number {
  let quoted = false;
  for (let index = from; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === "\"") quoted = !quoted;
    else if (character === ">" && !quoted) return index;
    else if (character === "\n" && !quoted) return -1;
  }
  return -1;
}

/** ` name="value"` 形の属性値（XML の基本の文字参照は戻す）。無し / 空は null。 */
function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag);
  const raw = match?.[1];
  if (raw === undefined || raw.length === 0) return null;
  return raw
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
