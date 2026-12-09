//! The connection to the local `knowd`.
//!
//! `knowd` stays the only component that reads or writes the database and decides policy; this
//! is the one place `know-link` talks to it. For now it keeps a WebSocket open, reports whether
//! `knowd` is there, and can carry requests and receive pushes in the daemon's wire protocol.
//! It does not send `hello`: what the link endpoint is to `knowd` is settled with peer policy.

use std::{collections::HashMap, time::Duration};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
	net::TcpStream,
	sync::{broadcast, mpsc, oneshot, watch},
	time::{Instant, MissedTickBehavior, interval, sleep, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{debug, info, warn};
use url::Url;

use crate::frame::{Frame, Push, Request};

pub const DEFAULT_URL: &str = "ws://127.0.0.1:7575/ws";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const RECONNECT_MIN: Duration = Duration::from_millis(500);
const RECONNECT_MAX: Duration = Duration::from_secs(30);
const KEEPALIVE: Duration = Duration::from_secs(20);
/// Two keepalives unanswered.
const SILENCE_LIMIT: Duration = Duration::from_secs(45);
const PUSH_BUFFER: usize = 256;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum KnowdState {
	Connecting,
	Connected,
	Disconnected { error: String },
}

impl std::fmt::Display for KnowdState {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::Connecting => f.write_str("connecting"),
			Self::Connected => f.write_str("connected"),
			Self::Disconnected { error } => write!(f, "not connected ({error})"),
		}
	}
}

#[derive(Debug, PartialEq, thiserror::Error)]
pub enum KnowdError {
	#[error("knowd is {0}")]
	NotConnected(KnowdState),
	#[error("knowd refused the request: {0}")]
	Refused(String),
	#[error("the connection to knowd was lost before it answered")]
	Lost,
	#[error("knowd did not answer within {0}s")]
	Timeout(u64),
}

struct Pending {
	req: Request,
	reply: oneshot::Sender<Result<Value, KnowdError>>,
}

#[derive(Debug, Clone)]
pub struct Knowd {
	url: String,
	state: watch::Receiver<KnowdState>,
	requests: mpsc::Sender<Pending>,
	pushes: broadcast::Sender<Push>,
}

impl Knowd {
	/// Starts keeping a connection to the `knowd` at `url`, until `cancel`.
	pub fn connect(url: &str, tasks: &TaskTracker, cancel: CancellationToken) -> Result<Self> {
		let parsed = Url::parse(url).with_context(|| format!("`{url}` is not a URL; expected something like {DEFAULT_URL}"))?;
		if parsed.scheme() != "ws" {
			bail!("knowd is reached over ws:// on this machine; `{url}` uses {}://", parsed.scheme());
		}
		let (state_tx, state) = watch::channel(KnowdState::Connecting);
		let (requests, requests_rx) = mpsc::channel(64);
		let pushes = broadcast::channel(PUSH_BUFFER).0;
		tasks.spawn(run(url.to_owned(), state_tx, requests_rx, pushes.clone(), cancel));
		Ok(Self {
			url: url.to_owned(),
			state,
			requests,
			pushes,
		})
	}

	pub fn url(&self) -> &str {
		&self.url
	}

	pub fn state(&self) -> KnowdState {
		self.state.borrow().clone()
	}

	/// For waiting on a change of state.
	pub fn watch(&self) -> watch::Receiver<KnowdState> {
		self.state.clone()
	}

	/// Pushes `knowd` sends on this connection, from now on.
	pub fn pushes(&self) -> broadcast::Receiver<Push> {
		self.pushes.subscribe()
	}

	/// Sends one request and waits for its result. Fails at once while `knowd` is away.
	pub async fn request(&self, req: Request) -> Result<Value, KnowdError> {
		let state = self.state();
		if state != KnowdState::Connected {
			return Err(KnowdError::NotConnected(state));
		}
		let (reply, answer) = oneshot::channel();
		self.requests.send(Pending { req, reply }).await.map_err(|_| KnowdError::Lost)?;
		match timeout(REQUEST_TIMEOUT, answer).await {
			Ok(Ok(result)) => result,
			Ok(Err(_)) => Err(KnowdError::Lost),
			Err(_) => Err(KnowdError::Timeout(REQUEST_TIMEOUT.as_secs())),
		}
	}
}

enum Ended {
	Shutdown,
	Lost(String),
}

