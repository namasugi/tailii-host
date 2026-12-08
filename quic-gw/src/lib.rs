// tailii-quic-gw — QUIC ゲートウェイ本体（M1）
//
// 設計正本: docs/quic-transport.md（リポジトリルート）。
// 責務は「認証して、ストリームをプロセス stdio / TCP に配管する」だけ。
// engine の翻訳ロジック・hub・プロトコル定義は host-ts に残る。
//
// ワイヤー仕様 v1:
//   ヘッダ（クライアント→GW, NDJSON 1行）:
//     { "t": "exec", "v": 1, "token": "<b64>", "cmd": "...",
//       "pty": { "cols": 80, "rows": 24, "term": "xterm-256color" }? }
//     { "t": "tcp",  "v": 1, "token": "<b64>", "port": 49152 }
//     { "t": "connect", "v": 1, "token": "<b64>", "host": "example.com", "port": 443 }
//     診断 kind（副作用なし・M0 プローブ互換）: echo / sink / source
//   応答（GW→クライアント, NDJSON 1行）:
//     { "ok": true } / { "ok": false, "err": "auth" | "spawn" | "connect" | "loopback" | "proto" }
//     echo の成功応答のみ idle（サーバの idle timeout、整数秒）と caps（対応する追加 kind）を付加する。
//
// 0-RTT 規律: early data の受信は許可するが、副作用（プロセス spawn / TCP 接続）は
// TLS handshake confirmed 後にのみ実行する（診断 kind は副作用なしのため即時可）。

use std::io::{self, IoSlice};
use std::net::SocketAddr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use bytes::Bytes;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest, Sha256};
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

pub mod hub_spawn;
pub mod standby;

#[derive(Default)]
pub struct GatewayServices {
    pub standby: Option<standby::StandbyOptions>,
    pub hub_spawn: Option<hub_spawn::HubSpawnOptions>,
    /// テスト用の exec HOME。通常はゲートウェイの環境を継承する。
    pub exec_home: Option<PathBuf>,
}

struct ExecContext {
    path: String,
    home: Option<PathBuf>,
    standby: Option<standby::StandbyHandle>,
}

// ローカル制御は短い NDJSON 1 行だけ。EOF・過大な要求は失敗へ倒す。
// 呼び出し元はこの 1 行の後に同じ reader から後続バイトを読まない前提（BufReader が先読みを保持して破棄される）。
async fn read_control_line<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) -> Result<Vec<u8>> {
    const CAP: usize = 4096;
    let mut reader = tokio::io::BufReader::with_capacity(CAP, reader);
    let mut line = Vec::new();
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            bail!("unexpected EOF");
        }
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            if line.len() + pos > CAP {
                bail!("control line too long");
            }
            line.extend_from_slice(&buf[..pos]);
            reader.consume(pos + 1);
            return Ok(line);
        }
        if line.len() + buf.len() > CAP {
            bail!("control line too long");
        }
        line.extend_from_slice(buf);
        let len = buf.len();
        reader.consume(len);
    }
}

pub const ALPN: &[u8] = b"tailii/1";
pub const DEFAULT_PORT: u16 = 46853;
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
// 自己検証クライアントは従来の idle timeout を保つ。
const CLIENT_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
pub const KEEPALIVE: Duration = Duration::from_secs(20);
/// ヘッダ 1 行の上限バイト数。exec の `cmd` には iOS の添付アップロード
/// （ImageUploadPlan: 原データ 96,000 bytes → base64 128,000 字）がそのまま乗るため、
/// SSH exec のパケット上限と同じ 256 KiB を確保する（4096 だとチャンクコマンドが
/// 「header line too long」で全滅し、QUIC 接続時だけ画像・ファイル添付が失敗する）。
pub const HEADER_CAP: usize = 256 * 1024;
const SOURCE_CAP: u64 = 512 * 1024 * 1024;
// QUIC の受信チャンクは Bytes のまま使える。子プロセス・PTY・TCP からの読み出しは
// 書き込み先が必要なため、ローカル→QUIC ではこのサイズのバッファを再利用する。
const CHUNK: usize = 64 * 1024;
/// kind=connect の接続待ちの上限（名前解決を含む）。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// echo の応答で知らせる、v1 に後から足した kind。古いゲートウェイは caps を返さない。
const CAPABILITIES: &[&str] = &["connect"];

// ---------------------------------------------------------------- 共通ヘルパ

pub fn expand_home(p: &str) -> String {
    match p.strip_prefix("~/") {
        Some(rest) => format!("{}/{rest}", std::env::var("HOME").unwrap_or_default()),
        None => p.to_string(),
    }
}

pub fn default_credentials_dir() -> PathBuf {
    PathBuf::from(expand_home("~/.tailii/quic"))
}

/// launch.ts の `defaultInjectedPath()` と同一の PATH（SSH 非ログインシェルと同等の環境）。
/// 変更時は host-ts/src/launch.ts と同期すること。
pub fn default_injected_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    [
        "/opt/homebrew/bin".to_string(),
        format!("{home}/.local/bin"),
        format!("{home}/.local/share/mise/shims"),
        "/usr/local/bin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
        "/usr/sbin".to_string(),
        "/sbin".to_string(),
    ]
    .join(":")
}

pub fn sha256_b64(bytes: &[u8]) -> String {
    B64.encode(Sha256::digest(bytes))
}

/// 定数時間比較（長さ不一致は即 false だが、トークン長は公開情報なので問題ない）。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn log_line(msg: &str) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    println!("[{}.{:03}] {msg}", now.as_secs(), now.subsec_millis());
}

// ---------------------------------------------------------------- 資格情報

pub struct Credentials {
    pub cert_der: CertificateDer<'static>,
    pub key_der: PrivateKeyDer<'static>,
    pub spki_der: Vec<u8>,
    pub token: Vec<u8>,
}

impl Credentials {
    pub fn spki_pin(&self) -> String {
        sha256_b64(&self.spki_der)
    }
    pub fn cert_pin(&self) -> String {
        sha256_b64(&self.cert_der)
    }
    pub fn token_b64(&self) -> String {
        B64.encode(&self.token)
    }
}

