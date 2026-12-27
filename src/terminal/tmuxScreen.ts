// tmuxScreen.ts — tmux から読んだ画面を、ページへ送る形に直す。副作用なし。
//
// `capture-pane -e -N` の行は、見た目の指定が前の行から続き、罫線は昔の「字の組の切り替え」で入ってくる。
// 1 行だけを取り出しても正しく描けるように、行ごとに閉じた ANSI の文字列へ直す。

/** tmux に聞く状態。`parseTmuxStatus` と同じ並び。 */
const STATUS_FIELDS = [
  "pane_width", "pane_height", "window_width", "window_height", "cursor_x", "cursor_y", "cursor_flag", "cursor_shape",
  "alternate_on", "history_size", "history_limit", "mouse_any_flag", "mouse_button_flag", "mouse_all_flag", "mouse_sgr_flag",
  "synchronized_output_flag", "pane_key_mode", "pane_in_mode", "pane_dead", "pane_tty",
] as const;
export const TMUX_STATUS_FORMAT = STATUS_FIELDS.map((name) => `#{${name}}`).join("|");

export interface TmuxStatus {
  cols: number;
  rows: number;
  windowCols: number;
  windowRows: number;
  /** カーソル。`shape` は DECSCUSR の番号。 */
  cursor: { x: number; y: number; on: boolean; shape: number };
  /** 全画面アプリの画面（alternate screen）。 */
  alternate: boolean;
  historySize: number;
  historyLimit: number;
  /** 中のプログラムがマウスを受け取るか。`drag` は、押したまま動かした分も。 */
  mouse: { drag: boolean; sgr: boolean } | null;
  /** 描き替えの途中（synchronized output）。 */
  drawing: boolean;
  /** Ctrl+⌫ のような組み合わせを、区別できる並びで受け取るか。 */
  extendedKeys: boolean;
  /** ホストの端末で、だれかが履歴をさかのぼっている（copy mode など）。 */
  inMode: boolean;
  dead: boolean;
  tty: string;
}

/** 読めなければ null（pane がもう無いと、値がすべて空で返る）。 */
export function parseTmuxStatus(line: string | undefined): TmuxStatus | null {
  const values = line?.split("|") ?? [];
  const value = (name: (typeof STATUS_FIELDS)[number]): string => values[STATUS_FIELDS.indexOf(name)] ?? "";
  const number = (name: (typeof STATUS_FIELDS)[number]): number => Number(value(name)) || 0;
  const on = (name: (typeof STATUS_FIELDS)[number]): boolean => number(name) > 0;
  const cols = number("pane_width"), rows = number("pane_height");
  if (cols === 0 || rows === 0) return null;
  const shape = value("cursor_shape");
  return {
    cols, rows, windowCols: number("window_width"), windowRows: number("window_height"),
    cursor: {
      // 右端まで書いて折り返しを待っている間は、画面の外の桁で返る。
      x: Math.min(cols - 1, number("cursor_x")), y: Math.min(rows - 1, number("cursor_y")), on: on("cursor_flag"),
      shape: shape === "bar" ? 6 : shape === "underline" ? 4 : 2,
    },
    alternate: on("alternate_on"), historySize: number("history_size"), historyLimit: number("history_limit"),
    mouse: on("mouse_any_flag")
      ? { drag: on("mouse_button_flag") || on("mouse_all_flag"), sgr: on("mouse_sgr_flag") } : null,
    drawing: on("synchronized_output_flag"), extendedKeys: value("pane_key_mode").startsWith("Ext"),
    inMode: on("pane_in_mode"), dead: on("pane_dead"), tty: value("pane_tty"),
  };
}

/** 取得できた可視カーソルだけを返す。通常の画面描画の既定値は使わない。 */
export function reportedTmuxCursor(line: string | undefined, status: TmuxStatus): { x: number; y: number; on: boolean } | undefined {
  const values = line?.split("|") ?? [];
  const x = values[STATUS_FIELDS.indexOf("cursor_x")];
  const y = values[STATUS_FIELDS.indexOf("cursor_y")];
  const on = values[STATUS_FIELDS.indexOf("cursor_flag")];
  if (!/^\d+$/u.test(x ?? "") || !/^\d+$/u.test(y ?? "") || (on !== "0" && on !== "1")) return undefined;
  if (Number(x) > status.cols || Number(y) >= status.rows) return undefined;
  return { x: status.cursor.x, y: status.cursor.y, on: status.cursor.on };
}

