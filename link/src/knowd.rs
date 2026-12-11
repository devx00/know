//! The attachment to the local `knowd`.
//!
//! `knowd` decides everything: who is a peer, what a peer may do, what is said. This endpoint
//! carries. The two talk over one WebSocket (`ws://<knowd>/link`) on which both send requests:
//! this side hands over what other instances ask (`link.request`), says what it is
//! (`link.hello`, `link.update`) and what it hears on the local network (`link.seen`,
//! `link.gone`); `knowd` has requests carried to other instances (`link.send`), pushes its peer
//! list (`link.peers`) and says what to do on the local network (`link.discovery`). The
//! contract is in `docs/collaboration.md`, "knowd ↔ know-link".
//!
//! The module knows the socket and the order of things on it. What the frames mean to the
//! endpoint is behind [`Handler`].

use std::{collections::HashMap, future::Future, path::PathBuf, pin::Pin, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use futures_util::{Sink, SinkExt, StreamExt};
use iroh::EndpointId;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
	net::TcpStream,
	sync::{Notify, mpsc, oneshot, watch},
	time::{Instant, MissedTickBehavior, interval, sleep, timeout},
};
use tokio_tungstenite::{
	MaybeTlsStream, WebSocketStream, connect_async,
	tungstenite::{self, Message},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{debug, error, info, warn};
use url::Url;

use crate::{
	frame::{ErrorBody, Frame, FrameError, Push, Request},
	proto::{Alpn, Described, Discovery, KNOWD_VERSION, LinkPeer, Origin, Seen, code, op, push},
};

pub const DEFAULT_URL: &str = "ws://127.0.0.1:7575/link";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// How long `knowd` has to answer what another instance asked.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
const RECONNECT_MIN: Duration = Duration::from_millis(500);
const RECONNECT_MAX: Duration = Duration::from_secs(30);
const KEEPALIVE: Duration = Duration::from_secs(20);
/// Two keepalives unanswered.
const SILENCE_LIMIT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum KnowdState {
	Connecting,
	/// `knowd` took `link.hello`.
	Attached,
	Disconnected {
		error: String,
	},
	/// `knowd` is there and turned `link.hello` down.
	Refused {
		code: Option<String>,
		error: String,
	},
}

impl std::fmt::Display for KnowdState {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::Connecting => f.write_str("connecting"),
			Self::Attached => f.write_str("attached"),
			Self::Disconnected { error } => write!(f, "not connected ({error})"),
			Self::Refused { code, error } => write!(f, "refused ({}: {error})", code.as_deref().unwrap_or("no code")),
		}
	}
}

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// The endpoint, as the attachment needs it.
pub trait Handler: Send + Sync + 'static {
	/// What to tell `knowd` about this endpoint, now.
	fn describe(&self) -> Described;

	/// `knowd`'s peer list, whole: when attaching and whenever it changed. Called in the order
	/// the frames arrive and before the next one is read, so that a list `knowd` sends ahead of
	/// an answer is in force by the time the answer travels on.
	fn peers(&self, peers: Vec<LinkPeer>);

	/// The peers there is a connection to, for `knowd` to be told after it attached: it starts
	/// from none.
	fn connected(&self) -> Vec<EndpointId>;

	/// What `knowd` wants done on the local network from now on, as it says when attaching.
	fn discovery(&self, asked: Discovery);

	/// The endpoints seen on the local network, for `knowd` to be told after it attached: it
	/// starts from none.
	fn seen(&self) -> Vec<Seen>;

	/// Carries out a request of `knowd`'s (`link.send`, `link.discovery`). Many run at once;
	/// what must take effect in the order asked is done before this returns.
	fn command(&self, req: Request) -> BoxFuture<Result<Value, ErrorBody>>;
}

/// Why `knowd` did not answer.
#[derive(Debug, thiserror::Error)]
enum Unanswered {
	#[error("knowd is {0}")]
	NotAttached(KnowdState),
	#[error("the connection to knowd was lost before it answered")]
	Lost,
	#[error("knowd did not answer within {}s", ANSWER_TIMEOUT.as_secs())]
	Timeout,
}

type Reply = oneshot::Sender<Result<Value, ErrorBody>>;

struct Pending {
	req: Request,
	reply: Reply,
}

/// The endpoint's handle on the attachment.
#[derive(Debug, Clone)]
pub struct Knowd {
	url: Arc<str>,
	state: watch::Receiver<KnowdState>,
	requests: mpsc::Sender<Pending>,
	pushes: mpsc::UnboundedSender<Push>,
	described: Arc<Notify>,
}

/// Keeps the attachment up; see [`Driver::run`].
pub struct Driver {
	url: Arc<str>,
	secret: String,
	secret_file: PathBuf,
	state: watch::Sender<KnowdState>,
	requests: mpsc::Receiver<Pending>,
	pushes: mpsc::UnboundedReceiver<Push>,
	described: Arc<Notify>,
}