/// `dir` の cert.pem / key.pem / token を読み込む（無ければ生成する・冪等）。
/// 証明書は ECDSA P-256 固定（iOS SecKey が ed25519 の SPKI 再構成に非対応のため）。
pub fn load_or_create_credentials(dir: &Path) -> Result<Credentials> {
    std::fs::create_dir_all(dir)?;
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    let token_path = dir.join("token");

    if !cert_path.exists() || !key_path.exists() {
        let key_pair = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
        let params = rcgen::CertificateParams::new(vec!["tailii".to_string()])?;
        let cert = params.self_signed(&key_pair)?;
        write_private(&cert_path, cert.pem().as_bytes())?;
        write_private(&key_path, key_pair.serialize_pem().as_bytes())?;
    }
    if !token_path.exists() {
        let token: [u8; 32] = rand::random();
        write_private(&token_path, B64.encode(token).as_bytes())?;
    }

    let cert_pem = std::fs::read(&cert_path)?;
    let cert_der = rustls_pemfile::certs(&mut cert_pem.as_slice())
        .next()
        .context("no certificate in cert.pem")??;
    let key_pem = std::fs::read(&key_path)?;
    let key_der = rustls_pemfile::private_key(&mut key_pem.as_slice())?
        .context("no private key in key.pem")?;
    let key_pair = rcgen::KeyPair::from_pem(std::str::from_utf8(&key_pem)?)?;
    let spki_der = key_pair.public_key_der();
    let token_b64 = std::fs::read_to_string(&token_path)?;
    let token = B64
        .decode(token_b64.trim())
        .context("token file is not base64")?;

    Ok(Credentials {
        cert_der,
        key_der,
        spki_der,
        token,
    })
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

// ---------------------------------------------------------------- ストリームヘッダ

#[derive(serde::Deserialize)]
pub struct PtyRequest {
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub term: Option<String>,
}

#[derive(serde::Deserialize)]
pub struct StreamHeader {
    pub t: String,
    pub v: u32,
    pub token: String,
    /// kind=exec: `/bin/sh -c` で実行するコマンドライン。
    #[serde(default)]
    pub cmd: Option<String>,
    /// kind=exec: 指定時は PTY 上で実行する（対話シェル / tmux attach 用）。
    #[serde(default)]
    pub pty: Option<PtyRequest>,
    /// kind=tcp: 接続先ポート（ホストは 127.0.0.1 固定）。kind=connect: `host` のポート。
    #[serde(default)]
    pub port: Option<u16>,
    /// kind=connect: 接続先のホスト名か IP アドレス（名前解決はゲートウェイ側で行う）。
    #[serde(default)]
    pub host: Option<String>,
    /// kind=source（診断）: 送出バイト数。
    #[serde(default)]
    pub bytes: Option<u64>,
}

/// バッファに残った余剰バイトを先に消費しつつ、ストリームから改行までを読み取る（改行は含めない）。
/// `buf` には改行の直後に先読みされた余剰バイトがそのまま残る。FIN 到達で None。
pub async fn read_line_buffered(
    recv: &mut quinn::RecvStream,
    buf: &mut Bytes,
    cap: usize,
) -> Result<Option<String>> {
    let mut line = Vec::new();
    loop {
        if !buf.is_empty() {
            if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                if pos > cap.saturating_sub(line.len()) {
                    bail!("header line too long");
                }
                line.extend_from_slice(&buf[..pos]);
                *buf = buf.slice(pos + 1..);
                return Ok(Some(String::from_utf8(line)?));
            }
            if buf.len() > cap.saturating_sub(line.len()) {
                bail!("header line too long");
            }
            line.extend_from_slice(buf);
            buf.clear();
        }
        let max_len = cap.saturating_sub(line.len()).saturating_add(1);
        match recv.read_chunk(max_len, true).await? {
            None => {
                if line.is_empty() {
                    return Ok(None);
                }
                bail!("stream ended mid-line");
            }
            Some(chunk) => {
                *buf = chunk.bytes;
            }
        }
    }
}

/// ストリームから改行までを読み取る（改行は含めない）。先読みした余剰バイトも返す。FIN 到達で None。
pub async fn read_line(
    recv: &mut quinn::RecvStream,
    cap: usize,
) -> Result<Option<(String, Bytes)>> {
    let mut leftover = Bytes::new();
    match read_line_buffered(recv, &mut leftover, cap).await? {
        Some(line) => Ok(Some((line, leftover))),
        None => Ok(None),
    }
}

async fn reject(send: &mut quinn::SendStream, err: &str) -> Result<()> {
    let line = format!("{{\"ok\":false,\"err\":\"{err}\"}}\n");
    send.write_all(line.as_bytes()).await?;
    let _ = send.finish();
    Ok(())
}

const UPSTREAM_BATCH: usize = 16;

enum UpstreamError {
    QuicRead,
    LocalWrite,
}

async fn pipe_quic_to_local(
    mut recv: quinn::RecvStream,
    writer: &mut (impl AsyncWrite + Unpin),
    leftover: Bytes,
) -> std::result::Result<(), UpstreamError> {
    if !leftover.is_empty() {
        write_upstream_batch(writer, std::slice::from_ref(&leftover))
            .await
            .map_err(|_| UpstreamError::LocalWrite)?;
    }
    drop(leftover);

    let mut chunks = [const { Bytes::new() }; UPSTREAM_BATCH];
    // 非空の配列を渡すと、順序通りに読める断片を 1 個以上返すか、FIN で None を返す。
    // 断片が 1 個でも読めれば、配列が埋まるまで次の到着を待つことはない。
    while let Some(count) = recv
        .read_chunks(&mut chunks)
        .await
        .map_err(|_| UpstreamError::QuicRead)?
    {
        let batch = &mut chunks[..count];
        write_upstream_batch(writer, batch)
            .await
            .map_err(|_| UpstreamError::LocalWrite)?;
        batch.fill_with(Bytes::new);
    }
    Ok(())
}

async fn write_upstream_batch(
    writer: &mut (impl AsyncWrite + Unpin),
    chunks: &[Bytes],
) -> io::Result<()> {
    let mut slices = [IoSlice::new(&[]); UPSTREAM_BATCH];
    let mut pending = &mut slices[..chunks.len()];
    for (slice, chunk) in pending.iter_mut().zip(chunks) {
        *slice = IoSlice::new(chunk);
    }
    while !pending.is_empty() {
        let result = match pending {
            [only] => writer.write(only).await,
            _ => writer.write_vectored(pending).await,
        };
        match result {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(written) => IoSlice::advance_slices(&mut pending, written),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- サーバ

pub struct GatewayOptions {
    pub dir: PathBuf,
    pub port: u16,
    /// exec spawn に注入する PATH。None なら `default_injected_path()`。
    pub injected_path: Option<String>,
}

impl Default for GatewayOptions {
    fn default() -> Self {
        GatewayOptions {
            dir: default_credentials_dir(),
            port: DEFAULT_PORT,
            injected_path: None,
        }
    }
}

/// サーバ endpoint を構築して bind する（accept ループは `run_endpoint`）。
pub fn make_server_endpoint(creds: &Credentials, port: u16) -> Result<quinn::Endpoint> {
    let mut crypto = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![creds.cert_der.clone()], creds.key_der.clone_key())?;
    crypto.alpn_protocols = vec![ALPN.to_vec()];
    crypto.max_early_data_size = u32::MAX;

    let mut server_config =
        quinn::ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(crypto)?));
    let mut transport = quinn::TransportConfig::default();
    transport.max_idle_timeout(Some(IDLE_TIMEOUT.try_into()?));
    server_config.transport_config(Arc::new(transport));

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    Ok(quinn::Endpoint::server(server_config, addr)?)
}

