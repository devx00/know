//! A stand-in for `knowd` that speaks its side of the contract with `know-link`
//! (`docs/collaboration.md`, "knowd ↔ know-link"): it takes `link.hello` with the shared
//! secret, hands out a peer list, answers `link.request` as the test tells it to, issues
//! `link.send` and `link.discovery`, and keeps what the link says it sees on the local network.

use std::{
	collections::HashMap,
	net::SocketAddr,
	path::{Path, PathBuf},
	sync::{Arc, Mutex},
	time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
	net::{TcpListener, TcpStream},
	sync::{Notify, mpsc, oneshot},
	task::JoinHandle,
	time::timeout,
};
use tokio_tungstenite::{
	accept_hdr_async,
	tungstenite::{
		Message,
		handshake::server::{ErrorResponse, Request, Response},
		http::StatusCode,
		protocol::{CloseFrame, frame::coding::CloseCode},
	},
};
use tokio_util::sync::CancellationToken;

const PATIENCE: Duration = Duration::from_secs(10);

/// What the stand-in does with a request another instance sent.
#[derive(Clone, Default)]
pub struct Reply {
	/// A new peer list, pushed before the answer, as `knowd` does when the request made a peer.
	pub peers: Option<Vec<Value>>,
	/// The response without its id; `None` leaves the request unanswered.
	pub response: Option<Value>,
}

impl Reply {
	pub fn ok(result: Value) -> Self {
		Self {
			peers: None,
			response: Some(json!({ "ok": true, "result": result })),
		}
	}

	pub fn refuse(code: &str, error: &str) -> Self {
		Self {
			peers: None,
			response: Some(json!({ "ok": false, "error": error, "code": code })),
		}
	}

	pub fn silence() -> Self {
		Self::default()
	}

	pub fn listing(mut self, peers: Vec<Value>) -> Self {
		self.peers = Some(peers);
		self
	}
}

/// Everything the link said, in the order it said it.
#[derive(Clone, Default)]
pub struct Seen {
	/// The `req` of each accepted `link.hello`.
	pub hellos: Vec<Value>,
	/// The `req` of each `link.update`.
	pub updates: Vec<Value>,
	/// The `req` of each `link.request`: `{ op, from, alpn, req }`.
	pub requests: Vec<Value>,
	/// Each `link.peer` push: the peer and whether it is connected.
	pub peers: Vec<(String, bool)>,
	/// `link.hello`s turned down.
	pub refused: usize,
	/// Each `link.seen` and `link.gone` push since the last accepted `link.hello`: `knowd`
	/// starts from nothing seen.
	pub sightings: Vec<Value>,
}

impl Seen {
	/// Whether the link's last word on `peer` is that it is connected.
	pub fn connected(&self, peer: &str) -> Option<bool> {
		self.peers.iter().rev().find(|(id, _)| id == peer).map(|(_, connected)| *connected)
	}

	/// The link's last word on the endpoint `id` on the local network.
	pub fn last_said(&self, id: &str) -> Option<&Value> {
		self.sightings.iter().rev().find(|said| said["id"] == id)
	}

	/// The `link.seen` for `id`, if the link's last word on it is that it is there.
	pub fn on_the_network(&self, id: &str) -> Option<&Value> {
		self.last_said(id).filter(|said| said["push"] == "link.seen")
	}
}

type Respond = Box<dyn Fn(&Value) -> Reply + Send>;

struct State {
	peers: Vec<Value>,
	respond: Respond,
	seen: Seen,
	/// To the attached link.
	out: Option<mpsc::UnboundedSender<Value>>,
	/// `link.send`s the link has not answered yet.
	waiting: HashMap<u64, oneshot::Sender<Value>>,
	next_id: u64,
	/// `discovery` in the answer to `link.hello`; left out when null, as by a `knowd` from
	/// before the question.
	discovery: Value,
}

struct Inner {
	secret_file: PathBuf,
	state: Mutex<State>,
	changed: Notify,
}

pub struct FakeKnowd {
	inner: Arc<Inner>,
	addr: SocketAddr,
	cancel: CancellationToken,
	server: JoinHandle<()>,
}

pub fn peer(id: &str, name: &str, hints: &[String]) -> Value {
	json!({ "id": id, "name": name, "hints": hints, "relays": [] })
}

impl FakeKnowd {
	/// Listens on a free port; the secret is whatever `secret_file` holds when a link says hello.
	pub async fn start(secret_file: &Path, peers: Vec<Value>) -> Self {
		Self::start_on(SocketAddr::from(([127, 0, 0, 1], 0)), secret_file, peers).await
	}