impl Knowd {
	/// `secret` is what `link.hello` carries; `secret_file` is where `knowd` is meant to read
	/// the same, named when it does not agree.
	pub fn new(url: &str, secret: String, secret_file: PathBuf) -> Result<(Self, Driver)> {
		let parsed = Url::parse(url).with_context(|| format!("`{url}` is not a URL; expected something like {DEFAULT_URL}"))?;
		if parsed.scheme() != "ws" {
			bail!("knowd is reached over ws:// on this machine; `{url}` uses {}://", parsed.scheme());
		}
		let url: Arc<str> = url.into();
		let (state_tx, state) = watch::channel(KnowdState::Connecting);
		let (requests, requests_rx) = mpsc::channel(256);
		let (pushes, pushes_rx) = mpsc::unbounded_channel();
		let described = Arc::new(Notify::new());
		let driver = Driver {
			url: url.clone(),
			secret,
			secret_file,
			state: state_tx,
			requests: requests_rx,
			pushes: pushes_rx,
			described: described.clone(),
		};
		Ok((
			Self {
				url,
				state,
				requests,
				pushes,
				described,
			},
			driver,
		))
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

	/// Hands `knowd` a request another instance sent (`link.request`) and returns what it
	/// answers, which is the answer for that instance. `from` must be the id the connection
	/// authenticated. `origin` says what the connection it came over is, which is what knowd
	/// cannot see for itself; it is left out when there is nothing to say. When `knowd` gives no
	/// answer the instance is told `internal`, and no more.
	pub async fn forward(&self, from: EndpointId, alpn: Alpn, req: Request, origin: Option<Origin>) -> Result<Value, ErrorBody> {
		let mut carried = json!({ "from": from, "alpn": alpn, "req": req.into_value() });
		if let Some(origin) = origin {
			carried["origin"] = json!({ "direct": origin.direct, "local": origin.local });
		}
		let unanswered = match self.ask(Request::new(op::REQUEST, carried).map_err(internal)?).await {
			Ok(answer) => return answer,
			Err(unanswered) => unanswered,
		};
		warn!(from = %from.fmt_short(), reason = %unanswered, "a request from another instance went unanswered");
		Err(ErrorBody::new(code::INTERNAL, "the instance cannot answer right now"))
	}

	/// Tells `knowd` that a connection to a peer came up or went away (`link.peer`). Not kept
	/// for a `knowd` that is away: it is told what is connected when it attaches.
	pub fn peer(&self, peer: EndpointId, connected: bool) {
		if let Ok(push) = Push::new(push::PEER, json!({ "peer": peer, "connected": connected })) {
			let _ = self.pushes.send(push);
		}
	}

	/// Tells `knowd` of an endpoint on the local network (`link.seen`). Like `link.peer`, not
	/// kept for a `knowd` that is away.
	pub fn seen(&self, seen: &Seen) {
		if let Ok(push) = seen_push(seen) {
			let _ = self.pushes.send(push);
		}
	}

	/// Tells `knowd` that an endpoint it was told of no longer answers (`link.gone`).
	pub fn gone(&self, id: EndpointId) {
		if let Ok(push) = Push::new(push::GONE, json!({ "via": "mdns", "id": id })) {
			let _ = self.pushes.send(push);
		}
	}

	/// What [`Handler::describe`] returns has changed: `knowd` is told the difference.
	pub fn described_changed(&self) {
		self.described.notify_one();
	}

	async fn ask(&self, req: Request) -> Result<Result<Value, ErrorBody>, Unanswered> {
		let state = self.state();
		if state != KnowdState::Attached {
			return Err(Unanswered::NotAttached(state));
		}
		let (reply, answer) = oneshot::channel();
		self.requests.send(Pending { req, reply }).await.map_err(|_| Unanswered::Lost)?;
		match timeout(ANSWER_TIMEOUT, answer).await {
			Ok(Ok(result)) => Ok(result),
			Ok(Err(_)) => Err(Unanswered::Lost),
			Err(_) => Err(Unanswered::Timeout),
		}
	}
}

fn internal(err: FrameError) -> ErrorBody {
	ErrorBody::new(code::INTERNAL, err.to_string())
}

fn seen_push(seen: &Seen) -> Result<Push, FrameError> {
	Push::new(
		push::SEEN,
		json!({ "via": "mdns", "id": seen.id, "addrs": seen.addrs, "data": seen.data }),
	)
}

#[derive(Debug, Deserialize)]
struct HelloResult {
	version: u32,
	#[serde(deserialize_with = "listed_peers")]
	peers: Vec<LinkPeer>,
	#[serde(default, deserialize_with = "asked_discovery")]
	discovery: Option<Discovery>,
}

#[derive(Debug, Deserialize)]
struct PeersPush {
	#[serde(deserialize_with = "listed_peers")]
	peers: Vec<LinkPeer>,
}

/// The peers of a list `knowd` sent, without those that cannot be read. One entry `knowd` got
/// wrong (an id that is no public key) must not cost the endpoint every other peer, or, in the
/// answer to `link.hello`, the attachment itself.
fn listed_peers<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<LinkPeer>, D::Error> {
	let entries = Vec::<Value>::deserialize(deserializer)?;
	Ok(entries
		.into_iter()
		.filter_map(|entry| match LinkPeer::deserialize(&entry) {
			Ok(peer) => Some(peer),
			Err(err) => {
				let id = entry.get("id").and_then(Value::as_str).unwrap_or("?");
				warn!(%err, id, "knowd listed a peer that cannot be read; leaving it out");
				None
			}
		})
		.collect())
}

/// What `knowd` asks of the local network when attaching, or nothing: a `knowd` from before
/// the question does not say, and one answer that cannot be read must not cost the attachment.
/// The endpoint then goes on as it was.
fn asked_discovery<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Discovery>, D::Error> {
	let asked = Value::deserialize(deserializer)?;
	if asked.is_null() {
		return Ok(None);
	}
	Ok(Discovery::deserialize(&asked)
		.inspect_err(|err| warn!(%err, "knowd asked something of the local network that cannot be read; going on as before"))
		.ok())
}

enum Ended {
	Shutdown,
	Lost(String),
	Refused(ErrorBody),
}

/// Whose answer a response of `knowd`'s is.
enum Waiting {
	Caller(Reply),
	/// `link.update`: nobody waits; a refusal is logged.
	Update,
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

impl Driver {
	/// Connects, says `link.hello`, serves the socket, and starts over whenever it ends, until
	/// `cancel`. Commands of `knowd`'s run on `tasks`.
	pub async fn run(mut self, handler: Arc<dyn Handler>, tasks: TaskTracker, cancel: CancellationToken) {
		let mut backoff = RECONNECT_MIN;
		loop {
			let attempt = tokio::select! {
				() = cancel.cancelled() => return,
				attempt = timeout(CONNECT_TIMEOUT, connect_async(&*self.url)) => attempt,
			};
			let ended = match attempt {
				Ok(Ok((socket, _))) => self.session(socket, &handler, &tasks, &cancel).await,
				Ok(Err(err)) => Ended::Lost(err.to_string()),
				Err(_) => Ended::Lost(format!("no answer within {}s", CONNECT_TIMEOUT.as_secs())),
			};
			let was = self.state.borrow().clone();
			let now = match ended {
				Ended::Shutdown => return,
				Ended::Lost(error) => {
					// Said once per outage; the retries that follow are routine.
					match was {
						KnowdState::Attached => {
							backoff = RECONNECT_MIN;
							warn!(url = %self.url, %error, "knowd went away; retrying until it is back. The peers it listed stay accepted");
						}
						KnowdState::Disconnected { .. } => debug!(url = %self.url, %error, "knowd is still unreachable"),
						_ => warn!(url = %self.url, %error, "knowd is unreachable; retrying until it is there"),
					}
					KnowdState::Disconnected { error }
				}
				Ended::Refused(refusal) => {
					// Only a change at knowd's end mends this, so there is no hurry to ask again.
					backoff = RECONNECT_MAX;
					if !matches!(was, KnowdState::Refused { .. }) {
						error!(url = %self.url, code = refusal.code.as_deref().unwrap_or("none"), "knowd refused this endpoint: {}", self.advice(&refusal));
					}
					KnowdState::Refused {
						code: refusal.code,
						error: refusal.message,
					}
				}
			};
			self.state.send_replace(now);

			let retry = sleep(backoff);
			tokio::pin!(retry);
			loop {
				tokio::select! {
					() = cancel.cancelled() => return,
					() = &mut retry => break,
					Some(pending) = self.requests.recv() => drop(pending),
					Some(_) = self.pushes.recv() => {}
				}
			}
			backoff = (backoff * 2).min(RECONNECT_MAX);
		}
	}