/// serve モード本体。資格情報を用意し、endpoint を bind して accept ループに入る。
pub async fn serve(options: GatewayOptions) -> Result<()> {
    let creds = load_or_create_credentials(&options.dir)?;
    let endpoint = make_server_endpoint(&creds, options.port)?;
    let local = endpoint.local_addr()?;

    // 監査ログはすべて stdout（launchd が ~/.tailii/quic-gw.log へリダイレクトする）。
    // トークンは秘匿情報のためログに出さない（`credentials --json` でのみ取得可能）。
    log_line(&format!(
        "tailii-quic-gw serve listen={local} alpn={} dir={} pin(spki)={}",
        String::from_utf8_lossy(ALPN),
        options.dir.display(),
        creds.spki_pin(),
    ));
    run_endpoint_with_services(
        endpoint,
        creds,
        options.injected_path,
        GatewayServices {
            standby: Some(standby::StandbyOptions::default()),
            hub_spawn: Some(hub_spawn::HubSpawnOptions::default()),
            ..GatewayServices::default()
        },
    ).await
}

/// accept ループ（テストは port=0 の endpoint を渡して並走させる）。
pub async fn run_endpoint(
    endpoint: quinn::Endpoint,
    creds: Credentials,
    injected_path: Option<String>,
) -> Result<()> {
    run_endpoint_with_services(endpoint, creds, injected_path, GatewayServices::default()).await
}

/// 埋め込み・テストではローカルサービスを明示的に差し替える（実 HOME の host を起動しない）。
pub async fn run_endpoint_with_services(
    endpoint: quinn::Endpoint,
    creds: Credentials,
    injected_path: Option<String>,
    services: GatewayServices,
) -> Result<()> {
    let token = Arc::new(creds.token.clone());
    let path = injected_path.unwrap_or_else(default_injected_path);
    // この待ち受けが失敗しても QUIC の accept は続ける。
    let _hub_spawn = services.hub_spawn.and_then(|options| {
        match hub_spawn::HubSpawnServer::start(options, path.clone()) {
            Ok(server) => Some(server),
            Err(e) => {
                log_line(&format!("gw-spawn listen failed (continuing): {e}"));
                None
            }
        }
    });
    let standby = services.standby
        .map(|options| standby::StandbyPool::start(options, path.clone()));
    let path = Arc::new(ExecContext {
        path,
        home: services.exec_home,
        standby: standby.as_ref().map(|pool| pool.handle.clone()),
    });
    while let Some(incoming) = endpoint.accept().await {
        let token = token.clone();
        let path = path.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_incoming(incoming, token, path).await {
                log_line(&format!("connection error: {e:#}"));
            }
        });
    }
    Ok(())
}

async fn handle_incoming(
    incoming: quinn::Incoming,
    token: Arc<Vec<u8>>,
    injected_path: Arc<ExecContext>,
) -> Result<()> {
    let connecting = incoming.accept()?;
    // 0-RTT を受理する。early data はストリームヘッダの受信までに留め、副作用
    // （spawn / TCP 接続）は handshake confirmed（hs_rx=true）後にのみ実行する。
    let (hs_tx, hs_rx) = watch::channel(false);
    let conn = match connecting.into_0rtt() {
        Ok((conn, accepted)) => {
            tokio::spawn(async move {
                let used = accepted.await;
                // used=false は 0-RTT 拒否（リプレイ疑い等）だが、その場合も 1-RTT の
                // handshake は完了しているため副作用ゲートは開けてよい。
                let _ = hs_tx.send(true);
                if used {
                    log_line("0-rtt early data accepted");
                }
            });
            conn
        }
        Err(connecting) => {
            let conn = connecting.await?;
            let _ = hs_tx.send(true);
            conn
        }
    };
    let id = conn.stable_id();
    let remote = conn.remote_address();
    log_line(&format!("conn {id} established remote={remote}"));

    loop {
        let (send, recv) = match conn.accept_bi().await {
            Ok(pair) => pair,
            Err(e) => {
                log_line(&format!("conn {id} closed: {e}"));
                return Ok(());
            }
        };
        let token = token.clone();
        let path = injected_path.clone();
        let conn = conn.clone();
        let hs_rx = hs_rx.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_stream(conn.clone(), send, recv, token, path, hs_rx).await {
                log_line(&format!("conn {} stream error: {e:#}", conn.stable_id()));
            }
        });
    }
}

/// handshake confirmed を待つ（副作用ゲート）。送信側が落ちても現在値で判定する。
async fn wait_handshake_confirmed(rx: &mut watch::Receiver<bool>) -> bool {
    if *rx.borrow() {
        return true;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return true;
        }
    }
    *rx.borrow()
}

async fn handle_stream(
    conn: quinn::Connection,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    token: Arc<Vec<u8>>,
    injected_path: Arc<ExecContext>,
    mut hs_rx: watch::Receiver<bool>,
) -> Result<()> {
    let (header_line, leftover) = match read_line(&mut recv, HEADER_CAP).await? {
        Some(pair) => pair,
        None => return Ok(()), // FIN before header
    };
    let header: StreamHeader = match serde_json::from_str(&header_line) {
        Ok(h) => h,
        Err(_) => return reject(&mut send, "proto").await,
    };
    if header.v != 1 {
        return reject(&mut send, "proto").await;
    }
    let presented = B64.decode(&header.token).unwrap_or_default();
    if !constant_time_eq(&presented, &token) {
        log_line(&format!("conn {} auth failure", conn.stable_id()));
        return reject(&mut send, "auth").await;
    }

    let id = conn.stable_id();
    match header.t.as_str() {
        "exec" => {
            let Some(cmd) = header.cmd.as_deref() else {
                return reject(&mut send, "proto").await;
            };
            // 0-RTT 規律: spawn は handshake confirmed 後にのみ行う。
            if !wait_handshake_confirmed(&mut hs_rx).await {
                return reject(&mut send, "proto").await;
            }
            handle_exec(
                id, send, recv, leftover, cmd, header.pty.as_ref(), &injected_path.path,
                injected_path.standby.as_ref(), injected_path.home.as_deref(),
            ).await?;
        }
        "tcp" => {
            let Some(port) = header.port else {
                return reject(&mut send, "proto").await;
            };
            if !wait_handshake_confirmed(&mut hs_rx).await {
                return reject(&mut send, "proto").await;
            }
            handle_tcp(id, send, recv, leftover, port).await?;
        }
        "connect" => {
            let (Some(host), Some(port)) = (header.host.as_deref(), header.port) else {
                return reject(&mut send, "proto").await;
            };
            let Some(host) = normalize_connect_host(host) else {
                return reject(&mut send, "proto").await;
            };
            if port == 0 {
                return reject(&mut send, "proto").await;
            }
            if !wait_handshake_confirmed(&mut hs_rx).await {
                return reject(&mut send, "proto").await;
            }
            handle_connect(id, send, recv, leftover, &host, port).await?;
        }
        // 診断 kind（M0 プローブ互換・副作用なしのため 0-RTT ゲート不要）
        "echo" => handle_echo(id, send, recv, leftover).await?,
        "sink" => handle_sink(id, send, recv, leftover).await?,
        "source" => handle_source(id, send, header.bytes.unwrap_or(0)).await?,
        _ => return reject(&mut send, "proto").await,
    }
    Ok(())
}

