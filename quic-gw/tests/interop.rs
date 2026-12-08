// tailii-quic-gw 統合テスト — ワイヤー仕様 v1 の in-process 検証
//
// サーバ endpoint を port 0 で立て、quinn クライアントで exec / exec+pty / tcp /
// 認証・プロトコル拒否 / FIN 伝播を検証する。ネットワークはループバックのみ。

use std::net::SocketAddr;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use tailii_quic_gw::{
    load_or_create_credentials, make_client_endpoint, make_server_endpoint, read_line,
    read_line_buffered, run_endpoint, run_selfcheck, Credentials, HEADER_CAP, IDLE_TIMEOUT,
};

struct TestGateway {
    addr: SocketAddr,
    cert_pin: [u8; 32],
    token_b64: String,
    _dir: tempdir::TempDir,
}

/// 依存を増やさない最小 tempdir（テスト専用）。
mod tempdir {
    use std::path::{Path, PathBuf};

    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "quicgw-interop-{label}-{}-{:x}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

async fn start_gateway(label: &str) -> TestGateway {
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();
    let dir = tempdir::TempDir::new(label);
    let creds = load_or_create_credentials(dir.path()).unwrap();
    let cert_pin: [u8; 32] = B64
        .decode(creds.cert_pin())
        .unwrap()
        .try_into()
        .unwrap();
    let token_b64 = creds.token_b64();
    let endpoint = make_server_endpoint(&creds, 0).unwrap();
    let addr = SocketAddr::from(([127, 0, 0, 1], endpoint.local_addr().unwrap().port()));

    // run_endpoint は accept ループに入ったまま返らないので detach する。
    let serve_creds = Credentials {
        cert_der: creds.cert_der.clone(),
        key_der: creds.key_der.clone_key(),
        spki_der: creds.spki_der.clone(),
        token: creds.token.clone(),
    };
    tokio::spawn(async move {
        let _ = run_endpoint(endpoint, serve_creds, None).await;
    });

    TestGateway {
        addr,
        cert_pin,
        token_b64,
        _dir: dir,
    }
}

async fn connect(gw: &TestGateway) -> (quinn::Endpoint, quinn::Connection) {
    let endpoint = make_client_endpoint(gw.cert_pin).unwrap();
    let conn = endpoint.connect(gw.addr, "tailii").unwrap().await.unwrap();
    (endpoint, conn)
}

#[tokio::test]
async fn exec_pipes_stdio_and_propagates_fin() {
    let gw = start_gateway("exec").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":\"cat\"}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(ok, "{\"ok\":true}");

    send.write_all(b"hello-exec\n").await.unwrap();
    let echoed = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(echoed, "hello-exec");

    // クライアント FIN → cat の stdin EOF → プロセス終了 → サーバ FIN。
    send.finish().unwrap();
    let fin = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap();
    assert!(fin.is_none(), "expected FIN, got {fin:?}");
}

#[tokio::test]
async fn exec_stdin_eof_reaches_process() {
    let gw = start_gateway("eof").await;
    let (_endpoint, conn) = connect(&gw).await;

    // cat が EOF で終わってから done を出す = FIN が stdin EOF として届いた証拠。
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":\"cat >/dev/null; echo done\"}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"));
    send.write_all(b"swallowed\n").await.unwrap();
    send.finish().unwrap();
    let done = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(done, "done");
}

#[tokio::test]
async fn exec_accepts_upload_chunk_sized_header() {
    // iOS の添付アップロード（ImageUploadPlan）は 1 チャンク = 原データ 96,000 bytes を
    // base64（128,000 字）で exec の cmd に埋め込む。ヘッダ行上限が小さいと
    // 「header line too long」で QUIC 接続時だけ添付が全滅する回帰の固定。
    let gw = start_gateway("bigcmd").await;
    let (_endpoint, conn) = connect(&gw).await;

    let payload = vec![0xA5u8; 96_000];
    let b64 = B64.encode(&payload);
    assert_eq!(b64.len(), 128_000);
    let cmd = format!("printf '%s' '{b64}' | base64 -D | wc -c");

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":{}}}\n",
        gw.token_b64,
        serde_json::to_string(&cmd).unwrap()
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");
    send.finish().unwrap();

    let mut out = rx_buf.to_vec();
    let mut buf = vec![0u8; 4096];
    while let Some(n) = recv.read(&mut buf).await.unwrap() {
        out.extend_from_slice(&buf[..n]);
    }
    let count = String::from_utf8_lossy(&out);
    assert_eq!(count.trim(), "96000", "decoded byte count mismatch: {count:?}");
}

