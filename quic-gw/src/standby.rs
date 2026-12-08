// 待機プロセスは単一の管理タスクで補充する。失敗しても通常の exec を妨げない。
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, SystemTime};

use tokio::io::{AsyncWriteExt, Interest};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{Id, JoinSet};
use tokio::time::{sleep_until, timeout, Instant};

const HOST: &str = "~/.local/bin/tailii-host";
const CONTROL_EXIT_GRACE: Duration = Duration::from_millis(100);
const REFILL_DELAY: Duration = Duration::from_secs(2);

/// シェルとして解釈せず、iOS が生成する既知の文字列だけを受け入れる。
pub fn parse_command(cmd: &str) -> Option<Vec<String>> {
    let tail = cmd.strip_prefix(&format!("{HOST} "))?;
    let sub = tail.split_once(';').map_or(tail, |(sub, _)| sub);
    let parts: Vec<&str> = sub.split(' ').collect();
    match parts.as_slice() {
        ["engine"] => {}
        ["serve", "--session", name] | ["serve", "--session", name, "--client-id", _]
            if !name.is_empty()
                && name.len() <= 128
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)) =>
        {
            if parts.len() == 5 {
                let uuid = parts[4];
                if uuid.len() != 36
                    || !uuid
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-')
                {
                    return None;
                }
            }
        }
        _ => return None,
    }
    let fallback = format!("{HOST} {sub}; s=$?; if [ $s -eq 126 ] || [ $s -eq 127 ]; then exec {HOST}.prev {sub}; fi; exit $s");
    if cmd != format!("{HOST} {sub}") && cmd != fallback {
        return None;
    }
    Some(parts.iter().map(|s| s.to_string()).collect())
}

pub fn standby_count(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(2)
        .clamp(0, 4) as usize
}

#[derive(Clone)]
pub struct StandbyOptions {
    pub count: usize,
    pub command: String,
    pub shim_path: PathBuf,
    pub ack_timeout: Duration,
    /// テストでも実 HOME の host は起動しない。
    pub home: Option<PathBuf>,
}
impl Default for StandbyOptions {
    fn default() -> Self {
        Self {
            count: standby_count(std::env::var("TAILII_QUIC_STANDBY").ok().as_deref()),
            // process.title 用の argv 領域を確保する（有効化後のセッション名まで表示）。
            command: format!("exec {HOST} standby {}", "_".repeat(512)),
            shim_path: PathBuf::from(crate::expand_home("~/.local/bin/tailii-host")),
            ack_timeout: Duration::from_secs(5),
            home: None,
        }
    }
}

#[derive(PartialEq, Eq)]
struct Fingerprint {
    modified: SystemTime,
    size: u64,
    inode: u64,
}
fn fingerprint(path: &PathBuf) -> Option<Fingerprint> {
    let m = std::fs::metadata(path).ok()?;
    Some(Fingerprint {
        modified: m.modified().ok()?,
        size: m.len(),
        inode: m.ino(),
    })
}
struct Idle {
    child: Child,
    control: UnixStream,
    started_at: Instant,
}

type TakeReply = oneshot::Sender<Idle>;

struct Waiting {
    id: Id,
    // 受け渡しを依頼した子は JoinSet が完了するまで保持し、競合した終了も計上する。
    take: Option<oneshot::Sender<TakeReply>>,
    shim: Option<Fingerprint>,
}