// ---------------------------------------------------------------- kind=exec

async fn handle_exec(
    conn_id: usize,
    mut send: quinn::SendStream,
    recv: quinn::RecvStream,
    leftover: Bytes,
    cmd: &str,
    pty: Option<&PtyRequest>,
    injected_path: &str,
    standby: Option<&standby::StandbyHandle>,
    home: Option<&Path>,
) -> Result<()> {
    match pty {
        Some(request) => handle_exec_pty(conn_id, send, recv, leftover, cmd, request, injected_path).await,
        None => {
            let warmed = match (standby, standby::parse_command(cmd)) {
                (Some(pool), Some(argv)) => pool.activate(argv).await,
                _ => None,
            };
            let from_standby = warmed.is_some();
            let mut child = if let Some(child) = warmed {
                child
            } else {
                match tokio::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(cmd)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    // v1 は stderr を破棄する（現行 SSH exec も stdout へ合流させない）。
                    .stderr(Stdio::null())
                    .env("PATH", injected_path)
                    .envs(home.map(|home| ("HOME", home)))
                    .spawn()
                {
                    Ok(child) => child,
                    Err(e) => {
                        log_line(&format!("conn {conn_id} exec spawn failed: {e}"));
                        return reject(&mut send, "spawn").await;
                    }
                }
            };
            log_line(&format!(
                "conn {conn_id} exec spawn pid={} standby={from_standby} cmd={}",
                child.id().unwrap_or(0),
                truncate_for_log(cmd)
            ));
            send.write_all(b"{\"ok\":true}\n").await?;

            let mut stdin = child.stdin.take().context("child stdin missing")?;
            let mut stdout = child.stdout.take().context("child stdout missing")?;

            // クライアント→stdin。FIN で stdin を閉じて EOF を届ける。
            let client_reset = Arc::new(tokio::sync::Notify::new());
            let reset_signal = client_reset.clone();
            let stdin_task = tokio::spawn(async move {
                // QUIC の reset / 接続断では、stdout が静かな子プロセスも回収する。
                // FIN や stdin 側の切断では、子プロセスからの出力を読み続ける。
                if let Err(UpstreamError::QuicRead) =
                    pipe_quic_to_local(recv, &mut stdin, leftover).await
                {
                    reset_signal.notify_one();
                }
                // drop(stdin) = プロセスへ EOF
            });

            // stdout→クライアント。プロセス側 EOF で FIN。
            let mut client_gone = false;
            let mut buf = vec![0u8; CHUNK];
            loop {
                tokio::select! {
                    read = stdout.read(&mut buf) => match read {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if send.write_all(&buf[..n]).await.is_err() {
                                client_gone = true;
                                break;
                            }
                        }
                    },
                    _ = client_reset.notified() => {
                        client_gone = true;
                        break;
                    }
                }
            }
            let _ = send.finish();
            if client_gone {
                // クライアント消失時はプロセスを残さない（SSH チャネル断と同等の扱い）。
                let _ = child.start_kill();
            }
            let status = child.wait().await;
            stdin_task.abort();
            log_line(&format!(
                "conn {conn_id} exec exit status={:?} clientGone={client_gone} standby={from_standby}",
                status.map(|s| s.code())
            ));
            Ok(())
        }
    }
}

/// PTY 付き exec（対話シェル / tmux attach 用）。
///
/// stderr は PTY に合流する（端末セマンティクス）。クライアント FIN / reset / 接続断は
/// いずれもセッション破棄として扱い、master クローズ + プロセスグループへの
/// SIGHUP → 猶予後 SIGKILL で回収する（FIN 維持だと静かな PTY が永遠に残る）。
async fn handle_exec_pty(
    conn_id: usize,
    mut send: quinn::SendStream,
    recv: quinn::RecvStream,
    leftover: Bytes,
    cmd: &str,
    request: &PtyRequest,
    injected_path: &str,
) -> Result<()> {
    let (master, slave) = match open_pty(request.cols, request.rows) {
        Ok(pair) => pair,
        Err(e) => {
            log_line(&format!("conn {conn_id} openpty failed: {e}"));
            return reject(&mut send, "spawn").await;
        }
    };
    let slave_file = std::fs::File::from(slave);
    let term = request.term.as_deref().unwrap_or("xterm-256color");

    let mut command = tokio::process::Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(cmd)
        .stdin(Stdio::from(slave_file.try_clone()?))
        .stdout(Stdio::from(slave_file.try_clone()?))
        .stderr(Stdio::from(slave_file))
        .env("PATH", injected_path)
        .env("TERM", term);
    unsafe {
        command.pre_exec(|| {
            // 新セッションを作り、PTY slave（fd 0 に dup 済み）を制御端末にする。
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0);
            Ok(())
        });
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            log_line(&format!("conn {conn_id} pty spawn failed: {e}"));
            return reject(&mut send, "spawn").await;
        }
    };
    log_line(&format!(
        "conn {conn_id} exec(pty {}x{}) spawn pid={} cmd={}",
        request.cols,
        request.rows,
        child.id().unwrap_or(0),
        truncate_for_log(cmd)
    ));
    send.write_all(b"{\"ok\":true}\n").await?;

    let master = Arc::new(AsyncFd::new(master)?);

    // クライアント→PTY master（キー入力）。FIN / reset / 接続断のいずれも
    // 「セッション破棄」の合図として main ループへ通知する。
    // 以前は FIN を「入力終了・セッション維持」としていたが、pty シェルへ FIN を送る
    // 正当なクライアントは存在せず（NWConnection.cancel の正常クローズが FIN になる）、
    // 出力の無い静かな PTY（例: 無操作の tmux attach / 生シェル）が誰にも回収されず
    // master fd が蓄積 → EMFILE で全 exec 不能に至った（実測 2026-07-23: 240 個）。
    let client_reset = Arc::new(tokio::sync::Notify::new());
    let reset_signal = client_reset.clone();
    let writer_master = master.clone();
    let mut recv = recv;
    let input_task = tokio::spawn(async move {
        if !leftover.is_empty() && write_pty(&writer_master, &leftover).await.is_err() {
            return;
        }
        drop(leftover);
        loop {
            match recv.read_chunk(CHUNK, true).await {
                Ok(Some(chunk)) => {
                    if write_pty(&writer_master, &chunk.bytes).await.is_err() {
                        break;
                    }
                }
                Ok(None) | Err(_) => {
                    reset_signal.notify_one();
                    break;
                }
            }
        }
    });

    // PTY master→クライアント。EIO / EOF は子プロセス終了（=出力終了）。
    // クライアント消失（reset）は input 側からの通知でも検知し、即時に畳む。
    let mut client_gone = false;
    let mut buf = vec![0u8; CHUNK];
    loop {
        tokio::select! {
            read = read_pty(&master, &mut buf) => match read {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if send.write_all(&buf[..n]).await.is_err() {
                        client_gone = true;
                        break;
                    }
                }
            },
            _ = client_reset.notified() => {
                client_gone = true;
                break;
            }
        }
    }
    let _ = send.finish();
    input_task.abort();

    // セッションを回収する。子は setsid でセッションリーダ = pgid==pid なので、pid を
    // pgid として **プロセスグループ全体**に SIGHUP を送る（tmux attach 等の子孫も畳む）。
    // master クローズ由来の SIGHUP は Arc の drop タイミングに依存して確実に届かないため、
    // 明示シグナルを正とする。5s 猶予後は SIGKILL でグループごと回収する。
    let pid = child.id().map(|id| id as libc::pid_t);
    drop(master);
    if let Some(pid) = pid {
        unsafe { libc::killpg(pid, libc::SIGHUP); }
    }
    let status = tokio::select! {
        status = child.wait() => status,
        _ = tokio::time::sleep(Duration::from_secs(5)) => {
            if let Some(pid) = pid {
                unsafe { libc::killpg(pid, libc::SIGKILL); }
            }
            let _ = child.start_kill();
            child.wait().await
        }
    };
    log_line(&format!(
        "conn {conn_id} exec(pty) exit status={:?} clientGone={client_gone}",
        status.map(|s| s.code())
    ));
    Ok(())
}