#[tokio::test]
async fn exec_pty_runs_command_on_terminal() {
    let gw = start_gateway("pty").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    // tty コマンドの終了コードで「本当に PTY 上か」を判定する（PTY 上なら 0）。
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":\"tty >/dev/null && printf pty-yes || printf pty-no; printf '\\\\n'; printf %s \\\"$TERM\\\"\",\"pty\":{{\"cols\":81,\"rows\":25,\"term\":\"xterm-256color\"}}}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");

    let mut out = rx_buf.to_vec();
    let mut buf = vec![0u8; 4096];
    while let Some(n) = recv.read(&mut buf).await.unwrap() {
        out.extend_from_slice(&buf[..n]);
    }
    let text = String::from_utf8_lossy(&out);
    assert!(text.contains("pty-yes"), "not on a pty: {text:?}");
    assert!(text.contains("xterm-256color"), "TERM not set: {text:?}");
}

#[tokio::test]
async fn pty_client_reset_hangs_up_session() {
    // 静かな PTY（出力なし）でもクライアント消失（reset）で SIGHUP が届き、
    // セッションが残留しないことの回帰固定（tmux client 残留 = reaper attach 保護の
    // 永続化バグの根）。HUP トラップでマーカーを書く常駐プロセスを立て、
    // ストリーム reset 後にマーカーが現れることを確認する。
    let gw = start_gateway("ptyhup").await;
    let (_endpoint, conn) = connect(&gw).await;

    let marker = std::env::temp_dir().join(format!(
        "quicgw-hup-{}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_file(&marker);

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let cmd = format!(
        "trap 'touch {}; exit 0' HUP; echo ready; while :; do sleep 0.2; done",
        marker.display()
    );
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":{},\"pty\":{{\"cols\":80,\"rows\":24}}}}\n",
        gw.token_b64,
        serde_json::to_string(&cmd).unwrap()
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");
    let ready = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ready.starts_with("ready"), "expected ready marker: {ready:?}");

    // クライアント消失を模擬: 両方向を reset する（FIN ではない）。
    send.reset(0u32.into()).unwrap();
    let _ = recv.stop(0u32.into());

    // gateway が master を閉じ、SIGHUP → trap → マーカー生成、まで待つ。
    let mut hung_up = false;
    for _ in 0..100 {
        if marker.exists() {
            hung_up = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let _ = std::fs::remove_file(&marker);
    assert!(hung_up, "PTY session was not hung up after client reset");
}

#[tokio::test]
async fn exec_client_reset_reaps_quiet_process() {
    // 非 PTY exec でも、クライアント消失（reset）で常駐プロセスを回収することの回帰固定。
    // engine は stdout が静かなまま常駐するため、旧実装（stdout の read だけを待つ）では
    // reset に気づけず子が残り、hub の購読者として居座って新しいアプリ接続を同一会話の
    // 「2 人目の購読者」にしてしまっていた（会話が更新されなくなる実障害の発火条件）。
    let gw = start_gateway("execreset").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    // pid を 1 行返してから沈黙する常駐プロセス。exec で sh 自身が sleep になる。
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":\"echo $$; exec sleep 300\"}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");
    let pid: libc::pid_t = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
        .await
        .unwrap()
        .unwrap()
        .trim()
        .parse()
        .expect("child pid line");

    // クライアント消失を模擬: 両方向を reset する（FIN ではない）。
    send.reset(0u32.into()).unwrap();
    let _ = recv.stop(0u32.into());

    let mut reaped = false;
    for _ in 0..100 {
        // 送信できない = プロセス消滅（gateway が親なので zombie は wait 済み）。
        if unsafe { libc::kill(pid, 0) } != 0 {
            reaped = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if !reaped {
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    assert!(reaped, "quiet exec process survived client reset");
}

#[tokio::test]
async fn pty_client_fin_hangs_up_session() {
    // クライアント FIN（正常クローズ）でも静かな PTY セッションを破棄することの回帰固定。
    // iOS の closeInteractiveShell（NWConnection.cancel）は QUIC 上では reset ではなく
    // FIN として届く — FIN を「入力終了・セッション維持」にしていた旧実装では、無出力の
    // シェルが誰にも回収されず pty master fd が蓄積し EMFILE で全 exec 不能に至った
    // （実機障害 2026-07-23: 1.5 日で 240 個 / soft limit 256）。
    let gw = start_gateway("ptyfin").await;
    let (_endpoint, conn) = connect(&gw).await;

    let marker = std::env::temp_dir().join(format!(
        "quicgw-fin-{}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_file(&marker);

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let cmd = format!(
        "trap 'touch {}; exit 0' HUP; echo ready; while :; do sleep 0.2; done",
        marker.display()
    );
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":{},\"pty\":{{\"cols\":80,\"rows\":24}}}}\n",
        gw.token_b64,
        serde_json::to_string(&cmd).unwrap()
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");
    let ready = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ready.starts_with("ready"), "expected ready marker: {ready:?}");

    // 正常クローズを模擬: 書き込み側 FIN のみ（受信側は開けたまま）。
    send.finish().unwrap();

    let mut hung_up = false;
    for _ in 0..100 {
        if marker.exists() {
            hung_up = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let _ = std::fs::remove_file(&marker);
    assert!(hung_up, "PTY session was not hung up after client FIN");
}

#[tokio::test]
async fn tcp_pipes_to_loopback_and_half_closes() {
    let gw = start_gateway("tcp").await;
    let (_endpoint, conn) = connect(&gw).await;

    // エコーしてから相手の EOF を待って閉じるループバックサーバ。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = vec![0u8; 1024];
            loop {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if socket.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"tcp\",\"v\":1,\"token\":\"{}\",\"port\":{tcp_port}}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");

    send.write_all(b"tcp-roundtrip\n").await.unwrap();
    let echoed = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(echoed, "tcp-roundtrip");

    // クライアント FIN → TCP write half close → エコーサーバ終了 → サーバ FIN。
    send.finish().unwrap();
    let fin = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap();
    assert!(fin.is_none(), "expected FIN, got {fin:?}");
}

#[tokio::test]
async fn tcp_falls_back_to_ipv6_loopback() {
    let gw = start_gateway("tcp6").await;
    let (_endpoint, conn) = connect(&gw).await;

    // `[::1]` のみで LISTEN するサーバ（Node が localhost を ::1 に解決するケースの再現）。
    let listener = tokio::net::TcpListener::bind("[::1]:0").await.unwrap();
    let tcp_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = vec![0u8; 1024];
            loop {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if socket.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"tcp\",\"v\":1,\"token\":\"{}\",\"port\":{tcp_port}}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");

    send.write_all(b"v6-roundtrip\n").await.unwrap();
    let echoed = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(echoed, "v6-roundtrip");
}

#[tokio::test]
async fn tcp_connect_failure_reports_connect_error() {
    let gw = start_gateway("tcpfail").await;
    let (_endpoint, conn) = connect(&gw).await;

    // 空きポートを掴んで即閉じ、確実に接続不能なポートを得る。
    let closed_port = {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let header = format!(
        "{{\"t\":\"tcp\",\"v\":1,\"token\":\"{}\",\"port\":{closed_port}}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let (response, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
    assert!(
        response.contains("\"err\":\"connect\""),
        "expected connect error: {response}"
    );
}

/// ループバック以外の自分のアドレス（パケットは送らず、経路表から送信元を決めさせる）。
fn non_loopback_local_ip() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

#[tokio::test]
async fn connect_pipes_to_non_loopback_host_and_half_closes() {
    let Some(local_ip) = non_loopback_local_ip() else {
        eprintln!("skip: no non-loopback address");
        return;
    };
    let gw = start_gateway("connect").await;
    let (_endpoint, conn) = connect(&gw).await;

    let listener = tokio::net::TcpListener::bind((local_ip, 0)).await.unwrap();
    let tcp_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = vec![0u8; 1024];
            loop {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if socket.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"connect\",\"v\":1,\"token\":\"{}\",\"host\":\"{local_ip}\",\"port\":{tcp_port}}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"), "unexpected response: {ok}");

    send.write_all(b"connect-roundtrip\n").await.unwrap();
    let echoed = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(echoed, "connect-roundtrip");

    send.finish().unwrap();
    let fin = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap();
    assert!(fin.is_none(), "expected FIN, got {fin:?}");
}

/// ページの中身が宛先を決めるので、名前の付け替えでホスト自身へ届かせない（解決後に確かめ、つながない）。
/// v4 と v6 の両方で待ち受け、拒否が「つながらなかった」ではなく `loopback` であることを確かめる。
#[tokio::test]
async fn connect_refuses_loopback_after_resolution() {
    let gw = start_gateway("connectloop").await;
    let (_endpoint, conn) = connect(&gw).await;
    let v4 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = v4.local_addr().unwrap().port();
    let v6 = tokio::net::TcpListener::bind(("::1", port)).await.ok();
    let mut hosts = vec!["localhost", "127.0.0.1", "[::ffff:127.0.0.1]"];
    if v6.is_some() {
        hosts.push("[::1]");
    }
    for host in hosts {
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        let header = format!(
            "{{\"t\":\"connect\",\"v\":1,\"token\":\"{}\",\"host\":\"{host}\",\"port\":{port}}}\n",
            gw.token_b64
        );
        send.write_all(header.as_bytes()).await.unwrap();
        let (response, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
        assert!(response.contains("\"err\":\"loopback\""), "expected loopback refusal for {host}: {response}");
    }
    // 断るときもホスト自身へはつながない（待ち受けに接続が来ていない）。
    let accepted = tokio::time::timeout(std::time::Duration::from_millis(200), v4.accept()).await;
    assert!(accepted.is_err(), "the gateway connected to loopback before refusing");
}

#[tokio::test]
async fn connect_failure_and_bad_header_are_rejected() {
    let gw = start_gateway("connectfail").await;
    let (_endpoint, conn) = connect(&gw).await;

    // ホスト自身ではない宛先の、誰も待ち受けていないポート（ループバックは `loopback` で別に断られる）。
    if let Some(local_ip) = non_loopback_local_ip() {
        let closed_port = {
            let listener = tokio::net::TcpListener::bind((local_ip, 0)).await.unwrap();
            listener.local_addr().unwrap().port()
        };
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        let header = format!(
            "{{\"t\":\"connect\",\"v\":1,\"token\":\"{}\",\"host\":\"{local_ip}\",\"port\":{closed_port}}}\n",
            gw.token_b64
        );
        send.write_all(header.as_bytes()).await.unwrap();
        let (response, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
        assert!(response.contains("\"err\":\"connect\""), "expected connect error: {response}");
    }

    // host 欠落・不正な host・port 0 は proto。
    for extra in [
        "\"port\":80".to_string(),
        "\"host\":\"a b\",\"port\":80".to_string(),
        "\"host\":\"example.com\",\"port\":0".to_string(),
    ] {
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        let header = format!(
            "{{\"t\":\"connect\",\"v\":1,\"token\":\"{}\",{extra}}}\n",
            gw.token_b64
        );
        send.write_all(header.as_bytes()).await.unwrap();
        let (rejected, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
        assert!(rejected.contains("\"err\":\"proto\""), "expected proto for {extra}: {rejected}");
    }
}

#[tokio::test]
async fn rejects_bad_token_and_unknown_kind() {
    let gw = start_gateway("reject").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"{\"t\":\"exec\",\"v\":1,\"token\":\"AAAA\",\"cmd\":\"true\"}\n")
        .await
        .unwrap();
    let (rejected, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
    assert!(rejected.contains("\"err\":\"auth\""), "expected auth: {rejected}");

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let header = format!(
        "{{\"t\":\"shell\",\"v\":1,\"token\":\"{}\"}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let (rejected, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
    assert!(rejected.contains("\"err\":\"proto\""), "expected proto: {rejected}");

    // exec で cmd 欠落も proto。
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let header = format!("{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\"}}\n", gw.token_b64);
    send.write_all(header.as_bytes()).await.unwrap();
    let (rejected, _) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
    assert!(rejected.contains("\"err\":\"proto\""), "expected proto: {rejected}");
}

#[tokio::test]
async fn diagnostic_echo_still_works() {
    let gw = start_gateway("diag").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!("{{\"t\":\"echo\",\"v\":1,\"token\":\"{}\"}}\n", gw.token_b64);
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.starts_with("{\"ok\":true"));
    assert_eq!(
        ok,
        format!("{{\"ok\":true,\"idle\":{},\"caps\":[\"connect\"]}}", IDLE_TIMEOUT.as_secs())
    );
    let response: serde_json::Value = serde_json::from_str(&ok).unwrap();
    assert_eq!(response["idle"].as_u64(), Some(600));
    assert_eq!(response["caps"], serde_json::json!(["connect"]));
    send.write_all(b"ping\n").await.unwrap();
    let back = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert_eq!(back, "ping");
    send.finish().unwrap();
    let fin = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap();
    assert!(fin.is_none());
}

#[tokio::test]
async fn selfcheck_client_still_works() {
    let gw = start_gateway("selfcheck").await;
    let pin = B64.encode(gw.cert_pin);
    run_selfcheck("127.0.0.1", gw.addr.port(), &pin, &gw.token_b64)
        .await
        .unwrap();
}

#[tokio::test]
async fn exec_injects_gateway_path() {
    let gw = start_gateway("path").await;
    let (_endpoint, conn) = connect(&gw).await;

    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    let mut rx_buf = Bytes::new();
    let header = format!(
        "{{\"t\":\"exec\",\"v\":1,\"token\":\"{}\",\"cmd\":\"printf %s \\\"$PATH\\\"\"}}\n",
        gw.token_b64
    );
    send.write_all(header.as_bytes()).await.unwrap();
    let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await.unwrap().unwrap();
    assert!(ok.contains("\"ok\":true"));
    send.finish().unwrap();

    let mut out = rx_buf.to_vec();
    let mut buf = vec![0u8; 4096];
    while let Some(n) = recv.read(&mut buf).await.unwrap() {
        out.extend_from_slice(&buf[..n]);
    }
    let path = String::from_utf8_lossy(&out);
    assert!(
        path.contains("/opt/homebrew/bin") && path.contains(".local/bin"),
        "injected PATH missing entries: {path:?}"
    );
}

const STREAM_TEST_BYTES: usize = 2 * 64 * 1024 + 257;

#[tokio::test]
async fn coalesced_header_and_payload_preserves_leftover_bytes_across_stream_kinds() {
    let gw = start_gateway("coalesced").await;
    let (_endpoint, conn) = connect(&gw).await;
    let payload: Vec<u8> = (0..STREAM_TEST_BYTES)
        .map(|i| (i ^ (i >> 8) ^ (i >> 16)) as u8)
        .collect();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_port = listener.local_addr().unwrap().port();
    let tcp_peer = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        // FIN が TCP の write half に届いた後で初めて応答する。
        let mut data = Vec::new();
        socket.read_to_end(&mut data).await.unwrap();
        socket.write_all(&data).await.unwrap();
        socket.shutdown().await.unwrap();
    });

    for (kind, mut header) in [
        ("exec", serde_json::json!({"cmd": "cat"})),
        ("tcp", serde_json::json!({"port": tcp_port})),
        ("echo", serde_json::json!({})),
        ("sink", serde_json::json!({})),
    ] {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            header["t"] = kind.into();
            header["v"] = 1.into();
            header["token"] = gw.token_b64.as_str().into();
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            let (prefix, rest) = payload.split_at(257);

            // 先頭はヘッダと同じ write、残りは応答後に送る。
            let mut packet = format!("{header}\n").into_bytes();
            packet.extend_from_slice(prefix);
            send.write_all(&packet).await.unwrap();
            let (ok, mut rx_buf) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
            if kind == "echo" {
                assert!(ok.starts_with("{\"ok\":true"), "{kind} rejected: {ok}");
            } else {
                assert_eq!(ok, "{\"ok\":true}", "{kind} response");
            }

            // 双方向転送では、受信ウィンドウが埋まる前に応答を読み進める。
            tokio::join!(
                async {
                    send.write_all(rest).await.unwrap();
                    send.finish().unwrap();
                },
                async {
                    if kind == "sink" {
                        let summary = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
                            .await
                            .unwrap()
                            .unwrap();
                        let parsed: serde_json::Value = serde_json::from_str(&summary).unwrap();
                        assert_eq!(parsed["bytes"].as_u64(), Some(payload.len() as u64));
                        assert!(read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
                            .await
                            .unwrap()
                            .is_none());
                    } else {
                        let mut out = rx_buf.to_vec();
                        out.extend_from_slice(&recv.read_to_end(payload.len()).await.unwrap());
                        assert!(out == payload, "{kind} changed the streamed payload");
                    }
                }
            );
        })
        .await
        .unwrap_or_else(|_| panic!("{kind} did not deliver the payload and FIN"));
    }
    tokio::time::timeout(std::time::Duration::from_secs(10), tcp_peer)
        .await
        .expect("TCP peer did not finish")
        .unwrap();
}

#[tokio::test]
async fn pty_delivers_coalesced_and_later_input_in_order() {
    let gw = start_gateway("coalescedpty").await;
    let (_endpoint, conn) = connect(&gw).await;
    let header = serde_json::json!({
        "t": "exec",
        "v": 1,
        "token": gw.token_b64,
        "cmd": "IFS= read -r first; IFS= read -r second; printf 'read:<%s><%s>\\n' \"$first\" \"$second\"",
        "pty": {"cols": 80, "rows": 24},
    });
    let packet = format!("{header}\npty-first\n");

    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        send.write_all(packet.as_bytes()).await.unwrap();
        let (ok, rx_buf) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
        assert_eq!(ok, "{\"ok\":true}");
        send.write_all(b"pty-second\n").await.unwrap();

        // 端末の入力エコーと区別できる応答で、子プロセスが受け取った順序を確かめる。
        let mut out = rx_buf.to_vec();
        out.extend_from_slice(&recv.read_to_end(4096).await.unwrap());
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("read:<pty-first><pty-second>"), "{text:?}");
    })
    .await
    .expect("PTY did not deliver its output and FIN");
}

#[tokio::test]
async fn diagnostic_source_sends_exact_payload_and_fin() {
    let gw = start_gateway("source").await;
    let (_endpoint, conn) = connect(&gw).await;

    for count in [0, STREAM_TEST_BYTES] {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            let header = serde_json::json!({
                "t": "source",
                "v": 1,
                "token": gw.token_b64,
                "bytes": count,
            });
            send.write_all(format!("{header}\n").as_bytes())
                .await
                .unwrap();
            send.finish().unwrap();
            let (ok, rx_buf) = read_line(&mut recv, HEADER_CAP).await.unwrap().unwrap();
            assert_eq!(ok, "{\"ok\":true}");
            let rest = recv.read_to_end(count).await.unwrap();
            assert_eq!(rx_buf.len() + rest.len(), count);
            assert!(rx_buf.iter().chain(&rest).all(|&byte| byte == 0xab));
        })
        .await
        .unwrap_or_else(|_| panic!("source did not deliver {count} bytes and FIN"));
    }
}
