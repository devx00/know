//! `know-link run`: the link endpoint, its attachment to `knowd`, and the control socket, for
//! as long as the process lives.

use std::{
	fs,
	io::Write,
	os::unix::fs::{OpenOptionsExt, PermissionsExt},
	sync::Arc,
	time::Duration,
};

use anyhow::{Context, Result, bail};
use serde_json::Value;
use tokio::{
	net::{UnixListener, UnixStream},
	time::{sleep, timeout},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{debug, info, warn};

use crate::{
	control::{self, DaemonStatus, KnowdStatus, MAX_CONTROL_FRAME, SOCKET_FILE},
	frame::{ErrorBody, Frame, Request, read_frame, write_frame},
	knowd::Knowd,
	net::{NetConfig, RelayUse},
	node::{Link, LinkError},
	proto::code,
	state::{KNOWD_SECRET_FILE, StateDir},
};

const RUN_LOCK_FILE: &str = "run.lock";
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct Options {
	pub net: NetConfig,
	/// The `knowd` to attach to: `ws://<host>:<port>/link`.
	pub knowd: String,
}

struct Daemon {
	link: Link,
	knowd: Knowd,
}

/// Runs until `shutdown` is cancelled, then closes connections and returns.
pub async fn run(state: &StateDir, options: Options, shutdown: CancellationToken) -> Result<()> {
	let _running = lock_for_run(state)?;
	let tasks = TaskTracker::new();
	// Cancelled on every way out, so nothing started here outlives a failed start.
	let stop = CancellationToken::new();
	let _stop_on_exit = stop.clone().drop_guard();

	let secret_file = state.path(KNOWD_SECRET_FILE);
	let (knowd, attachment) = Knowd::new(&options.knowd, state.knowd_secret()?, secret_file.clone())?;
	let link = Link::start(state, options.net, knowd.clone()).await?;
	let listener = bind_control(state)?;
	let daemon = Arc::new(Daemon { link: link.clone(), knowd });

	let status = link.status();
	info!(
		id = %status.id,
		name = %status.name,
		home = %state.root().display(),
		listening = ?status.bound,
		reach = %status.exposure.summary(),
		local_discovery = ?status.exposure.local_discovery.mdns,
		hints = ?status.hints,
		knowd = %options.knowd,
		knowd_secret = %secret_file.display(),
		"know-link is running"
	);
	tasks.spawn(attachment.run(Arc::new(link.clone()), tasks.clone(), stop.clone()));
	if status.exposure.relay != RelayUse::Off {
		tasks.spawn(announce_online(link.clone(), stop.clone()));
	}
	tokio::select! {
		() = shutdown.cancelled() => {}
		() = serve_control(listener, daemon, &tasks, &stop) => {}
	}

	info!("shutting down");
	let _ = fs::remove_file(state.path(SOCKET_FILE));
	// Peers first, while knowd is still attached: what they had in flight is closed on them
	// as lost, not answered in knowd's place.
	link.shutdown().await;
	stop.cancel();
	tasks.close();
	if timeout(SHUTDOWN_TIMEOUT, tasks.wait()).await.is_err() {
		warn!("some tasks did not stop in time");
	}
	info!("stopped");
	Ok(())
}

/// One endpoint per state directory. The lock goes with the process, however it ends.
fn lock_for_run(state: &StateDir) -> Result<fs::File> {
	let path = state.path(RUN_LOCK_FILE);
	let mut file = fs::OpenOptions::new()
		.read(true)
		.write(true)
		.create(true)
		.truncate(false)
		.mode(0o600)
		.open(&path)
		.with_context(|| format!("cannot open {}", path.display()))?;
	match file.try_lock() {
		Ok(()) => {}
		Err(fs::TryLockError::WouldBlock) => {
			let holder = fs::read_to_string(&path).unwrap_or_default();
			bail!(
				"know-link is already running for {} (pid {}); stop it first, or use another --home",
				state.root().display(),
				holder.trim()
			);
		}
		Err(fs::TryLockError::Error(err)) => return Err(err).with_context(|| format!("cannot lock {}", path.display())),
	}
	file.set_len(0)?;
	writeln!(file, "{}", std::process::id())?;
	Ok(file)
}

fn bind_control(state: &StateDir) -> Result<UnixListener> {
	let path = state.path(SOCKET_FILE);
	// Holding the run lock, any socket file here is a dead endpoint's.
	match fs::remove_file(&path) {
		Ok(()) => {}
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
		Err(err) => return Err(err).with_context(|| format!("cannot remove the stale socket {}", path.display())),
	}
	let listener = UnixListener::bind(&path).with_context(|| {
		format!(
			"cannot listen on {} (a socket path may be about 100 bytes at most; this one is {}): choose a shorter --home",
			path.display(),
			path.as_os_str().len()
		)
	})?;
	fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
	Ok(listener)
}

async fn announce_online(link: Link, stop: CancellationToken) {
	tokio::select! {
		() = stop.cancelled() => {}
		() = link.online() => {
			let status = link.status();
			info!(relays = ?status.relays, hints = ?status.hints, "connected to a relay: reachable through it from anywhere");
		}
	}
}

async fn serve_control(listener: UnixListener, daemon: Arc<Daemon>, tasks: &TaskTracker, stop: &CancellationToken) {
	loop {
		let accepted = tokio::select! {
			() = stop.cancelled() => return,
			accepted = listener.accept() => accepted,
		};
		match accepted {
			Ok((stream, _)) => {
				let (daemon, stop) = (daemon.clone(), stop.clone());
				tasks.spawn(async move {
					tokio::select! {
						() = stop.cancelled() => {}
						() = serve_client(daemon, stream) => {}
					}
				});
			}
			Err(err) => {
				warn!(%err, "cannot accept a control connection");
				sleep(Duration::from_millis(200)).await;
			}
		}
	}
}

async fn serve_client(daemon: Arc<Daemon>, mut stream: UnixStream) {
	loop {
		let (id, req) = match read_frame(&mut stream, MAX_CONTROL_FRAME).await {
			Ok(Some(Frame::Request { id, req })) => (id, req),
			Ok(None) => return,
			Ok(Some(_)) => return debug!("a control client sent something other than a request"),
			Err(err) => return debug!(%err, "a control client sent an unreadable frame"),
		};
		let result = daemon.answer(&req).await;
		debug!(op = req.op(), ok = result.is_ok(), "control request");
		if let Err(err) = write_frame(&mut stream, &Frame::Response { id, result }).await {
			return debug!(%err, "a control client went away before its answer");
		}
	}
}

impl Daemon {
	async fn answer(&self, req: &Request) -> Result<Value, ErrorBody> {
		match req.op() {
			control::op::STATUS => encode(DaemonStatus {
				pid: std::process::id(),
				link: self.link.status(),
				knowd: KnowdStatus {
					url: self.knowd.url().to_owned(),
					state: self.knowd.state(),
				},
			}),
			control::op::PING => {
				let params: control::PingParams = decode(req)?;
				encode(self.link.ping(&params.peer).await.map_err(|err| link_error(&err))?)
			}
			control::op::INSTANCE_CHANGED => {
				self.link.described_changed();
				Ok(Value::Null)
			}
			other => Err(ErrorBody::new(
				code::UNSUPPORTED,
				format!("this know-link does not know `{other}`; is it an older version?"),
			)),
		}
	}
}

fn decode<T: serde::de::DeserializeOwned>(req: &Request) -> Result<T, ErrorBody> {
	req.params()
		.map_err(|err| ErrorBody::new(code::BAD_REQUEST, format!("{}: {err}", req.op())))
}

fn encode(value: impl serde::Serialize) -> Result<Value, ErrorBody> {
	serde_json::to_value(value).map_err(|err| ErrorBody::new(code::INTERNAL, err.to_string()))
}

/// The person at the other end of the control socket owns this instance: they get the whole
/// error.
fn link_error(err: &LinkError) -> ErrorBody {
	ErrorBody::new(err.code(), err.to_string())
}