fn truncate_for_log(cmd: &str) -> String {
    const MAX: usize = 120;
    if cmd.len() <= MAX {
        cmd.to_string()
    } else {
        format!("{}…", &cmd[..cmd.char_indices().take_while(|(i, _)| *i < MAX).last().map(|(i, c)| i + c.len_utf8()).unwrap_or(0)])
    }
}

// PTY ヘルパ ---------------------------------------------------------------

fn open_pty(cols: u16, rows: u16) -> Result<(OwnedFd, OwnedFd)> {
    let mut master: libc::c_int = 0;
    let mut slave: libc::c_int = 0;
    let mut winsize = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut winsize,
        )
    };
    if rc != 0 {
        bail!("openpty failed: {}", std::io::Error::last_os_error());
    }
    // master は AsyncFd で扱うため non-blocking にする。
    let flags = unsafe { libc::fcntl(master, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        bail!("fcntl O_NONBLOCK failed: {err}");
    }
    Ok(unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) })
}

/// PTY master から読む。子プロセス終了後の EIO は EOF（0）として返す。
async fn read_pty(fd: &AsyncFd<OwnedFd>, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        let mut guard = fd.readable().await?;
        match guard.try_io(|inner| {
            let n = unsafe {
                libc::read(
                    inner.as_raw_fd(),
                    buf.as_mut_ptr() as *mut libc::c_void,
                    buf.len(),
                )
            };
            if n < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(n as usize)
            }
        }) {
            Ok(Ok(n)) => return Ok(n),
            Ok(Err(e)) if e.raw_os_error() == Some(libc::EIO) => return Ok(0),
            Ok(Err(e)) => return Err(e),
            Err(_would_block) => continue,
        }
    }
}

async fn write_pty(fd: &AsyncFd<OwnedFd>, mut data: &[u8]) -> std::io::Result<()> {
    while !data.is_empty() {
        let mut guard = fd.writable().await?;
        match guard.try_io(|inner| {
            let n = unsafe {
                libc::write(
                    inner.as_raw_fd(),
                    data.as_ptr() as *const libc::c_void,
                    data.len(),
                )
            };
            if n < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(n as usize)
            }
        }) {
            Ok(Ok(n)) => data = &data[n..],
            Ok(Err(e)) => return Err(e),
            Err(_would_block) => continue,
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- kind=tcp

async fn handle_tcp(
    conn_id: usize,
    mut send: quinn::SendStream,
    recv: quinn::RecvStream,
    leftover: Bytes,
    port: u16,
) -> Result<()> {
    // kind=tcp の接続先はループバック限定（任意のホストは kind=connect）。dev サーバは IPv6 の
    // `[::1]` のみで LISTEN することがある（Node の localhost 解決）ため、v4 → v6 の順で試す。
    let stream = match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
        Ok(stream) => stream,
        Err(e4) => match tokio::net::TcpStream::connect(("::1", port)).await {
            Ok(stream) => stream,
            Err(e6) => {
                log_line(&format!(
                    "conn {conn_id} tcp connect loopback:{port} failed: v4={e4} v6={e6}"
                ));
                return reject(&mut send, "connect").await;
            }
        },
    };
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| format!("loopback:{port}"));
    log_line(&format!("conn {conn_id} tcp connect {peer}"));
    pipe_tcp(send, recv, leftover, stream).await?;
    log_line(&format!("conn {conn_id} tcp done loopback:{port}"));
    Ok(())
}

// ---------------------------------------------------------------- kind=connect

/// kind=connect の接続先を検査して、角括弧付きの IPv6（`[::1]`）を素の形にする。
/// 名前解決に渡せない文字（空白・制御文字・`/` など）を含むものは受け付けない。
fn normalize_connect_host(raw: &str) -> Option<String> {
    let host = raw
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(raw);
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '%');
    if !host.chars().all(allowed) {
        return None;
    }
    Some(host.to_string())
}