	fn advice(&self, refusal: &ErrorBody) -> String {
		let file = self.secret_file.display();
		if refusal.is(code::UNAUTHORIZED) {
			format!(
				"its secret is not knowd's. Give knowd this file as KNOW_LINK_SECRET_FILE (or its content as KNOW_LINK_SECRET) and restart knowd: {file}"
			)
		} else if refusal.is(code::DISABLED) {
			format!(
				"knowd has no link secret. Give it this file as KNOW_LINK_SECRET_FILE (or its content as KNOW_LINK_SECRET) and restart knowd: {file}"
			)
		} else if refusal.is(code::UNSUPPORTED) {
			format!(
				"knowd speaks another version of the link protocol than {KNOWD_VERSION}; update whichever of the two is older ({})",
				refusal.message
			)
		} else {
			refusal.message.clone()
		}
	}

	/// One connection, from `link.hello` until it ends.
	async fn session(&mut self, socket: Socket, handler: &Arc<dyn Handler>, tasks: &TaskTracker, cancel: &CancellationToken) -> Ended {
		let (mut sink, mut stream) = socket.split();

		let mut reported = handler.describe();
		const HELLO_ID: u64 = 1;
		let hello = json!({
			"id": HELLO_ID,
			"req": {
				"op": op::HELLO,
				"secret": self.secret,
				"version": KNOWD_VERSION,
				"instance": { "id": reported.id, "name": reported.name },
				"hints": reported.hints,
				"relays": reported.relays,
			},
		});
		if let Err(err) = sink.send(Message::text(hello.to_string())).await {
			return Ended::Lost(err.to_string());
		}
		let answered = async {
			loop {
				match stream.next().await {
					None | Some(Ok(Message::Close(_))) => return Err("knowd closed the connection before answering link.hello".to_owned()),
					Some(Err(err)) => return Err(err.to_string()),
					Some(Ok(Message::Text(text))) => match parse(text.as_str()) {
						Ok(Frame::Response { id: HELLO_ID, result }) => return Ok(result),
						other => debug!(?other, "ignoring what knowd sent ahead of its answer to link.hello"),
					},
					Some(Ok(_)) => {}
				}
			}
		};
		let hello: HelloResult = tokio::select! {
			() = cancel.cancelled() => return Ended::Shutdown,
			answered = timeout(HELLO_TIMEOUT, answered) => match answered {
				Err(_) => return Ended::Lost(format!("knowd did not answer link.hello within {}s", HELLO_TIMEOUT.as_secs())),
				Ok(Err(error)) => return Ended::Lost(error),
				Ok(Ok(Err(refusal))) => return Ended::Refused(refusal),
				Ok(Ok(Ok(result))) => match serde_json::from_value(result) {
					Ok(hello) => hello,
					Err(err) => return Ended::Lost(format!("knowd's answer to link.hello cannot be read: {err}")),
				},
			},
		};
		if hello.version != KNOWD_VERSION {
			let message = format!("knowd answered with version {}", hello.version);
			return Ended::Refused(ErrorBody::new(code::UNSUPPORTED, message));
		}

		// Left from before this connection: asked of a knowd that is gone, or about connections
		// that the list below supersedes.
		while self.requests.try_recv().is_ok() {}
		while self.pushes.try_recv().is_ok() {}
		let listed = hello.peers.len();
		handler.peers(hello.peers);
		if let Some(asked) = hello.discovery {
			handler.discovery(asked);
		}
		self.state.send_replace(KnowdState::Attached);
		info!(url = %self.url, peers = listed, "attached to knowd");
		for peer in handler.connected() {
			let announce = Push::new(push::PEER, json!({ "peer": peer, "connected": true }));
			if let Ok(announce) = announce
				&& let Err(err) = send(&mut sink, &Frame::Push(announce)).await
			{
				return Ended::Lost(err.to_string());
			}
		}
		for seen in handler.seen() {
			if let Ok(seen) = seen_push(&seen)
				&& let Err(err) = send(&mut sink, &Frame::Push(seen)).await
			{
				return Ended::Lost(err.to_string());
			}
		}

		// Dropped with the session, which tells every waiting caller that knowd went away.
		let mut waiting: HashMap<u64, Waiting> = HashMap::new();
		let mut next_id = HELLO_ID + 1;
		// Per session: an answer to a command of a knowd that is gone is nobody's.
		let (answers_tx, mut answers) = mpsc::unbounded_channel::<(u64, Result<Value, ErrorBody>)>();
		let mut last_heard = Instant::now();
		let mut keepalive = interval(KEEPALIVE);
		keepalive.set_missed_tick_behavior(MissedTickBehavior::Delay);

		loop {
			let outgoing = tokio::select! {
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
					match text.map(|text| parse(text.as_str())) {
						Some(Ok(Frame::Response { id, result })) => match waiting.remove(&id) {
							// The caller may have stopped waiting; its answer is then nobody's.
							Some(Waiting::Caller(reply)) => drop(reply.send(result)),
							Some(Waiting::Update) => {
								if let Err(refusal) = result {
									warn!(%refusal, "knowd did not take link.update");
								}
							}
							None => debug!(id, "knowd answered a request nobody is waiting for"),
						},
						Some(Ok(Frame::Push(pushed))) if pushed.kind() == push::PEERS => match pushed.body::<PeersPush>() {
							Ok(list) => handler.peers(list.peers),
							Err(err) => warn!(%err, "knowd sent a peer list that cannot be read; keeping the last one"),
						},
						Some(Ok(Frame::Push(pushed))) => debug!(kind = pushed.kind(), "knowd pushed something this endpoint does not know"),
						Some(Ok(Frame::Request { id, req })) => {
							let (command, answers) = (handler.command(req), answers_tx.clone());
							tasks.spawn(async move {
								let _ = answers.send((id, command.await));
							});
						}
						Some(Err(err)) => debug!(%err, "knowd sent a frame this endpoint cannot read"),
						None => {}
					}
					continue;
				}
				Some(pending) = self.requests.recv() => {
					let id = next_id;
					next_id += 1;
					waiting.insert(id, Waiting::Caller(pending.reply));
					Frame::Request { id, req: pending.req }
				}
				Some(pushed) = self.pushes.recv() => Frame::Push(pushed),
				Some((id, result)) = answers.recv() => Frame::Response { id, result },
				() = self.described.notified() => {
					let now = handler.describe();
					let mut update = serde_json::Map::new();
					if now.name != reported.name {
						update.insert("name".into(), json!(now.name));
					}
					if now.hints != reported.hints {
						update.insert("hints".into(), json!(now.hints));
					}
					if now.relays != reported.relays {
						update.insert("relays".into(), json!(now.relays));
					}
					reported = now;
					if update.is_empty() {
						continue;
					}
					let Ok(req) = Request::new(op::UPDATE, update) else { continue };
					let id = next_id;
					next_id += 1;
					waiting.insert(id, Waiting::Update);
					Frame::Request { id, req }
				}
				_ = keepalive.tick() => {
					if last_heard.elapsed() > SILENCE_LIMIT {
						return Ended::Lost(format!("knowd has been silent for {}s", SILENCE_LIMIT.as_secs()));
					}
					// Callers that gave up on an answer knowd never sent.
					waiting.retain(|_, waiting| !matches!(waiting, Waiting::Caller(reply) if reply.is_closed()));
					if let Err(err) = sink.send(Message::Ping(Default::default())).await {
						return Ended::Lost(err.to_string());
					}
					continue;
				}
			};
			if let Err(err) = send(&mut sink, &outgoing).await {
				return Ended::Lost(err.to_string());
			}
		}
	}
}

fn parse(text: &str) -> Result<Frame, FrameError> {
	serde_json::from_str(text).map_err(FrameError::from).and_then(Frame::from_value)
}

async fn send(sink: &mut (impl Sink<Message, Error = tungstenite::Error> + Unpin), frame: &Frame) -> Result<(), tungstenite::Error> {
	sink.send(Message::text(frame.to_value().to_string())).await
}

#[cfg(test)]
mod tests {
	use std::sync::Mutex;