	/// As a `knowd` that comes back does: on the address it had, remembering nothing of the link.
	pub async fn start_on(addr: SocketAddr, secret_file: &Path, peers: Vec<Value>) -> Self {
		let listener = TcpListener::bind(addr).await.expect("the stand-in's address is free");
		let addr = listener.local_addr().unwrap();
		let inner = Arc::new(Inner {
			secret_file: secret_file.to_owned(),
			state: Mutex::new(State {
				peers,
				respond: Box::new(|_| Reply::refuse("unsupported", "the stand-in was not told what to answer")),
				seen: Seen::default(),
				out: None,
				waiting: HashMap::new(),
				next_id: 1,
				discovery: Value::Null,
			}),
			changed: Notify::new(),
		});
		let cancel = CancellationToken::new();
		let server = tokio::spawn(serve(listener, inner.clone(), cancel.clone()));
		Self {
			inner,
			addr,
			cancel,
			server,
		}
	}

	pub fn addr(&self) -> SocketAddr {
		self.addr
	}

	pub fn url(&self) -> String {
		format!("ws://{}/link", self.addr)
	}

	/// Goes away as a stopped `knowd` does: the socket closes and the port is free again.
	pub async fn stop(self) {
		self.cancel.cancel();
		self.server.await.unwrap();
	}

	/// Changes the peer list and pushes it whole, as `knowd` does.
	pub fn set_peers(&self, peers: Vec<Value>) {
		let mut state = self.inner.state.lock().unwrap();
		state.peers = peers;
		if let Some(out) = &state.out {
			let _ = out.send(json!({ "push": "link.peers", "peers": state.peers }));
		}
	}

	/// What to ask of the local network in the answer to each `link.hello` from now on.
	pub fn hello_discovery(&self, discovery: Value) {
		self.inner.state.lock().unwrap().discovery = discovery;
	}

	/// How to answer `link.request` from now on; the closure is given its `req`.
	pub fn respond(&self, respond: impl Fn(&Value) -> Reply + Send + 'static) {
		self.inner.state.lock().unwrap().respond = Box::new(respond);
	}

	pub fn seen(&self) -> Seen {
		self.inner.state.lock().unwrap().seen.clone()
	}

	/// Waits until what the link said satisfies `find`.
	pub async fn wait<T>(&self, what: &str, find: impl Fn(&Seen) -> Option<T>) -> T {
		self.wait_within(PATIENCE, what, find).await
	}

	pub async fn wait_within<T>(&self, patience: Duration, what: &str, find: impl Fn(&Seen) -> Option<T>) -> T {
		let found = async {
			loop {
				let changed = self.inner.changed.notified();
				tokio::pin!(changed);
				changed.as_mut().enable();
				if let Some(found) = find(&self.inner.state.lock().unwrap().seen) {
					return found;
				}
				changed.await;
			}
		};
		timeout(patience, found)
			.await
			.unwrap_or_else(|_| panic!("the link never said: {what}"))
	}

	/// Issues a request to the attached link and returns its response frame without the id.
	pub async fn command(&self, req: Value) -> Value {
		let answer = {
			let mut state = self.inner.state.lock().unwrap();
			let id = state.next_id;
			state.next_id += 1;
			let (reply, answer) = oneshot::channel();
			state.waiting.insert(id, reply);
			let out = state.out.as_ref().expect("a link is attached");
			out.send(json!({ "id": id, "req": req })).unwrap();
			answer
		};
		timeout(Duration::from_secs(40), answer)
			.await
			.expect("the link answers its commands")
			.expect("the link stayed attached")
	}

	/// `link.send`: has `req` carried to the instance `to` and returns the link's response.
	pub async fn send(&self, to: &str, alpn: &str, req: Value, hints: &[String], timeout_ms: u64) -> Value {
		let send = json!({ "op": "link.send", "to": to, "alpn": alpn, "req": req, "hints": hints, "relays": [], "timeout_ms": timeout_ms });
		self.command(send).await
	}
}

async fn serve(listener: TcpListener, inner: Arc<Inner>, cancel: CancellationToken) {
	let mut sockets = tokio::task::JoinSet::new();
	loop {
		tokio::select! {
			() = cancel.cancelled() => break,
			accepted = listener.accept() => {
				let (stream, _) = accepted.unwrap();
				sockets.spawn(attach(stream, inner.clone(), cancel.clone()));
			}
		}
	}
	drop(listener);
	while sockets.join_next().await.is_some() {}
}

/// Only `/link` is the link's; `/ws` is for sessions.
fn only_link(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
	if request.uri().path() == "/link" {
		return Ok(response);
	}
	let mut refusal = ErrorResponse::new(Some("expected /link".to_owned()));
	*refusal.status_mut() = StatusCode::NOT_FOUND;
	Err(refusal)
}