/// ホスト自身以外のホストへ TCP でつなぐ（アプリ内ブラウザの「ホスト経由で接続」の中継）。
/// 宛先はページの中身が決めるので、解決後にループバックならつながない。応答・配管は kind=tcp と同じ。
async fn handle_connect(
    conn_id: usize,
    mut send: quinn::SendStream,
    recv: quinn::RecvStream,
    leftover: Bytes,
    host: &str,
    port: u16,
) -> Result<()> {
    // 解決してから、ホスト自身（ループバック・未指定。IPv4 射影の IPv6 も直してから見る）を除いた
    // アドレスにだけつなぐ。kind=connect はアプリ内ブラウザのページの中身が宛先を決めるので、名前の
    // 付け替え（DNS rebinding）でホストの認証のないローカルサーバーへ届かせない（つないでから断る
    // のでなく、そもそもつながない）。ホスト自身しか無ければ `loopback` で断る（利用者が自分で開いた
    // URL のトンネルは、これを受けて kind=tcp へ切り替える）。
    let attempt = async {
        let resolved: Vec<SocketAddr> = match tokio::net::lookup_host((host, port)).await {
            Ok(addrs) => addrs.collect(),
            Err(e) => return Err(("connect", format!("resolve failed: {e}"))),
        };
        let allowed: Vec<SocketAddr> = resolved.iter().copied().filter(|a| is_remote_addr(a)).collect();
        if allowed.is_empty() {
            return Err(if resolved.is_empty() {
                ("connect", "no address".to_string())
            } else {
                ("loopback", "resolves to the host itself".to_string())
            });
        }
        let mut last = String::new();
        for addr in allowed {
            match tokio::net::TcpStream::connect(addr).await {
                Ok(stream) => return Ok(stream),
                Err(e) => last = e.to_string(),
            }
        }
        Err(("connect", last))
    };
    let stream = match tokio::time::timeout(CONNECT_TIMEOUT, attempt).await {
        Ok(Ok(stream)) => stream,
        Ok(Err((code, detail))) => {
            log_line(&format!("conn {conn_id} connect {code} port={port}: {detail}"));
            return reject(&mut send, code).await;
        }
        Err(_) => {
            log_line(&format!("conn {conn_id} connect timed out port={port}"));
            return reject(&mut send, "connect").await;
        }
    };
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| format!("port {port}"));
    log_line(&format!("conn {conn_id} connect {peer}"));
    pipe_tcp(send, recv, leftover, stream).await?;
    log_line(&format!("conn {conn_id} connect done {peer}"));
    Ok(())
}

/// kind=connect がつないでよいアドレスか（ホスト自身でない）。IPv4 射影の IPv6 は IPv4 に直して見る。
fn is_remote_addr(addr: &SocketAddr) -> bool {
    let ip = addr.ip().to_canonical();
    !ip.is_loopback() && !ip.is_unspecified()
}

/// 成功応答を返してから、ストリームと TCP を双方向に配管する（kind=tcp / kind=connect 共通）。
async fn pipe_tcp(
    mut send: quinn::SendStream,
    recv: quinn::RecvStream,
    leftover: Bytes,
    stream: tokio::net::TcpStream,
) -> Result<()> {
    let _ = stream.set_nodelay(true);
    send.write_all(b"{\"ok\":true}\n").await?;

    let (mut tcp_read, mut tcp_write) = stream.into_split();

    // クライアント→TCP。FIN で TCP 側も write half を閉じる（half-close 伝播）。
    let upstream = tokio::spawn(async move {
        if pipe_quic_to_local(recv, &mut tcp_write, leftover).await.is_ok() {
            let _ = tcp_write.shutdown().await;
        }
    });

    // TCP→クライアント。TCP EOF で FIN。
    let mut buf = vec![0u8; CHUNK];
    loop {
        match tcp_read.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if send.write_all(&buf[..n]).await.is_err() {
                    break;
                }
            }
        }
    }
    let _ = send.finish();
    upstream.await.ok();
    Ok(())
}

// ---------------------------------------------------------------- 診断 kind（M0 互換）

fn echo_header_response() -> String {
    let caps = CAPABILITIES
        .iter()
        .map(|c| format!("\"{c}\""))
        .collect::<Vec<_>>()
        .join(",");
    format!("{{\"ok\":true,\"idle\":{},\"caps\":[{caps}]}}\n", IDLE_TIMEOUT.as_secs())
}

async fn handle_echo(
    conn_id: usize,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    leftover: Bytes,
) -> Result<()> {
    send.write_all(echo_header_response().as_bytes()).await?;
    let mut total = leftover.len() as u64;
    if !leftover.is_empty() {
        send.write_chunk(leftover).await?;
    }
    while let Some(chunk) = recv.read_chunk(CHUNK, true).await? {
        total += chunk.bytes.len() as u64;
        send.write_chunk(chunk.bytes).await?;
    }
    let _ = send.finish();
    log_line(&format!("conn {conn_id} echo done bytes={total}"));
    Ok(())
}

async fn handle_sink(
    conn_id: usize,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    leftover: Bytes,
) -> Result<()> {
    send.write_all(b"{\"ok\":true}\n").await?;
    let t0 = Instant::now();
    let mut total = leftover.len() as u64;
    drop(leftover);
    while let Some(chunk) = recv.read_chunk(CHUNK, true).await? {
        total += chunk.bytes.len() as u64;
    }
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    let summary = format!("{{\"ok\":true,\"bytes\":{total},\"elapsedMs\":{ms:.1}}}\n");
    send.write_all(summary.as_bytes()).await?;
    let _ = send.finish();
    log_line(&format!("conn {conn_id} sink done bytes={total}"));
    Ok(())
}

async fn handle_source(conn_id: usize, mut send: quinn::SendStream, bytes: u64) -> Result<()> {
    // 診断データは最初のペイロード送信時に確保し、ストリーム間で共有する。
    static DATA: LazyLock<Bytes> = LazyLock::new(|| Bytes::from(vec![0xab; CHUNK]));
    let n = bytes.min(SOURCE_CAP);
    send.write_all(b"{\"ok\":true}\n").await?;
    let mut remaining = n;
    while remaining > 0 {
        let take = remaining.min(CHUNK as u64) as usize;
        send.write_chunk(DATA.slice(..take)).await?;
        remaining -= take as u64;
    }
    let _ = send.finish();
    log_line(&format!("conn {conn_id} source done bytes={n}"));
    Ok(())
}

// ---------------------------------------------------------------- クライアント（自己検証 / テスト用）

/// 証明書ピン（cert DER の SHA-256、または SPKI の SHA-256）で検証するクライアント verifier。
#[derive(Debug)]
pub struct PinVerifier {
    pub pin: [u8; 32],
    pub provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        let hash: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
        if constant_time_eq(&hash, &self.pin) {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("certificate pin mismatch".into()))
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOffered,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// ピン検証つきのクライアント endpoint を作る（自己検証 / 統合テスト用）。
pub fn make_client_endpoint(cert_pin: [u8; 32]) -> Result<quinn::Endpoint> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut crypto = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinVerifier {
            pin: cert_pin,
            provider,
        }))
        .with_no_client_auth();
    crypto.alpn_protocols = vec![ALPN.to_vec()];

    let mut client_config = quinn::ClientConfig::new(Arc::new(QuicClientConfig::try_from(crypto)?));
    let mut transport = quinn::TransportConfig::default();
    transport.max_idle_timeout(Some(CLIENT_IDLE_TIMEOUT.try_into()?));
    transport.keep_alive_interval(Some(KEEPALIVE));
    client_config.transport_config(Arc::new(transport));

    let mut endpoint = quinn::Endpoint::client(SocketAddr::from(([0, 0, 0, 0], 0)))?;
    endpoint.set_default_client_config(client_config);
    Ok(endpoint)
}