fn spawn(
    options: &StandbyOptions,
    path: &str,
    waiters: &mut JoinSet<Option<bool>>,
) -> std::io::Result<Waiting> {
    let (parent, child_socket) = std::os::unix::net::UnixStream::pair()?;
    parent.set_nonblocking(true)?;
    let control = UnixStream::from_std(parent)?;
    // fd 3 は spawn の stdio 配置と衝突しない番号から複製する。
    let fd = unsafe { libc::fcntl(child_socket.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let control_fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
    let shim = fingerprint(&options.shim_path);
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(&options.command)
        .env("PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(home) = &options.home {
        command.env("HOME", home);
    }
    unsafe {
        command.pre_exec(move || {
            if libc::dup2(fd, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let started_at = Instant::now();
    let child = command.spawn()?;
    drop(control_fd);
    drop(child_socket);
    let (take, picked) = oneshot::channel();
    let id = waiters
        .spawn(wait_idle(
            Idle {
                child,
                control,
                started_at,
            },
            picked,
        ))
        .id();
    Ok(Waiting {
        id,
        take: Some(take),
        shim,
    })
}

fn peek_control(control: &UnixStream) -> io::Result<usize> {
    let mut byte = 0u8;
    // 終了や受け渡しと読み取り通知が競合するため、受信キューを直接確かめる。
    loop {
        // SAFETY: fd は control が所有し、受信バッファは 1 byte の書き込みが可能。
        let read = unsafe {
            libc::recv(
                control.as_raw_fd(),
                (&mut byte as *mut u8).cast(),
                1,
                libc::MSG_PEEK | libc::MSG_DONTWAIT,
            )
        };
        if read >= 0 {
            return Ok(read as usize);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

async fn reap_after_control_failure(child: &mut Child, allow_clean_exit: bool) -> bool {
    // stdin の EOF で終了を誘発せず、子の自然終了を待つ。
    let _stdin = child.stdin.take();
    if allow_clean_exit
        && matches!(timeout(CONTROL_EXIT_GRACE, child.wait()).await, Ok(Ok(status)) if status.success())
    {
        return true;
    }
    let _ = child.kill().await;
    false
}

// 待機中に見つかった終了や制御口の異常は、補充に使う成否を返す。
async fn wait_idle(mut idle: Idle, mut take: oneshot::Receiver<TakeReply>) -> Option<bool> {
    // wait は stdin を閉じるので、待機中は別に保持し、受け渡すときだけ戻す。
    let stdin = idle.child.stdin.take();
    let control = &idle.control;
    let reply = tokio::select! {
        biased;
        read = control.async_io(Interest::READABLE, || peek_control(control)) => {
            drop(take);
            // EOF のときだけ、子の正常な自然終了を短時間待つ。
            return Some(reap_after_control_failure(&mut idle.child, matches!(read, Ok(0))).await);
        }
        status = idle.child.wait() => {
            let clean = status.is_ok_and(|status| status.success()) && match peek_control(control) {
                Ok(read) => read == 0,
                Err(error) => error.kind() == io::ErrorKind::WouldBlock,
            };
            return Some(clean);
        }
        reply = &mut take => reply,
    };
    if let Ok(reply) = reply {
        idle.child.stdin = stdin;
        idle = reply.send(idle).err()?;
    }
    // プールの停止・世代交代や受け取り側のキャンセルでは、終了を待って回収する。
    let _ = idle.child.kill().await;
    None
}

enum Request {
    Take(TakeReply),
    Activated(Instant),
    EarlyExit,
}

struct Refill {
    next: Instant,
    backoff: Duration,
    last_failure: Option<Instant>,
}

impl Refill {
    fn new() -> Self {
        Self {
            next: Instant::now(),
            backoff: Duration::ZERO,
            last_failure: None,
        }
    }

    fn defer(&mut self) {
        self.next = self.next.max(Instant::now() + REFILL_DELAY);
    }

    fn failed(&mut self, reason: std::fmt::Arguments<'_>) {
        let backoff = retry_delay(self.backoff);
        if backoff != self.backoff {
            crate::log_line(&format!(
                "standby {reason}; retry in {}s",
                backoff.as_secs()
            ));
        }
        let now = Instant::now();
        self.backoff = backoff;
        self.last_failure = Some(now);
        self.next = now + backoff;
    }

    fn reset(&mut self) {
        self.backoff = Duration::ZERO;
        self.last_failure = None;
        self.next = Instant::now() + REFILL_DELAY;
    }

    fn activated(&mut self, started_at: Instant) {
        // 失敗前から残っていた子の ACK では、新しい起動が回復したとは判断しない。
        if self.last_failure.is_none_or(|failure| started_at > failure) {
            self.reset();
        }
    }
}

fn request_idle(
    idle: &mut Vec<Waiting>,
    shim_path: &PathBuf,
    refill: &mut Refill,
    mut reply: TakeReply,
) {
    if reply.is_closed() {
        return;
    }
    for entry in idle.iter_mut().rev() {
        let Some(take) = entry.take.take() else {
            continue;
        };
        let current = fingerprint(shim_path);
        if entry.shim != current {
            idle.clear();
            if current.is_some() {
                refill.reset();
            } else {
                refill.defer();
            }
            return;
        }
        if current.is_none() {
            // シムが見つからないままなら、子の終了を待って失敗を計上する。
            entry.take = Some(take);
            return;
        }
        refill.defer();
        match take.send(reply) {
            Ok(()) => return,
            Err(unsent) => reply = unsent,
        }
    }
}

#[derive(Clone)]
pub(crate) struct StandbyHandle {
    tx: mpsc::Sender<Request>,
    timeout: Duration,
}
/// この所有者を落とせば接続タスクの有無によらず待機中の子を回収する。
pub(crate) struct StandbyPool {
    pub handle: StandbyHandle,
    _stop: oneshot::Sender<()>,
}
impl StandbyPool {
    pub fn start(options: StandbyOptions, path: String) -> Self {
        let (tx, mut rx) = mpsc::channel::<Request>(16);
        let handle = StandbyHandle {
            tx,
            timeout: options.ack_timeout.min(Duration::from_secs(5)),
        };
        let (stop, mut stopped) = oneshot::channel();
        tokio::spawn(async move {
            let mut idle: Vec<Waiting> = Vec::new();
            let mut waiters = JoinSet::new();
            let target = options.count.min(4);
            let mut refill = Refill::new();
            loop {
                tokio::select! {
                    biased;
                    _ = &mut stopped => break,
                    Some(result) = waiters.join_next_with_id() => {
                        let (id, exit) = result.unwrap_or_else(|error| (error.id(), Some(false)));
                        if let Some(index) = idle.iter().position(|entry| entry.id == id) {
                            idle.swap_remove(index);
                            match exit {
                                Some(true) => refill.defer(),
                                // 有効化前の失敗は、生存時間によらずバックオフする。
                                Some(false) => refill.failed(format_args!("early exit")),
                                None => {}
                            }
                        }
                    }
                    _ = async {
                        if Instant::now() < refill.next {
                            sleep_until(refill.next).await;
                        }
                    }, if idle.len() < target => {
                        match spawn(&options, &path, &mut waiters) {
                            Ok(entry) => {
                                idle.push(entry);
                                refill.defer();
                            }
                            Err(e) => refill.failed(format_args!("spawn failed: {e}")),
                        }
                    }
                    request = rx.recv() => {
                        match request {
                            Some(Request::Take(reply)) => request_idle(&mut idle, &options.shim_path, &mut refill, reply),
                            Some(Request::Activated(started_at)) => refill.activated(started_at),
                            Some(Request::EarlyExit) => refill.failed(format_args!("early exit")),
                            None => break,
                        }
                    }
                }
            }
            // 接続側にハンドルが残っていても、待機中の子は停止・回収する。
            drop(rx);
            idle.clear();
            while waiters.join_next().await.is_some() {}
        });
        Self {
            handle,
            _stop: stop,
        }
    }
}
fn retry_delay(previous: Duration) -> Duration {
    if previous.is_zero() {
        Duration::from_secs(30)
    } else {
        (previous * 2).min(Duration::from_secs(600))
    }
}
impl StandbyHandle {
    pub async fn activate(&self, argv: Vec<String>) -> Option<Child> {
        let (reply, result) = oneshot::channel();
        self.tx.send(Request::Take(reply)).await.ok()?;
        let mut idle = result.await.ok()?;
        // まだクライアントの stdin は渡さない。制御 ACK を受けた場合だけ既存の配管へ進む。
        let mut bad_control = false;
        let accepted = timeout(self.timeout, async {
            let request = format!("{}\n", serde_json::json!({"activate": {"argv": argv}}));
            let written = loop {
                idle.control.writable().await.ok()?;
                // 受け渡し後も最初の送信直前まで、先行入力を拒否する。
                match peek_control(&idle.control) {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    Ok(0) => return None,
                    _ => {
                        bad_control = true;
                        return None;
                    }
                }
                match idle.control.try_write(request.as_bytes()) {
                    Ok(0) => return None,
                    Ok(written) => break written,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(_) => return None,
                }
            };
            idle.control
                .write_all(&request.as_bytes()[written..])
                .await
                .ok()?;
            let line = crate::read_control_line(&mut idle.control).await.ok()?;
            let value: serde_json::Value = serde_json::from_slice(&line).ok()?;
            (value.get("ok") == Some(&serde_json::Value::Bool(true))).then_some(())
        })
        .await;
        if matches!(accepted, Ok(Some(()))) {
            let _ = self.tx.send(Request::Activated(idle.started_at)).await;
            Some(idle.child)
        } else {
            crate::log_line("standby activation failed; falling back to exec");
            // 先行入力は終了コードによらず失敗。stale や EOF には自然終了の猶予を与える。
            if !reap_after_control_failure(&mut idle.child, !bad_control).await {
                let _ = self.tx.send(Request::EarlyExit).await;
            }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::time::sleep;

    const TEST_PATH: &str = "/usr/bin:/bin";

    struct TestHome(PathBuf);

    impl TestHome {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("standby-{:x}", rand::random::<u64>()));
            std::fs::create_dir(&path).unwrap();
            std::fs::write(path.join("shim"), "shim").unwrap();
            Self(path)
        }

        fn options(&self, command: &str) -> StandbyOptions {
            StandbyOptions {
                count: 1,
                command: command.into(),
                shim_path: self.0.join("shim"),
                ack_timeout: Duration::from_secs(1),
                home: Some(self.0.clone()),
            }
        }

        fn pids(&self) -> Vec<libc::pid_t> {
            std::fs::read_to_string(self.0.join("starts"))
                .unwrap_or_default()
                .lines()
                .filter_map(|line| line.parse().ok())
                .collect()
        }

        async fn started(&self, count: usize, limit: Duration) -> Vec<libc::pid_t> {
            timeout(limit, async {
                loop {
                    let pids = self.pids();
                    if pids.len() >= count {
                        return pids;
                    }
                    sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("standby did not start")
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn assert_reaped(pid: libc::pid_t) {
        timeout(Duration::from_secs(2), async {
            loop {
                if unsafe { libc::kill(pid, 0) } == -1 {
                    assert_eq!(
                        std::io::Error::last_os_error().raw_os_error(),
                        Some(libc::ESRCH)
                    );
                    break;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("standby did not exit and get reaped");
    }

    #[tokio::test]
    async fn idle_exit_is_reaped_and_replenished() {
        let home = TestHome::new();
        let options = home.options(
            r#"
            printf '%s\n' "$$" >> "$HOME/starts"
            if [ ! -f "$HOME/once" ]; then
                : > "$HOME/once"
                exec 3>&-
                exit 0
            fi
            IFS= read -r request <&3
            "#,
        );
        let pool = StandbyPool::start(options, TEST_PATH.into());
        let handle = pool.handle.clone();
        let pids = home.started(1, Duration::from_secs(5)).await;
        assert_reaped(pids[0]).await;

        let pids = home.started(2, Duration::from_secs(5)).await;
        assert_ne!(pids[0], pids[1]);
        drop(pool);
        assert_reaped(pids[1]).await;
        assert!(handle.activate(vec!["engine".into()]).await.is_none());
    }

    #[tokio::test]
    async fn closed_control_reaps_live_idle_child_without_take() {
        let home = TestHome::new();
        let options =
            home.options("printf '%s\\n' \"$$\" >> \"$HOME/starts\"; exec 3>&-; exec sleep 30");
        let mut waiters = JoinSet::new();
        let _idle = spawn(&options, TEST_PATH, &mut waiters).unwrap();
        let pids = home.started(1, Duration::from_secs(5)).await;
        let exit = timeout(Duration::from_secs(5), waiters.join_next()).await;
        assert_eq!(exit.unwrap().unwrap().unwrap(), Some(false));
        assert_reaped(pids[0]).await;
    }

    #[tokio::test]
    async fn unsolicited_control_data_reaps_live_idle_child() {
        let home = TestHome::new();
        let options = home.options(
            r#"printf '%s\n' "$$" >> "$HOME/starts"; printf '{"ok":true}\n' >&3; exec sleep 30"#,
        );
        let mut waiters = JoinSet::new();
        let _idle = spawn(&options, TEST_PATH, &mut waiters).unwrap();
        let pids = home.started(1, Duration::from_secs(2)).await;
        let exit = timeout(Duration::from_secs(2), waiters.join_next()).await;
        assert_eq!(exit.unwrap().unwrap().unwrap(), Some(false));
        assert_reaped(pids[0]).await;
    }

    #[tokio::test]
    async fn activation_rejects_ack_queued_during_handoff() {
        let (tx, mut rx) = mpsc::channel(2);
        let handle = StandbyHandle {
            tx,
            timeout: Duration::from_secs(1),
        };
        let (control, mut peer) = UnixStream::pair().unwrap();
        let respond = async {
            let Some(Request::Take(reply)) = rx.recv().await else {
                panic!("expected take request");
            };
            let mut child = Command::new("/bin/sh")
                .args(["-c", "exit 0"])
                .spawn()
                .unwrap();
            assert!(child.wait().await.unwrap().success());
            peer.write_all(b"{\"ok\":true}\n").await.unwrap();
            assert!(reply
                .send(Idle {
                    child,
                    control,
                    started_at: Instant::now(),
                })
                .is_ok());
            rx.recv().await
        };

        let (child, report) = timeout(Duration::from_secs(2), async {
            tokio::join!(handle.activate(vec!["engine".into()]), respond)
        })
        .await
        .unwrap();
        assert!(child.is_none());
        assert!(matches!(report, Some(Request::EarlyExit)));
    }

    #[tokio::test]
    async fn missing_shim_keeps_pending_failure() {
        let home = TestHome::new();
        let options = home.options("exit 7");
        std::fs::remove_file(&options.shim_path).unwrap();
        let mut waiters = JoinSet::new();
        let mut idle = vec![spawn(&options, TEST_PATH, &mut waiters).unwrap()];
        let mut refill = Refill::new();
        refill.failed(format_args!("early exit"));
        let retry_at = refill.next;
        let (reply, result) = oneshot::channel();

        request_idle(&mut idle, &options.shim_path, &mut refill, reply);

        assert!(result.await.is_err());
        assert_eq!(refill.next, retry_at);
        let (id, exit) = timeout(Duration::from_secs(5), waiters.join_next_with_id())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(idle[0].id, id);
        assert_eq!(exit, Some(false));
    }

    #[tokio::test]
    async fn removed_shim_reaps_idle_child_and_keeps_pending_failure() {
        let home = TestHome::new();
        let options = home.options(
            r#"
            printf '%s\n' "$$" >> "$HOME/starts"
            IFS= read -r request <&3
            "#,
        );
        let mut refill = Refill::new();
        refill.failed(format_args!("early exit"));
        let retry_at = refill.next;
        let mut waiters = JoinSet::new();
        let mut idle = vec![spawn(&options, TEST_PATH, &mut waiters).unwrap()];
        let pid = home.started(1, Duration::from_secs(2)).await[0];
        std::fs::remove_file(&options.shim_path).unwrap();
        let (reply, mut result) = oneshot::channel();

        request_idle(&mut idle, &options.shim_path, &mut refill, reply);

        assert!(matches!(
            result.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert_eq!(refill.next, retry_at);
        assert!(idle.is_empty());
        assert_reaped(pid).await;
    }

    #[test]
    fn activation_resets_backoff_only_after_new_spawn() {
        let mut refill = Refill::new();
        let old_child = Instant::now();
        refill.failed(format_args!("early exit"));
        let retry_at = refill.next;

        refill.activated(old_child);
        assert_eq!(refill.next, retry_at);
        assert_eq!(refill.backoff, Duration::from_secs(30));

        // バックオフを満了して起動できた子の ACK を模擬する。
        refill.activated(retry_at);
        assert!(refill.backoff.is_zero());
        assert!(refill.last_failure.is_none());
    }

    #[tokio::test]
    async fn changed_shim_retires_idle_child() {
        let home = TestHome::new();
        let options = home.options(
            r#"
            printf '%s\n' "$$" >> "$HOME/starts"
            IFS= read -r request <&3 && printf '{"ok":true}\n' >&3
            "#,
        );
        let shim = options.shim_path.clone();
        let pool = StandbyPool::start(options, TEST_PATH.into());
        let pids = home.started(1, Duration::from_secs(2)).await;
        std::fs::write(shim, "new shim").unwrap();
        assert!(pool.handle.activate(vec!["engine".into()]).await.is_none());
        assert_reaped(pids[0]).await;

        home.started(2, Duration::from_secs(5)).await;
        let mut fresh = pool.handle.activate(vec!["engine".into()]).await.unwrap();
        assert!(fresh.wait().await.unwrap().success());
    }

    #[tokio::test]
    async fn initial_take_preserves_stdin() {
        let home = TestHome::new();
        let options = home.options(
            r#"
            IFS= read -r request <&3 && printf '{"ok":true}\n' >&3 &&
            IFS= read -r input && printf '%s\n' "$input"
            "#,
        );
        let pool = StandbyPool::start(options, TEST_PATH.into());
        timeout(Duration::from_secs(5), async {
            let mut child = pool.handle.activate(vec!["engine".into()]).await.unwrap();
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(b"payload\n").await.unwrap();
            drop(stdin);
            let mut out = Vec::new();
            child
                .stdout
                .take()
                .unwrap()
                .read_to_end(&mut out)
                .await
                .unwrap();
            assert_eq!(out, b"payload\n");
            assert!(child.wait().await.unwrap().success());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn exited_child_wins_over_queued_take() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 7"])
            .spawn()
            .unwrap();
        assert_eq!(child.wait().await.unwrap().code(), Some(7));
        let (control, _peer) = tokio::net::UnixStream::pair().unwrap();
        let (take, picked) = oneshot::channel();
        let (reply, received) = oneshot::channel();
        assert!(take.send(reply).is_ok());

        assert_eq!(
            wait_idle(
                Idle {
                    child,
                    control,
                    started_at: Instant::now(),
                },
                picked,
            )
            .await,
            Some(false)
        );
        assert!(received.await.is_err());
    }

    #[tokio::test]
    async fn concurrent_child_exits_are_all_reported() {
        let home = TestHome::new();
        let options = home.options("exit 0");
        let mut waiters = JoinSet::new();
        let idle: Vec<_> = (0..4)
            .map(|_| spawn(&options, TEST_PATH, &mut waiters).unwrap())
            .collect();

        timeout(Duration::from_secs(2), async {
            for _ in &idle {
                assert_eq!(waiters.join_next().await.unwrap().unwrap(), Some(true));
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn exact_commands_only() {
        for sub in [
            "engine",
            "serve --session a._-9",
            "serve --session x --client-id 01234567-89ab-cdef-0123-456789abcdef",
        ] {
            let plain = format!("{HOST} {sub}");
            let fallback = format!("{plain}; s=$?; if [ $s -eq 126 ] || [ $s -eq 127 ]; then exec {HOST}.prev {sub}; fi; exit $s");
            assert!(parse_command(&plain).is_some());
            assert_eq!(parse_command(&plain), parse_command(&fallback));
            for bad in [
                format!("{plain};"),
                format!("{plain} "),
                format!("{fallback}; echo oops"),
                fallback.replace(".prev", ".other"),
                fallback.replace("exit $s", "exit 0"),
            ] {
                assert!(parse_command(&bad).is_none(), "{bad}");
            }
        }
        for bad in ["/tmp/tailii-host engine", "~/.local/bin/tailii-host engine$(id)", "~/.local/bin/tailii-host serve --session $(id)", "~/.local/bin/tailii-host serve --session a;b", "~/.local/bin/tailii-host serve --session", "~/.local/bin/tailii-host hub", "~/.local/bin/tailii-host  engine", "~/.local/bin/tailii-host engine\n", "~/.local/bin/tailii-host serve --session x --client-id A1234567-89ab-cdef-0123-456789abcdef"] { assert!(parse_command(bad).is_none(), "{bad}"); }
        assert!(parse_command(&format!("{HOST} serve --session {}", "a".repeat(129))).is_none());
    }
    #[test]
    fn bounds_and_backoff() {
        assert_eq!(
            [
                None,
                Some("-1"),
                Some("0"),
                Some("4"),
                Some("99"),
                Some("bad")
            ]
            .map(standby_count),
            [2, 0, 0, 4, 4, 2]
        );
        let mut delay = Duration::ZERO;
        for expected in [30, 60, 120, 240, 480, 600, 600] {
            delay = retry_delay(delay);
            assert_eq!(delay.as_secs(), expected);
        }
    }

    #[test]
    fn normal_refill_preserves_failure_backoff() {
        let mut refill = Refill::new();
        for seconds in [30, 60, 120] {
            refill.failed(format_args!("early exit"));
            assert_eq!(refill.backoff, Duration::from_secs(seconds));
            assert_eq!(refill.next, refill.last_failure.unwrap() + refill.backoff);
        }
        let retry_at = refill.next;
        refill.defer();
        assert_eq!(refill.next, retry_at);
        assert_eq!(refill.backoff, Duration::from_secs(120));
    }
}