	use iroh::SecretKey;
	use tokio::net::TcpListener;
	use tokio_tungstenite::accept_async;

	use super::*;
	use crate::proto::Mdns;

	const SECRET: &str = "s3cret";

	/// An endpoint that records what it is told and answers commands with their own request.
	struct Stub {
		described: Mutex<Described>,
		peers: Mutex<Vec<Vec<LinkPeer>>>,
		connected: Vec<EndpointId>,
		asked: Mutex<Vec<Discovery>>,
		seen: Mutex<Vec<Seen>>,
	}

	impl Stub {
		fn new() -> Arc<Self> {
			Arc::new(Self {
				described: Mutex::new(Described {
					id: id(),
					name: "laptop".into(),
					hints: vec!["192.168.1.20:7576".into()],
					relays: vec!["https://relay.example.org./".into()],
				}),
				peers: Mutex::default(),
				connected: vec![id()],
				asked: Mutex::default(),
				seen: Mutex::default(),
			})
		}

		fn lists(&self) -> Vec<Vec<String>> {
			let lists = self.peers.lock().unwrap();
			lists
				.iter()
				.map(|list| list.iter().map(|peer| peer.name.clone()).collect())
				.collect()
		}
	}

	impl Handler for Stub {
		fn describe(&self) -> Described {
			self.described.lock().unwrap().clone()
		}