/// serve 中のゲートウェイに対する自己検証（exec / exec+pty / tcp / 認証拒否）。
/// `tailii doctor` や手動検証から `tailii-quic-gw client --pin <cert sha256> --token <b64>` で使う。
pub async fn run_selfcheck(host: &str, port: u16, cert_pin_b64: &str, token_b64: &str) -> Result<()> {
    let pin: [u8; 32] = B64
        .decode(cert_pin_b64)?
        .try_into()
        .map_err(|_| anyhow!("pin must be 32 bytes"))?;
    let endpoint = make_client_endpoint(pin)?;
    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    let t0 = Instant::now();
    let conn = endpoint.connect(addr, "tailii")?.await?;
    println!("connected in {:.1}ms", t0.elapsed().as_secs_f64() * 1000.0);

    // 1) exec: cat エコー + FIN 伝播
    {
        let (mut send, mut recv) = conn.open_bi().await?;
        let mut rx_buf = Bytes::new();
        let header =
            format!("{{\"t\":\"exec\",\"v\":1,\"token\":\"{token_b64}\",\"cmd\":\"cat\"}}\n");
        send.write_all(header.as_bytes()).await?;
        let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("no exec header response")?;
        anyhow::ensure!(ok.contains("\"ok\":true"), "exec rejected: {ok}");
        send.write_all(b"exec-echo\n").await?;
        let back = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("exec stream ended early")?;
        anyhow::ensure!(back == "exec-echo", "exec echo mismatch: {back}");
        send.finish()?;
        let fin = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP).await?;
        anyhow::ensure!(fin.is_none(), "expected FIN after stdin EOF, got: {fin:?}");
        println!("exec (cat) echo + FIN: ok");
    }

    // 1b) exec: 添付アップロードと同型の巨大ヘッダ（cmd に base64 128,000 字）
    {
        let payload = vec![0xA5u8; 96_000];
        let b64 = B64.encode(&payload);
        let cmd = format!("printf '%s' '{b64}' | base64 -D | wc -c");
        let (mut send, mut recv) = conn.open_bi().await?;
        let mut rx_buf = Bytes::new();
        let header = format!(
            "{{\"t\":\"exec\",\"v\":1,\"token\":\"{token_b64}\",\"cmd\":{}}}\n",
            serde_json::to_string(&cmd)?
        );
        send.write_all(header.as_bytes()).await?;
        let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("no big-header exec response")?;
        anyhow::ensure!(ok.contains("\"ok\":true"), "big-header exec rejected: {ok}");
        send.finish()?;
        let mut out = rx_buf.to_vec();
        let mut buf = vec![0u8; CHUNK];
        while let Some(n) = recv.read(&mut buf).await? {
            out.extend_from_slice(&buf[..n]);
        }
        let count = String::from_utf8_lossy(&out);
        anyhow::ensure!(
            count.trim() == "96000",
            "big-header exec byte count mismatch: {count:?}"
        );
        println!("exec (upload-chunk sized header): ok");
    }

    // 2) exec + pty
    {
        let (mut send, mut recv) = conn.open_bi().await?;
        let mut rx_buf = Bytes::new();
        let header = format!(
            "{{\"t\":\"exec\",\"v\":1,\"token\":\"{token_b64}\",\"cmd\":\"printf 'pty-ok\\\\n'\",\"pty\":{{\"cols\":80,\"rows\":24}}}}\n"
        );
        send.write_all(header.as_bytes()).await?;
        let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("no pty header response")?;
        anyhow::ensure!(ok.contains("\"ok\":true"), "pty exec rejected: {ok}");
        let mut out = rx_buf.to_vec();
        let mut buf = vec![0u8; CHUNK];
        while let Some(n) = recv.read(&mut buf).await? {
            out.extend_from_slice(&buf[..n]);
        }
        let text = String::from_utf8_lossy(&out);
        anyhow::ensure!(text.contains("pty-ok"), "pty output missing marker: {text:?}");
        println!("exec (pty): ok");
    }

    // 3) tcp: ループバックのエコーサーバへ配管
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let tcp_port = listener.local_addr()?.port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 1024];
                if let Ok(n) = socket.read(&mut buf).await {
                    let _ = socket.write_all(&buf[..n]).await;
                }
            }
        });
        let (mut send, mut recv) = conn.open_bi().await?;
        let mut rx_buf = Bytes::new();
        let header =
            format!("{{\"t\":\"tcp\",\"v\":1,\"token\":\"{token_b64}\",\"port\":{tcp_port}}}\n");
        send.write_all(header.as_bytes()).await?;
        let ok = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("no tcp header response")?;
        anyhow::ensure!(ok.contains("\"ok\":true"), "tcp rejected: {ok}");
        send.write_all(b"tcp-echo\n").await?;
        let back = read_line_buffered(&mut recv, &mut rx_buf, HEADER_CAP)
            .await?
            .context("tcp stream ended early")?;
        anyhow::ensure!(back == "tcp-echo", "tcp echo mismatch: {back}");
        send.finish()?;
        println!("tcp pipe: ok");
    }

    // 4) 誤トークンの拒否
    {
        let (mut send, mut recv) = conn.open_bi().await?;
        send.write_all(b"{\"t\":\"exec\",\"v\":1,\"token\":\"AAAA\",\"cmd\":\"true\"}\n")
            .await?;
        let (rejected, _) = read_line(&mut recv, HEADER_CAP)
            .await?
            .context("no rejection response")?;
        anyhow::ensure!(
            rejected.contains("\"err\":\"auth\""),
            "expected auth rejection: {rejected}"
        );
        println!("auth rejection: ok");
    }

    conn.close(0u32.into(), b"done");
    endpoint.wait_idle().await;
    println!("all selfchecks passed");
    Ok(())
}