async fn run(
	url: String,
	state: watch::Sender<KnowdState>,
	mut requests: mpsc::Receiver<Pending>,
	pushes: broadcast::Sender<Push>,
	cancel: CancellationToken,
) {
	let mut backoff = RECONNECT_MIN;
	loop {
		let attempt = tokio::select! {
			() = cancel.cancelled() => return,
			attempt = timeout(CONNECT_TIMEOUT, connect_async(url.as_str())) => attempt,
		};
		let error = match attempt {
			Ok(Ok((socket, _))) => {
				info!(%url, "connected to knowd");
				state.send_replace(KnowdState::Connected);
				backoff = RECONNECT_MIN;
				match session(socket, &mut requests, &pushes, &cancel).await {
					Ended::Shutdown => return,
					Ended::Lost(error) => error,
				}
			}
			Ok(Err(err)) => err.to_string(),
			Err(_) => format!("no answer within {}s", CONNECT_TIMEOUT.as_secs()),
		};

		// Said once per outage; the retries that follow are routine.
		if matches!(*state.borrow(), KnowdState::Disconnected { .. }) {
			debug!(%url, %error, "knowd is still unreachable");
		} else {
			warn!(%url, %error, "knowd is unreachable; retrying until it is back");
		}
		state.send_replace(KnowdState::Disconnected { error });

		let retry = sleep(backoff);
		tokio::pin!(retry);
		loop {
			tokio::select! {
				() = cancel.cancelled() => return,
				() = &mut retry => break,
				Some(pending) = requests.recv() => {
					let _ = pending.reply.send(Err(KnowdError::NotConnected(state.borrow().clone())));
				}
			}
		}
		backoff = (backoff * 2).min(RECONNECT_MAX);
	}
}

/// Runs one connection until it ends.
async fn session(
	socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
	requests: &mut mpsc::Receiver<Pending>,
	pushes: &broadcast::Sender<Push>,
	cancel: &CancellationToken,
) -> Ended {
	let (mut sink, mut stream) = socket.split();
	// Dropped with the session, which tells every waiting caller the connection was lost.
	let mut waiting: HashMap<u64, oneshot::Sender<Result<Value, KnowdError>>> = HashMap::new();
	let mut next_id = 1u64;
	let mut last_heard = Instant::now();
	let mut keepalive = interval(KEEPALIVE);
	keepalive.set_missed_tick_behavior(MissedTickBehavior::Delay);

	loop {
		tokio::select! {
			() = cancel.cancelled() => {
				let _ = sink.send(Message::Close(None)).await;
				return Ended::Shutdown;
			}
			message = stream.next() => {
				let text = match message {
					None | Some(Ok(Message::Close(_))) => return Ended::Lost("knowd closed the connection".into()),
					Some(Err(err)) => return Ended::Lost(err.to_string()),
					Some(Ok(Message::Text(text))) => Some(text),
					Some(Ok(_)) => None,
				};
				last_heard = Instant::now();
				if let Some(text) = text {
					receive(text.as_str(), &mut waiting, pushes);
				}
			}
			Some(pending) = requests.recv() => {
				let id = next_id;
				next_id += 1;
				let frame = Frame::Request { id, req: pending.req };
				if let Err(err) = sink.send(Message::text(frame.to_value().to_string())).await {
					let _ = pending.reply.send(Err(KnowdError::Lost));
					return Ended::Lost(err.to_string());
				}
				waiting.insert(id, pending.reply);
			}
			_ = keepalive.tick() => {
				if last_heard.elapsed() > SILENCE_LIMIT {
					return Ended::Lost(format!("knowd has been silent for {}s", SILENCE_LIMIT.as_secs()));
				}
				if let Err(err) = sink.send(Message::Ping(Default::default())).await {
					return Ended::Lost(err.to_string());
				}
			}
		}
	}
}