		fn peers(&self, peers: Vec<LinkPeer>) {
			self.peers.lock().unwrap().push(peers);
		}

		fn connected(&self) -> Vec<EndpointId> {
			self.connected.clone()
		}

		fn discovery(&self, asked: Discovery) {
			self.asked.lock().unwrap().push(asked);
		}

		fn seen(&self) -> Vec<Seen> {
			self.seen.lock().unwrap().clone()
		}

		fn command(&self, req: Request) -> BoxFuture<Result<Value, ErrorBody>> {
			// As of the moment the command arrives, which is what the ordering tests ask about.
			let lists = self.lists();
			Box::pin(async move {
				match req.op() {
					"slow" => {
						sleep(Duration::from_millis(300)).await;
						Ok(json!("slow"))
					}
					"echo" => Ok(req.into_value()),
					"lists" => Ok(json!(lists)),
					other => Err(ErrorBody::new(code::UNSUPPORTED, format!("no `{other}`"))),
				}
			})
		}
	}

	fn id() -> EndpointId {
		SecretKey::generate().public()
	}

	fn peer(name: &str) -> Value {
		json!({ "id": id(), "name": name, "hints": [], "relays": [] })
	}

	type Server = WebSocketStream<TcpStream>;

	async fn accept(listener: &TcpListener) -> Server {
		let (stream, _) = timeout(Duration::from_secs(10), listener.accept())
			.await
			.expect("a connection")
			.unwrap();
		accept_async(stream).await.unwrap()
	}