// ---------------------------------------------------------------- unit tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context as TaskContext, Poll};

    struct ScriptedWriter<F>(F);

    impl<F> AsyncWrite for ScriptedWriter<F>
    where
        F: FnMut(bool, &[IoSlice<'_>]) -> io::Result<usize> + Unpin,
    {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            Poll::Ready((self.0)(false, &[IoSlice::new(buf)]))
        }

        fn poll_write_vectored(
            mut self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
            bufs: &[IoSlice<'_>],
        ) -> Poll<io::Result<usize>> {
            Poll::Ready((self.0)(true, bufs))
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn upstream_batch_retries_and_advances_only_written_bytes() {
        let all: &[&[u8]] = &[b"ab", b"cde", b"fg"];
        let mut steps = [
            (true, all, Err(io::ErrorKind::Interrupted)),
            (true, all, Ok(3)),
            (true, &[b"de", b"fg"], Ok(3)),
            (false, &[b"g"], Err(io::ErrorKind::Interrupted)),
            (false, &[b"g"], Ok(1)),
            (false, &[b"one"], Ok(0)),
            (true, all, Err(io::ErrorKind::BrokenPipe)),
        ]
        .into_iter();
        let mut writer = ScriptedWriter(|vectored, bufs: &[IoSlice<'_>]| {
            let (expected_vectored, expected, result) = steps.next().unwrap();
            assert_eq!(vectored, expected_vectored);
            assert!(bufs.iter().map(|buf| &buf[..]).eq(expected.iter().copied()));
            result.map_err(io::Error::from)
        });
        let chunks = [b"ab".as_slice(), b"cde", b"fg"].map(Bytes::from_static);

        write_upstream_batch(&mut writer, &chunks).await.unwrap();
        let error = write_upstream_batch(&mut writer, &[Bytes::from_static(b"one")])
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WriteZero);
        let error = write_upstream_batch(&mut writer, &chunks).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
        assert!(steps.next().is_none());
    }

    #[test]
    fn idle_timeouts_preserve_selfcheck_client_behavior() {
        assert_eq!(IDLE_TIMEOUT, Duration::from_secs(600));
        assert_eq!(CLIENT_IDLE_TIMEOUT, Duration::from_secs(90));
    }

    #[test]
    fn echo_header_advertises_idle_timeout() {
        let response = echo_header_response();
        assert!(response.starts_with("{\"ok\":true,"));
        assert!(response.ends_with('\n'));
        let header: serde_json::Value = serde_json::from_str(&response).unwrap();
        assert_eq!(header["ok"], true);
        assert_eq!(header["idle"].as_u64(), Some(IDLE_TIMEOUT.as_secs()));
        assert_eq!(header["caps"], serde_json::json!(["connect"]));
        assert_eq!(response, "{\"ok\":true,\"idle\":600,\"caps\":[\"connect\"]}\n");
    }

    #[test]
    fn remote_addr_excludes_host_itself_including_mapped() {
        let reject = ["127.0.0.1:80", "127.9.9.9:80", "0.0.0.0:80", "[::1]:80", "[::]:80",
            "[::ffff:127.0.0.1]:80", "[::ffff:0.0.0.0]:80"];
        for text in reject {
            assert!(!is_remote_addr(&text.parse().unwrap()), "{text}");
        }
        for text in ["192.168.1.50:80", "[2001:db8::1]:443", "[::ffff:192.168.1.50]:80"] {
            assert!(is_remote_addr(&text.parse().unwrap()), "{text}");
        }
    }

    #[test]
    fn header_parses_connect() {
        let line = r#"{"t":"connect","v":1,"token":"dG9r","host":"example.com","port":443}"#;
        let header: StreamHeader = serde_json::from_str(line).unwrap();
        assert_eq!(header.t, "connect");
        assert_eq!(header.host.as_deref(), Some("example.com"));
        assert_eq!(header.port, Some(443));
    }

    #[test]
    fn connect_host_is_normalized_and_checked() {
        assert_eq!(normalize_connect_host("example.com").as_deref(), Some("example.com"));
        assert_eq!(normalize_connect_host("192.168.1.50").as_deref(), Some("192.168.1.50"));
        assert_eq!(normalize_connect_host("[::1]").as_deref(), Some("::1"));
        assert_eq!(normalize_connect_host("fe80::1%en0").as_deref(), Some("fe80::1%en0"));
        assert_eq!(normalize_connect_host("my_dev.local").as_deref(), Some("my_dev.local"));
        assert!(normalize_connect_host("").is_none());
        assert!(normalize_connect_host("[]").is_none());
        assert!(normalize_connect_host("exa mple.com").is_none());
        assert!(normalize_connect_host("host/path").is_none());
        assert!(normalize_connect_host("a\nb").is_none());
        assert!(normalize_connect_host(&"a".repeat(254)).is_none());
    }

    #[test]
    fn constant_time_eq_basics() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn header_parses_exec_with_pty() {
        let line = r#"{"t":"exec","v":1,"token":"dG9r","cmd":"tailii-host engine","pty":{"cols":80,"rows":24,"term":"xterm-256color"}}"#;
        let header: StreamHeader = serde_json::from_str(line).unwrap();
        assert_eq!(header.t, "exec");
        assert_eq!(header.v, 1);
        assert_eq!(header.cmd.as_deref(), Some("tailii-host engine"));
        let pty = header.pty.unwrap();
        assert_eq!((pty.cols, pty.rows), (80, 24));
        assert_eq!(pty.term.as_deref(), Some("xterm-256color"));
    }

    #[test]
    fn header_parses_tcp() {
        let line = r#"{"t":"tcp","v":1,"token":"dG9r","port":49152}"#;
        let header: StreamHeader = serde_json::from_str(line).unwrap();
        assert_eq!(header.t, "tcp");
        assert_eq!(header.port, Some(49152));
        assert!(header.cmd.is_none());
        assert!(header.pty.is_none());
    }

    #[test]
    fn header_rejects_garbage() {
        assert!(serde_json::from_str::<StreamHeader>("not json").is_err());
        assert!(serde_json::from_str::<StreamHeader>(r#"{"t":"exec"}"#).is_err());
    }

    #[test]
    fn injected_path_matches_launch_ts_order() {
        std::env::set_var("HOME", "/Users/test");
        let path = default_injected_path();
        assert_eq!(
            path,
            "/opt/homebrew/bin:/Users/test/.local/bin:/Users/test/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        );
    }

    #[test]
    fn credentials_are_idempotent() {
        let dir = std::env::temp_dir().join(format!("quicgw-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let first = load_or_create_credentials(&dir).unwrap();
        let second = load_or_create_credentials(&dir).unwrap();
        assert_eq!(first.spki_pin(), second.spki_pin());
        assert_eq!(first.cert_pin(), second.cert_pin());
        assert_eq!(first.token_b64(), second.token_b64());
        assert_eq!(first.token.len(), 32);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncate_for_log_handles_long_multibyte() {
        let long = "あ".repeat(100);
        let truncated = truncate_for_log(&long);
        assert!(truncated.ends_with('…'));
        assert!(truncated.len() < long.len());
        assert_eq!(truncate_for_log("short"), "short");
    }

    #[tokio::test]
    async fn read_control_line_handles_buffered_reads_and_caps() {
        let mut ok: &[u8] = b"{\"spawn\":\"hub\"}\n";
        assert_eq!(read_control_line(&mut ok).await.unwrap(), b"{\"spawn\":\"hub\"}");

        let exact = vec![b'a'; 4096];
        let mut exact_with_nl = exact.clone();
        exact_with_nl.push(b'\n');
        let mut slice: &[u8] = &exact_with_nl;
        assert_eq!(read_control_line(&mut slice).await.unwrap(), exact);

        let mut too_long = vec![b'a'; 4097];
        too_long.push(b'\n');
        let mut slice: &[u8] = &too_long;
        assert!(read_control_line(&mut slice).await.is_err());

        let mut mid_eof: &[u8] = b"partial";
        assert!(read_control_line(&mut mid_eof).await.is_err());
    }
}