// ---- 字の幅 ----
//
// 後ろの字の桁は、前の字の幅の合計で決まる。絵文字や記号の幅は端末ごとに見立てが違うので、tmux の幅を正とし、
// 見立ての分かれうる字の後ろには「次は何桁めか」を書き添える。英数字・かな・漢字・罫線は、どこでも同じ。

const NARROW = /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u02ff\u0386-\u0482\u048a-\u052f\u2500-\u259f]$/;
const WIDE = /^[\u3001-\u3029\u3041-\u3096\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uff01-\uff60]$/;
/** 国旗の片方。2 つで 1 つの字になる。 */
const REGIONAL = /^[\u{1f1e6}-\u{1f1ff}]$/u;
/** 肌の色と、それを重ねる絵文字（tmux 3.7 の表）。ほかの絵文字の後ろでは、色だけの四角が別の字になる。 */
const TONE = /^[\u{1f3fb}-\u{1f3ff}]$/u;
const TONED = /^[\u{1f44b}-\u{1f450}\u{1f466}-\u{1f469}\u{1f46e}\u{1f470}-\u{1f478}\u{1f47c}\u{1f481}-\u{1f483}\u{1f485}-\u{1f487}\u{1f4aa}\u{1f575}\u{1f57a}\u{1f590}\u{1f595}\u{1f596}\u{1f645}-\u{1f647}\u{1f64b}-\u{1f64f}\u{1f6b4}-\u{1f6b6}\u{1f926}\u{1f937}-\u{1f939}\u{1f93d}\u{1f93e}\u{1f9b5}\u{1f9b6}\u{1f9b8}\u{1f9b9}\u{1f9cd}-\u{1f9cf}\u{1f9d1}-\u{1f9dd}]$/u;

const plainWidth = (glyph: string): 1 | 2 | undefined => NARROW.test(glyph) ? 1 : WIDE.test(glyph) ? 2 : undefined;

/** 幅を tmux に聞く字のうち、まだ聞いていないもの。 */
export function unknownGlyphs(lines: readonly string[], widths: ReadonlyMap<string, number>): string[] {
  const found = new Set<string>();
  for (const line of lines) {
    for (const [glyph] of line.matchAll(/[^\x00-\x7f]/gu)) {
      if (!widths.has(glyph) && plainWidth(glyph) === undefined) found.add(glyph);
    }
  }
  return [...found];
}

/** `#{w:…}` は表示の幅。中の `#{l:…}` は、字をそのまま渡す。 */
export const glyphWidthFormat = (glyphs: readonly string[]): string => glyphs.map((glyph) => `#{w:#{l:${glyph}}}`).join(",");

/** 見た目の 1 字が占める桁。組になる字は、tmux と同じ決まりで前の字に重ねる。 */
function glyphWidth(glyph: string, widths: ReadonlyMap<string, number>): number {
  let total = 0, base = "", baseWidth = 0, before = "";
  for (const point of glyph) {
    if (point === "\ufe0f" || (TONE.test(point) && TONED.test(base)) || (REGIONAL.test(point) && REGIONAL.test(base))) {
      // 重ねると 2 桁に広がる（U+FE0F は、色つきの絵で出す印）。
      total += 2 - baseWidth;
      baseWidth = 2;
    } else if (before !== "\u200d") {
      const width = plainWidth(point) ?? widths.get(point) ?? 1;
      total += width;
      if (width > 0) [base, baseWidth] = [point, width];
    }
    before = point;
  }
  return total;
}

// ---- 行 ----

/** 昔の罫線の字の組（0x60〜0x7e）。 */
const LINE_DRAWING = "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
const TOKENS = /\x1b\[([0-9:;]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x0e\x0f]|[^\x1b\x0e\x0f]+/g;
const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });

/** 今の見た目。色は種類ごと、ほかは番号ごとに、最後の指定を持つ。 */
type Style = Map<string, string>;

/** 色の指定なら、何の色か。 */
function colorOf(code: number): "text" | "background" | "underline" | undefined {
  if ((code >= 30 && code <= 39) || (code >= 90 && code <= 97)) return "text";
  if ((code >= 40 && code <= 49) || (code >= 100 && code <= 107)) return "background";
  return code === 58 || code === 59 ? "underline" : undefined;
}

function applyStyle(style: Style, parameters: string): void {
  const codes = parameters === "" ? ["0"] : parameters.split(";");
  for (let index = 0; index < codes.length; index++) {
    const code = codes[index]!;
    const number = Number(code.split(":")[0]);
    const color = colorOf(number);
    if (number === 0) {
      style.clear();
    } else if (color === undefined) {
      // 太字・下線など。tmux は、外すときには 0 から付け直す。
      style.set(String(number), code);
    } else if (number === 39 || number === 49 || number === 59) {
      style.delete(color);
    } else {
      // 38;5;番号 と 38;2;赤;緑;青（48・58 も同じ）は、続く数までで 1 つの指定。
      const length = (number === 38 || number === 48 || number === 58) && code === String(number) ? (codes[index + 1] === "5" ? 3 : 5) : 1;
      style.set(color, codes.slice(index, index + length).join(";"));
      index += length - 1;
    }
  }
}

/** 行ごとに閉じた文字列にする。右端の、見た目の無い空白は落とす。 */
export function tmuxRows(lines: readonly string[], widths: ReadonlyMap<string, number>): string[] {
  const style: Style = new Map();
  let lineDrawing = false;
  return lines.map((line) => {
    let row = style.size > 0 ? `\x1b[${[...style.values()].join(";")}m` : "";
    let column = 0;
    for (const [token, parameters] of line.matchAll(TOKENS)) {
      if (parameters !== undefined) {
        applyStyle(style, parameters);
        row += token;
      } else if (token === "\x0e" || token === "\x0f") {
        lineDrawing = token === "\x0e";
      } else if (token.startsWith("\x1b")) {
        row += token;
      } else if (lineDrawing) {
        row += token.replace(/[\x60-\x7e]/g, (char) => LINE_DRAWING[char.charCodeAt(0) - 0x60]!);
        column += token.length;
      } else if (/^[\x20-\x7e]*$/.test(token)) {
        row += token;
        column += token.length;
      } else {
        for (const { segment } of segmenter.segment(token)) {
          const width = plainWidth(segment);
          column += width ?? glyphWidth(segment, widths);
          row += width === undefined ? `${segment}\x1b[${column + 1}G` : segment;
        }
      }
    }
    return style.size > 0 ? `${row}\x1b[0m` : row.replace(/ +$/, "");
  });
}

// ---- 画面 ----

export interface TmuxPicture {
  rows: readonly string[];
  cursor: TmuxStatus["cursor"];
}

/** `before` があれば変わった行だけ、無ければ全画面。何も変わっていなければ空。 */
export function drawTmuxScreen({ rows, cursor }: TmuxPicture, before: TmuxPicture | null): string {
  let drawn = before === null ? "\x1b[0m\x1b[H\x1b[2J" : "";
  rows.forEach((row, index) => {
    // 先に消してから書く。書く字の幅の都合で飛ばした桁に、前の字を残さない。
    if (before === null ? row !== "" : row !== before.rows[index]) drawn += `\x1b[${index + 1};1H${before === null ? "" : "\x1b[K"}${row}`;
  });
  const look = `\x1b[?25${cursor.on ? "h" : "l"}\x1b[${cursor.shape} q`;
  const was = before?.cursor;
  if (was === undefined || was.on !== cursor.on || was.shape !== cursor.shape) drawn += look;
  const moved = was === undefined || was.x !== cursor.x || was.y !== cursor.y;
  return drawn === "" && !moved ? "" : `${drawn}\x1b[${cursor.y + 1};${cursor.x + 1}H`;
}