async fn attach(stream: TcpStream, inner: Arc<Inner>, cancel: CancellationToken) {
	let Ok(mut socket) = accept_hdr_async(stream, only_link).await else {
		return;
	};

	// The first frame must be `link.hello` with the secret.
	let hello: Value = loop {
		match socket.next().await {
			Some(Ok(Message::Text(text))) => break serde_json::from_str(text.as_str()).unwrap(),
			Some(Ok(_)) => {}
			_ => return,
		}
	};
	let (id, req) = (hello["id"].clone(), hello["req"].clone());
	let secret = std::fs::read_to_string(&inner.secret_file).unwrap_or_default();
	let refusal = if req["op"] != "link.hello" {
		Some(("unauthorized", "send link.hello first"))
	} else if secret.trim().is_empty() {
		Some(("disabled", "this knowd has no link secret"))
	} else if req["secret"] != secret.trim() {
		Some(("unauthorized", "the secret is not this knowd's"))
	} else if req["version"] != 1 {
		Some(("unsupported", "this knowd speaks version 1"))
	} else {
		None
	};
	if let Some((code, error)) = refusal {
		inner.state.lock().unwrap().seen.refused += 1;
		inner.changed.notify_waiters();
		let answer = json!({ "id": id, "ok": false, "error": error, "code": code });
		let _ = socket.send(Message::text(answer.to_string())).await;
		let close = CloseFrame {
			code: CloseCode::Policy,
			reason: "unauthorized".into(),
		};
		let _ = socket.close(Some(close)).await;
		return;
	}

	let (out, mut outgoing) = mpsc::unbounded_channel::<Value>();
	{
		let mut state = inner.state.lock().unwrap();
		state.seen.hellos.push(req);
		state.seen.sightings.clear();
		// A later hello takes over; the earlier socket ends when its sender is dropped here.
		state.out = Some(out.clone());
		let mut result = json!({ "version": 1, "peers": state.peers });
		if !state.discovery.is_null() {
			result["discovery"] = state.discovery.clone();
		}
		let _ = out.send(json!({ "id": id, "ok": true, "result": result }));
	}
	inner.changed.notify_waiters();

	loop {
		let frame: Value = tokio::select! {
			() = cancel.cancelled() => break,
			outgoing = outgoing.recv() => match outgoing {
				Some(frame) => {
					if socket.send(Message::text(frame.to_string())).await.is_err() {
						break;
					}
					continue;
				}
				None => break,
			},
			message = socket.next() => match message {
				Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).unwrap(),
				Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
				Some(Ok(_)) => continue,
			},
		};
		let mut state = inner.state.lock().unwrap();
		if frame.get("push").is_some() {
			match frame["push"].as_str() {
				Some("link.peer") => {
					let peer = frame["peer"].as_str().expect("link.peer names an instance").to_owned();
					let connected = frame["connected"].as_bool().expect("link.peer says whether");
					state.seen.peers.push((peer, connected));
				}
				Some("link.seen" | "link.gone") => {
					assert_eq!(frame["via"], "mdns", "{frame}");
					assert!(frame["id"].is_string(), "{frame}");
					state.seen.sightings.push(frame.clone());
				}
				_ => panic!("not a push a link sends: {frame}"),
			}
		} else if let Some(req) = frame.get("req") {
			let id = frame["id"].as_u64().expect("a request has a positive integer id");
			assert!(id > 0);
			match req["op"].as_str().expect("a request has an op") {
				"link.update" => {
					state.seen.updates.push(req.clone());
					let _ = out.send(json!({ "id": id, "ok": true, "result": {} }));
				}
				"link.request" => {
					state.seen.requests.push(req.clone());
					let reply = (state.respond)(req);
					if let Some(peers) = reply.peers {
						state.peers = peers;
						let _ = out.send(json!({ "push": "link.peers", "peers": state.peers }));
					}
					if let Some(mut response) = reply.response {
						response["id"] = json!(id);
						let _ = out.send(response);
					}
				}
				other => {
					let _ = out.send(json!({ "id": id, "ok": false, "error": format!("no `{other}`"), "code": "unsupported" }));
				}
			}
		} else {
			let id = frame["id"].as_u64().expect("a response has an id");
			let mut response = frame.clone();
			response.as_object_mut().unwrap().remove("id");
			if let Some(reply) = state.waiting.remove(&id) {
				let _ = reply.send(response);
			}
		}
		drop(state);
		inner.changed.notify_waiters();
	}

	// Whoever waits on this link for an answer will not get one.
	let mut state = inner.state.lock().unwrap();
	if state.out.as_ref().is_some_and(|current| current.same_channel(&out)) {
		state.out = None;
		state.waiting.clear();
	}
}