	async fn read(server: &mut Server) -> Value {
		loop {
			let message = timeout(Duration::from_secs(10), server.next())
				.await
				.expect("a frame")
				.unwrap()
				.unwrap();
			if let Message::Text(text) = message {
				return serde_json::from_str(text.as_str()).unwrap();
			}
		}
	}

	async fn write(server: &mut Server, frame: Value) {
		server.send(Message::text(frame.to_string())).await.unwrap();
	}

	/// Takes `link.hello` and answers it with `peers`.
	async fn attach(server: &mut Server, peers: Value) -> Value {
		let hello = read(server).await;
		write(
			server,
			json!({ "id": hello["id"], "ok": true, "result": { "version": 1, "peers": peers } }),
		)
		.await;
		hello["req"].clone()
	}

	struct Started {
		listener: TcpListener,
		knowd: Knowd,
		stub: Arc<Stub>,
		cancel: CancellationToken,
		tasks: TaskTracker,
	}

	async fn start() -> Started {
		let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
		let url = format!("ws://{}/link", listener.local_addr().unwrap());
		let (knowd, driver) = Knowd::new(&url, SECRET.into(), PathBuf::from("/state/knowd.secret")).unwrap();
		let (stub, tasks, cancel) = (Stub::new(), TaskTracker::new(), CancellationToken::new());
		tasks.spawn(driver.run(stub.clone(), tasks.clone(), cancel.clone()));
		Started {
			listener,
			knowd,
			stub,
			cancel,
			tasks,
		}
	}

	async fn wait_for(knowd: &Knowd, wanted: impl Fn(&KnowdState) -> bool) {
		timeout(Duration::from_secs(10), knowd.watch().wait_for(wanted))
			.await
			.expect("state in time")
			.unwrap();
	}

	#[tokio::test]
	async fn hello_comes_first_and_the_socket_carries_requests_both_ways() {
		let Started {
			listener,
			knowd,
			stub,
			cancel,
			tasks,
		} = start().await;
		let mut server = accept(&listener).await;

		let described = stub.describe();
		let hello = attach(&mut server, json!([peer("desk")])).await;
		assert_eq!(
			hello,
			json!({
				"op": "link.hello", "secret": SECRET, "version": 1,
				"instance": { "id": described.id, "name": "laptop" },
				"hints": ["192.168.1.20:7576"], "relays": ["https://relay.example.org./"],
			})
		);
		assert_eq!(hello["instance"]["id"].as_str().unwrap().len(), 64);
		wait_for(&knowd, |state| *state == KnowdState::Attached).await;
		assert_eq!(stub.lists(), [["desk"]]);
		// knowd starts from nobody connected, so it is told who is.
		assert_eq!(
			read(&mut server).await,
			json!({ "push": "link.peer", "peer": stub.connected[0], "connected": true })
		);

		// What another instance asked goes to knowd unread; knowd's answer comes back whole.
		let from = id();
		let carried = Request::from_value(json!({ "op": "peer.pair", "id": "inner", "token": null, "extra": [1, { "a": 2 }] })).unwrap();
		let forwarding = tokio::spawn({
			let (knowd, carried) = (knowd.clone(), carried.clone());
			async move { knowd.forward(from, Alpn::Pair, carried, None).await }
		});
		let request = read(&mut server).await;
		assert_eq!(
			request["req"],
			json!({ "op": "link.request", "from": from, "alpn": "pair", "req": carried.into_value() })
		);
		// The list knowd sends ahead of an answer is in force before the answer is.
		write(&mut server, json!({ "push": "link.peers", "peers": [peer("desk"), peer("new")] })).await;
		write(
			&mut server,
			json!({ "id": request["id"], "ok": true, "result": { "tier": "peer" } }),
		)
		.await;
		assert_eq!(forwarding.await.unwrap().unwrap(), json!({ "tier": "peer" }));
		assert_eq!(stub.lists(), [vec!["desk"], vec!["desk", "new"]]);

		let refused = tokio::spawn({
			let knowd = knowd.clone();
			async move {
				knowd
					.forward(
						from,
						Alpn::Link,
						Request::new("peer.direct", ()).unwrap(),
						Some(Origin { direct: true, local: true }),
					)
					.await
			}
		});
		let request = read(&mut server).await;
		assert_eq!(request["req"]["alpn"], "link");
		assert_eq!(
			request["req"]["origin"],
			json!({ "direct": true, "local": true }),
			"what the connection was travels with the request"
		);
		write(
			&mut server,
			json!({ "id": request["id"], "ok": false, "error": "no grant", "code": "not_granted" }),
		)
		.await;
		assert_eq!(refused.await.unwrap().unwrap_err(), ErrorBody::new("not_granted", "no grant"));

		// knowd's own requests are answered under its ids, in whatever order they finish.
		write(&mut server, json!({ "id": 1, "req": { "op": "slow" } })).await;
		write(&mut server, json!({ "id": 2, "req": { "op": "echo", "to": "x" } })).await;
		write(&mut server, json!({ "id": 3, "req": { "op": "link.nothing" } })).await;
		let mut answers = [read(&mut server).await, read(&mut server).await, read(&mut server).await];
		assert_eq!(
			answers[2],
			json!({ "id": 1, "ok": true, "result": "slow" }),
			"the slow one does not hold up the rest"
		);
		answers.sort_by_key(|answer| answer["id"].as_u64());
		assert_eq!(answers[1], json!({ "id": 2, "ok": true, "result": { "op": "echo", "to": "x" } }));
		assert_eq!(
			answers[2],
			json!({ "id": 3, "ok": false, "error": "no `link.nothing`", "code": "unsupported" })
		);

		// A change of name or address is reported, and only what changed.
		knowd.described_changed();
		stub.described.lock().unwrap().name = "desk laptop".into();
		knowd.described_changed();
		let update = read(&mut server).await;
		assert_eq!(update["req"], json!({ "op": "link.update", "name": "desk laptop" }));
		write(&mut server, json!({ "id": update["id"], "ok": true, "result": {} })).await;

		knowd.peer(from, false);
		assert_eq!(
			read(&mut server).await,
			json!({ "push": "link.peer", "peer": from, "connected": false })
		);

		cancel.cancel();
		tasks.close();
		timeout(Duration::from_secs(5), tasks.wait())
			.await
			.expect("the attachment stops on cancel");
	}

