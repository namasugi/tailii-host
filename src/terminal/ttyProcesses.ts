// ttyProcesses.ts — 端末の装置から、そこで動いているプログラムを調べる。
import { execFileActiveAsync } from "../shared/execActive.js";
import { describeForeground } from "./terminalHost.js";

/** 装置の名前（`ttys012`・`pts/3`）。端末を持たないプロセスの `??` などは違う。 */
const TTY_NAME = /^[A-Za-z0-9/]+$/;
/**
 * 利用者が動かしたのではなく、シェルや git が裏に置いておくもの（`名前 引数`）。プロンプトを描く gitstatusd・変わったファイルを
 * 覚えておく git（`core.fsmonitor`）・パスワードを覚えておく git。
 */
const HELPER = /^gitstatusd|^git\s+\S*git (?:fsmonitor|credential-cache)--daemon\b/;

/** `ps` の答え。失敗したら空。 */
export async function ps(...args: string[]): Promise<string> {
  return execFileActiveAsync("ps", args, { timeout: 3_000 }).then(({ stdout }) => stdout, () => "");
}

/** そのプロセスの端末の装置の名前。分からなければ null。 */
export async function ttyOf(pid: number): Promise<string | null> {
  const name = (await ps("-o", "tty=", "-p", String(pid))).trim();
  return TTY_NAME.test(name) ? name : null;
}

/** 端末にいるプロセスを、頼んだ項目だけ 1 行ずつ並べる。分からなければ空。 */
export async function listTty(tty: string, ...columns: string[]): Promise<string> {
  const name = tty.replace(/^\/dev\//, "");
  return TTY_NAME.test(name) ? ps("-t", name, ...columns.flatMap((column) => ["-o", `${column}=`])) : "";
}

/**
 * 待っているだけのシェルか。前面のほかに、`&` で裏に回したものと Ctrl+Z で止めたものも「動いている」に数える
 * （フォルダを消したり端末を閉じたりすると、道連れになる）。分からないときは false。
 */
export async function ttyIdle(tty: string): Promise<boolean> {
  const listed = (await listTty(tty, "ucomm", "args")).split("\n").map((line) => line.trim());
  // 名前に空白の入るものは途中までになるが、シェルではないことは分かる。
  return describeForeground(listed.filter((line) => !HELPER.test(line)).map((line) => line.split(/\s/, 1)[0]!)).shell;
}