fn receive(text: &str, waiting: &mut HashMap<u64, oneshot::Sender<Result<Value, KnowdError>>>, pushes: &broadcast::Sender<Push>) {
	let frame = serde_json::from_str(text)
		.map_err(crate::frame::FrameError::from)
		.and_then(Frame::from_value);
	match frame {
		Ok(Frame::Response { id, result }) => match waiting.remove(&id) {
			// The caller may have stopped waiting; its answer is then nobody's.
			Some(reply) => {
				let _ = reply.send(result.map_err(|error| KnowdError::Refused(error.message)));
			}
			None => debug!(id, "knowd answered a request nobody is waiting for"),
		},
		Ok(Frame::Push(push)) => {
			debug!(kind = push.kind(), "push from knowd");
			let _ = pushes.send(push);
		}
		Ok(Frame::Request { .. }) => debug!("knowd sent a request; it has none to make of this client"),
		Err(err) => debug!(%err, "knowd sent a frame this client cannot read"),
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;
	use tokio::net::TcpListener;
	use tokio_tungstenite::accept_async;

	use super::*;

	/// A stand-in `knowd`: answers `echo` with its parameters, refuses everything else as the
	/// daemon refuses a request before `hello`, pushes on `poke`, and hangs up on `drop`.
	async fn serve_one(listener: &TcpListener) {
		let (stream, _) = listener.accept().await.unwrap();
		let mut socket = accept_async(stream).await.unwrap();
		while let Some(Ok(message)) = socket.next().await {
			let Message::Text(text) = message else { continue };
			let frame: Value = serde_json::from_str(text.as_str()).unwrap();
			let (id, req) = (frame["id"].clone(), frame["req"].clone());
			let reply = match req["op"].as_str().unwrap() {
				"echo" => json!({ "id": id, "ok": true, "result": req }),
				"poke" => {
					socket
						.send(Message::text(json!({ "push": "message", "text": "hi" }).to_string()))
						.await
						.unwrap();
					json!({ "id": id, "ok": true, "result": null })
				}
				"drop" => return,
				_ => json!({ "id": id, "ok": false, "error": "send hello first" }),
			};
			socket.send(Message::text(reply.to_string())).await.unwrap();
		}
	}

	async fn start() -> (TcpListener, Knowd, CancellationToken, TaskTracker) {
		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let url = format!("ws://{}/ws", listener.local_addr().unwrap());
		let (tasks, cancel) = (TaskTracker::new(), CancellationToken::new());
		let knowd = Knowd::connect(&url, &tasks, cancel.clone()).unwrap();
		(listener, knowd, cancel, tasks)
	}

	async fn wait_for(knowd: &Knowd, wanted: impl Fn(&KnowdState) -> bool) {
		timeout(Duration::from_secs(10), knowd.watch().wait_for(wanted))
			.await
			.expect("state in time")
			.unwrap();
	}

	#[tokio::test]
	async fn requests_are_matched_to_responses_and_pushes_are_delivered() {
		let (listener, knowd, cancel, tasks) = start().await;
		let server = tokio::spawn(async move { serve_one(&listener).await });
		wait_for(&knowd, |state| *state == KnowdState::Connected).await;
		let mut pushes = knowd.pushes();

		let (a, b) = tokio::join!(
			knowd.request(Request::new("echo", json!({ "n": 1 })).unwrap()),
			knowd.request(Request::new("echo", json!({ "n": 2 })).unwrap()),
		);
		assert_eq!(a.unwrap(), json!({ "op": "echo", "n": 1 }));
		assert_eq!(b.unwrap(), json!({ "op": "echo", "n": 2 }));

		let refused = knowd.request(Request::new("entry.query", ()).unwrap()).await;
		assert_eq!(refused, Err(KnowdError::Refused("send hello first".into())));

		knowd.request(Request::new("poke", ()).unwrap()).await.unwrap();
		let push = timeout(Duration::from_secs(5), pushes.recv()).await.unwrap().unwrap();
		assert_eq!(push.kind(), "message");
		assert_eq!(push.into_value()["text"], "hi");

		cancel.cancel();
		tasks.close();
		timeout(Duration::from_secs(5), tasks.wait())
			.await
			.expect("the connection task stops on cancel");
		timeout(Duration::from_secs(5), server)
			.await
			.expect("the server sees the close")
			.unwrap();
	}

	#[tokio::test]
	async fn reconnects_after_knowd_goes_away() {
		let (listener, knowd, cancel, _tasks) = start().await;
		let server = tokio::spawn(async move {
			serve_one(&listener).await;
			serve_one(&listener).await;
		});
		wait_for(&knowd, |state| *state == KnowdState::Connected).await;

		let lost = knowd.request(Request::new("drop", ()).unwrap()).await;
		assert_eq!(lost, Err(KnowdError::Lost));
		wait_for(&knowd, |state| matches!(state, KnowdState::Disconnected { .. })).await;
		let away = knowd.request(Request::new("echo", ()).unwrap()).await;
		assert!(
			matches!(away, Err(KnowdError::NotConnected(KnowdState::Disconnected { .. }))),
			"{away:?}"
		);

		wait_for(&knowd, |state| *state == KnowdState::Connected).await;
		assert_eq!(
			knowd.request(Request::new("echo", ()).unwrap()).await.unwrap(),
			json!({ "op": "echo" })
		);
		cancel.cancel();
		server.abort();
	}

	#[tokio::test]
	async fn reports_an_unreachable_knowd_and_refuses_other_schemes() {
		let (listener, knowd, cancel, _tasks) = start().await;
		drop(listener);
		wait_for(&knowd, |state| matches!(state, KnowdState::Disconnected { .. })).await;
		assert!(knowd.state().to_string().starts_with("not connected ("));
		cancel.cancel();

		let tasks = TaskTracker::new();
		let err = Knowd::connect("wss://example.org/ws", &tasks, CancellationToken::new()).unwrap_err();
		assert!(err.to_string().contains("ws://"), "{err}");
		assert!(Knowd::connect("127.0.0.1:7575", &tasks, CancellationToken::new()).is_err());
	}
}