	#[tokio::test]
	async fn the_peer_list_is_in_force_before_the_frame_after_it() {
		let Started {
			listener, stub, cancel, ..
		} = start().await;
		let mut server = accept(&listener).await;

		// knowd sends what it has queued the moment it has answered hello.
		let hello = read(&mut server).await;
		write(
			&mut server,
			json!({ "id": hello["id"], "ok": true, "result": { "version": 1, "peers": [peer("desk")] } }),
		)
		.await;
		write(&mut server, json!({ "id": 1, "req": { "op": "lists" } })).await;
		// And a changed list right ahead of the next request.
		write(&mut server, json!({ "push": "link.peers", "peers": [peer("desk"), peer("new")] })).await;
		write(&mut server, json!({ "id": 2, "req": { "op": "lists" } })).await;

		let mut answers = Vec::new();
		while answers.len() < 2 {
			let frame = read(&mut server).await;
			if frame.get("ok").is_some() {
				answers.push(frame);
			}
		}
		answers.sort_by_key(|answer| answer["id"].as_u64());
		assert_eq!(answers[0]["result"], json!([["desk"]]));
		assert_eq!(answers[1]["result"], json!([["desk"], ["desk", "new"]]));
		assert_eq!(stub.lists().len(), 2);
		cancel.cancel();
	}

	#[tokio::test]
	async fn a_peer_that_cannot_be_read_is_left_out_of_the_list() {
		let Started {
			listener, stub, cancel, ..
		} = start().await;
		let mut server = accept(&listener).await;

		// 64 hex characters, as knowd checks, but not a point on the curve.
		let unreadable =
			json!({ "id": "2d3a8377cb80c33642388acc547761dcf1ff73892088780babb8c7e19d960b9d", "name": "typo", "hints": [], "relays": [] });
		let hello = read(&mut server).await;
		write(
			&mut server,
			json!({ "id": hello["id"], "ok": true, "result": { "version": 1, "peers": [unreadable, peer("desk")] } }),
		)
		.await;
		write(
			&mut server,
			json!({ "push": "link.peers", "peers": [peer("desk"), unreadable, peer("new")] }),
		)
		.await;
		write(&mut server, json!({ "id": 1, "req": { "op": "lists" } })).await;
		let answer = loop {
			let frame = read(&mut server).await;
			if frame.get("ok").is_some() {
				break frame;
			}
		};
		assert_eq!(answer["result"], json!([["desk"], ["desk", "new"]]));
		assert_eq!(stub.lists().len(), 2);
		cancel.cancel();
	}

	#[tokio::test]
	async fn reattaches_after_knowd_went_away_and_answers_internal_meanwhile() {
		let Started {
			listener,
			knowd,
			stub,
			cancel,
			..
		} = start().await;
		let mut server = accept(&listener).await;
		attach(&mut server, json!([peer("desk")])).await;
		wait_for(&knowd, |state| *state == KnowdState::Attached).await;

		// knowd goes away with a request unanswered.
		let from = id();
		let forwarding = tokio::spawn({
			let knowd = knowd.clone();
			async move {
				knowd
					.forward(from, Alpn::Link, Request::new("peer.message", ()).unwrap(), None)
					.await
			}
		});
		while read(&mut server).await.get("req").is_none() {}
		drop(server);
		let lost = forwarding.await.unwrap().unwrap_err();
		assert!(lost.is(code::INTERNAL), "{lost:?}");
		assert!(!lost.message.contains("knowd"), "the other instance is not told why: {lost:?}");

		wait_for(&knowd, |state| matches!(state, KnowdState::Disconnected { .. })).await;
		let away = knowd
			.forward(from, Alpn::Link, Request::new("peer.message", ()).unwrap(), None)
			.await
			.unwrap_err();
		assert!(away.is(code::INTERNAL));
		knowd.peer(from, true);
		assert_eq!(stub.lists(), [["desk"]], "the last list stays in force");

		// It comes back knowing nothing: hello again, the list again, who is connected again.
		let mut server = accept(&listener).await;
		let hello = attach(&mut server, json!([])).await;
		assert_eq!(hello["secret"], SECRET);
		wait_for(&knowd, |state| *state == KnowdState::Attached).await;
		assert_eq!(stub.lists(), [vec!["desk"], vec![]]);
		let announced = read(&mut server).await;
		assert_eq!(
			announced["peer"],
			json!(stub.connected[0]),
			"what was pushed at a knowd that was away is not replayed"
		);
		cancel.cancel();
	}

	#[tokio::test]
	async fn what_knowd_asks_of_the_local_network_is_passed_on_and_it_is_told_what_is_seen() {
		let Started {
			listener,
			knowd,
			stub,
			cancel,
			..
		} = start().await;
		let desk = Seen {
			id: id(),
			addrs: vec!["192.168.1.30:7576".into()],
			data: Some("know1;n=desk".into()),
		};
		*stub.seen.lock().unwrap() = vec![desk.clone()];
		let answer = |hello: &Value, discovery: Value| {
			let mut result = json!({ "version": 1, "peers": [] });
			if !discovery.is_null() {
				result["discovery"] = discovery;
			}
			json!({ "id": hello["id"], "ok": true, "result": result })
		};

		let mut server = accept(&listener).await;
		let hello = read(&mut server).await;
		write(&mut server, answer(&hello, json!({ "mdns": "announce", "data": "know1;n=laptop" }))).await;
		wait_for(&knowd, |state| *state == KnowdState::Attached).await;
		let announce = Discovery {
			mdns: Mdns::Announce,
			data: Some("know1;n=laptop".into()),
		};
		assert_eq!(*stub.asked.lock().unwrap(), std::slice::from_ref(&announce));
		// knowd starts from nothing seen, so it is told all that is, after who is connected.
		assert_eq!(read(&mut server).await["push"], "link.peer");
		assert_eq!(
			read(&mut server).await,
			json!({ "push": "link.seen", "via": "mdns", "id": desk.id, "addrs": ["192.168.1.30:7576"], "data": "know1;n=desk" })
		);

		let silent = Seen {
			id: id(),
			addrs: Vec::new(),
			data: None,
		};
		knowd.seen(&silent);
		knowd.gone(desk.id);
		assert_eq!(
			read(&mut server).await,
			json!({ "push": "link.seen", "via": "mdns", "id": silent.id, "addrs": [], "data": null })
		);
		assert_eq!(
			read(&mut server).await,
			json!({ "push": "link.gone", "via": "mdns", "id": desk.id })
		);

		// A knowd from before the question says nothing of it, and one may say what cannot be
		// read: the endpoint attaches all the same and is asked nothing new.
		for discovery in [Value::Null, json!({ "mdns": "loud" }), json!({ "mdns": "listen", "data": null })] {
			drop(server);
			wait_for(&knowd, |state| matches!(state, KnowdState::Disconnected { .. })).await;
			server = accept(&listener).await;
			let hello = read(&mut server).await;
			write(&mut server, answer(&hello, discovery)).await;
			wait_for(&knowd, |state| *state == KnowdState::Attached).await;
		}
		let listen = Discovery {
			mdns: Mdns::Listen,
			data: None,
		};
		assert_eq!(*stub.asked.lock().unwrap(), [announce, listen]);
		cancel.cancel();
	}

	#[tokio::test]
	async fn a_refused_hello_is_reported_and_not_hammered() {
		let Started {
			listener,
			knowd,
			stub,
			cancel,
			..
		} = start().await;
		let mut server = accept(&listener).await;
		let hello = read(&mut server).await;
		write(
			&mut server,
			json!({ "id": hello["id"], "ok": false, "error": "wrong secret", "code": "unauthorized" }),
		)
		.await;
		drop(server);

		wait_for(&knowd, |state| matches!(state, KnowdState::Refused { .. })).await;
		assert_eq!(knowd.state().to_string(), "refused (unauthorized: wrong secret)");
		assert!(stub.lists().is_empty());
		// Half a second is the first retry after a lost connection; a refusal waits far longer.
		assert!(timeout(Duration::from_secs(2), listener.accept()).await.is_err());
		cancel.cancel();
	}

	#[tokio::test]
	async fn other_schemes_than_ws_are_refused() {
		let file = PathBuf::from("/state/knowd.secret");
		// `Driver` holds the secret and is not `Debug`, so no `unwrap_err`.
		let err = Knowd::new("wss://example.org/link", SECRET.into(), file.clone())
			.err()
			.expect("wss is refused");
		assert!(err.to_string().contains("ws://"), "{err}");
		assert!(Knowd::new("127.0.0.1:7575", SECRET.into(), file).is_err());
	}
}
