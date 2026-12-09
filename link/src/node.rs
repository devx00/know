//! The link endpoint: accepts and dials other instances, admits only accepted peers, and carries
//! requests and one-way messages between them.

use std::{
	collections::HashMap,
	net::SocketAddr,
	sync::{
		Arc, Mutex, PoisonError,
		atomic::{AtomicU64, Ordering},
	},
	time::{Duration, Instant},
};

use anyhow::Context;
use iroh::{
	Endpoint, EndpointAddr, EndpointId, TransportAddr,
	endpoint::{Connection, ConnectionError, Incoming, RecvStream, SendStream, Side, VarInt},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;
use tokio::{
	sync::broadcast,
	time::{interval, timeout},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{Instrument, debug, info, info_span, warn};

use crate::{
	frame::{ErrorBody, Frame, MAX_FRAME, Push, Request, read_frame, write_frame},
	invite::{InviteStore, RedeemError},
	net::{self, NetConfig},
	peers::{Peer, PeerStore},
	proto::{ALPN_LINK, ALPN_PAIR, InstanceInfo, PairParams, WhoAmI, close, code, op},
	state::{StateDir, clean_name},
	url::KnowUrl,
};

const DIAL_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// A stranger gets this long for the whole pairing exchange.
const PAIR_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PAIR_FRAME: usize = 4096;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const PUSH_BUFFER: usize = 256;
const SUPERSEDED_CHECK: Duration = Duration::from_secs(15);
/// Longer than any request may take, so nothing is in flight when a replaced connection goes.
const SUPERSEDED_GRACE: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
	/// Accept connections from other instances as well as dialling them.
	Serve,
	/// Dial only: for a one-shot command while no endpoint is running.
	Dial,
}

#[derive(Debug, thiserror::Error)]
pub enum LinkError {
	#[error("{0} is not a peer of this instance; pair first: `know-link invite` on one side, `know-link pair <url>` on the other")]
	NotAPeer(String),
	#[error("{peer} refused the connection: it has not accepted this instance as a peer (it may have unpaired); pair again")]
	Refused { peer: String },
	#[error("could not reach {peer}: {reason}")]
	Unreachable { peer: String, reason: String },
	#[error("{peer} did not answer within {seconds}s")]
	Timeout { peer: String, seconds: u64 },
	#[error("{peer} is shutting down")]
	RemoteShutdown { peer: String },
	#[error("the connection to {peer} failed: {reason}")]
	Transport { peer: String, reason: String },
	#[error("{peer} answered: {error}")]
	Remote { peer: String, error: ErrorBody },
	#[error("{0}")]
	Invalid(String),
	#[error("{0:#}")]
	Local(#[from] anyhow::Error),
}

impl LinkError {
	/// A stable word for the kind of failure; the remote's own when it answered with one.
	pub fn code(&self) -> &str {
		match self {
			Self::NotAPeer(_) => "not_a_peer",
			Self::Refused { .. } => "refused",
			Self::Unreachable { .. } => "unreachable",
			Self::Timeout { .. } => "timeout",
			Self::RemoteShutdown { .. } => "remote_shutdown",
			Self::Transport { .. } => "transport",
			Self::Remote { error, .. } => error.code.as_deref().unwrap_or("remote"),
			Self::Invalid(_) => "invalid",
			Self::Local(_) => "internal",
		}
	}
}

/// A one-way message as it arrived.
#[derive(Debug, Clone)]
pub struct PeerPush {
	pub from: EndpointId,
	pub push: Push,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PathKind {
	/// Straight to the peer's address.
	Direct,
	/// Through a relay server.
	Relay,
	Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PathReport {
	pub kind: PathKind,
	/// The peer's socket address, or the relay's URL.
	pub addr: String,
	/// Whether iroh is sending application data on this path.
	pub selected: bool,
	/// The transport's own round-trip estimate for the path, in microseconds.
	pub rtt_us: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PingReport {
	pub id: EndpointId,
	/// The display name the peer answered with.
	pub name: String,
	/// Round trip of the ping request, in microseconds.
	pub rtt_us: u64,
	/// How long connecting took, when this ping had to connect first.
	pub connect_us: Option<u64>,
	/// The connection's open paths as iroh reports them.
	pub paths: Vec<PathReport>,
}

impl PingReport {
	pub fn selected_path(&self) -> Option<&PathReport> {
		self.paths.iter().find(|path| path.selected)
	}
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Status {
	pub id: EndpointId,
	pub name: String,
	/// The relay other instances reach this one through, once connected to it.
	pub relay: Option<String>,
	/// Addresses this endpoint may be dialled at directly.
	pub addrs: Vec<SocketAddr>,
	/// Peers with an open connection.
	pub connected: Vec<EndpointId>,
}

impl Status {
	/// The address to offer in a URL. Meaningful on the host the endpoint runs on.
	pub fn hint(&self) -> Option<SocketAddr> {
		net::local_hint(self.addrs.iter().copied(), net::outbound_ip())
	}
}

#[derive(Clone)]
pub struct Link(Arc<Inner>);

struct Inner {
	endpoint: Endpoint,
	config: NetConfig,
	state: StateDir,
	peers: PeerStore,
	invites: InviteStore,
	/// The connection requests to each peer go out on; either side may have dialled it.
	conns: Mutex<HashMap<EndpointId, Connection>>,
	/// One dial per peer at a time, so concurrent requests share its connection.
	dials: Mutex<HashMap<EndpointId, Arc<tokio::sync::Mutex<()>>>>,
	next_id: AtomicU64,
	pushes: broadcast::Sender<PeerPush>,
	tasks: TaskTracker,
	cancel: CancellationToken,
}

impl Link {
	pub async fn start(state: &StateDir, config: NetConfig, mode: Mode) -> anyhow::Result<Self> {
		let secret_key = state.secret_key()?;
		let alpns = match mode {
			Mode::Serve => vec![ALPN_LINK.to_vec(), ALPN_PAIR.to_vec()],
			Mode::Dial => Vec::new(),
		};
		let endpoint = net::bind(secret_key, &config, alpns).await?;
		let link = Self(Arc::new(Inner {
			endpoint,
			config,
			state: state.clone(),
			peers: state.peers(),
			invites: state.invites(),
			conns: Mutex::default(),
			dials: Mutex::default(),
			next_id: AtomicU64::new(1),
			pushes: broadcast::channel(PUSH_BUFFER).0,
			tasks: TaskTracker::new(),
			cancel: CancellationToken::new(),
		}));
		if mode == Mode::Serve {
			let accepting = link.clone();
			link.0.tasks.spawn(async move { accepting.accept_loop().await });
		}
		Ok(link)
	}

	pub fn id(&self) -> EndpointId {
		self.0.endpoint.id()
	}

	pub fn peers(&self) -> &PeerStore {
		&self.0.peers
	}

	pub fn invites(&self) -> &InviteStore {
		&self.0.invites
	}

	/// One-way messages from peers, from now on.
	pub fn pushes(&self) -> broadcast::Receiver<PeerPush> {
		self.0.pushes.subscribe()
	}

	/// Resolves once this endpoint is connected to a relay, so that others can find it by id.
	pub async fn online(&self) {
		self.0.endpoint.online().await;
	}

	pub fn status(&self) -> anyhow::Result<Status> {
		let addr = self.0.endpoint.addr();
		let mut addrs: Vec<SocketAddr> = addr.ip_addrs().copied().collect();
		for bound in self.0.endpoint.bound_sockets() {
			if !bound.ip().is_unspecified() && !addrs.contains(&bound) {
				addrs.push(bound);
			}
		}
		let conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		let mut connected: Vec<EndpointId> = conns
			.iter()
			.filter(|(_, conn)| conn.close_reason().is_none())
			.map(|(id, _)| *id)
			.collect();
		connected.sort();
		Ok(Status {
			id: self.id(),
			name: self.0.state.name()?,
			relay: addr.relay_urls().next().map(ToString::to_string),
			addrs,
			connected,
		})
	}

	/// Redeems the invite in `url` at the instance it names. On acceptance each side has
	/// recorded the other as a peer.
	pub async fn pair(&self, url: &KnowUrl) -> Result<Peer, LinkError> {
		let token = pairing_token(url, self.id())?.to_owned();
		let label = url.instance.fmt_short().to_string();

		let mut addrs = Vec::new();
		for hint in &url.hints {
			match tokio::net::lookup_host(hint.as_str()).await {
				Ok(resolved) => addrs.extend(resolved.map(TransportAddr::Ip)),
				Err(err) => warn!(%hint, %err, "cannot resolve the hint; looking the instance up by its id"),
			}
		}
		let hinted = addrs.clone();
		let conn = self.dial(EndpointAddr::from_parts(url.instance, addrs), ALPN_PAIR, &label).await?;

		let params = PairParams {
			token,
			name: self.0.state.name()?,
		};
		let answer = self.exchange(&conn, &label, op::PAIR, &params).await;
		let paired = match answer {
			Ok(value) => self.record_pairing(&conn, value, hinted),
			Err(err) => Err(err),
		};
		conn.close(VarInt::from_u32(close::DONE), b"");
		paired
	}

	fn record_pairing(&self, conn: &Connection, answer: Value, hinted: Vec<TransportAddr>) -> Result<Peer, LinkError> {
		let remote = conn.remote_id();
		let info: InstanceInfo = serde_json::from_value(answer).context("the other instance sent an unreadable answer")?;
		let name = clean_name(&info.name).unwrap_or_else(|| remote.fmt_short().to_string());
		// The id is the one the connection authenticated, whatever the answer claims.
		self.0.peers.accept(remote, &name, now())?;
		self.0.peers.note_addrs(remote, path_addrs(conn).into_iter().chain(hinted))?;
		info!(peer = %remote.fmt_short(), %name, "paired");
		Ok(self.0.peers.get(remote)?.context("the peer was removed while pairing")?)
	}

	/// Sends a request to an accepted peer and returns its result.
	///
	/// One attempt: when the connection fails underneath it, the peer may or may not have acted
	/// on the request, and only the caller knows whether asking twice is harmless. The failed
	/// connection is given up, so asking again dials afresh.
	pub async fn request(&self, peer: EndpointId, op: &str, params: impl Serialize) -> Result<Value, LinkError> {
		let peer = self.peer(peer)?;
		Ok(self.call(&peer, op, &params, Attempts::One).await?.1)
	}

	/// Sends a one-way message to an accepted peer. Returns once the peer's endpoint has
	/// received it; there is no word on what the peer made of it.
	pub async fn push(&self, peer: EndpointId, push: Push) -> Result<(), LinkError> {
		let peer = self.peer(peer)?;
		let label = label(&peer);
		let (conn, _) = self.connection(&peer).await?;
		let sent = async {
			let mut send = conn.open_uni().await?;
			write_frame(&mut send, &Frame::Push(push)).await?;
			send.finish()?;
			// Without this a message to a peer that has just refused or left would vanish
			// unnoticed: writing only hands it to the transport.
			if send.stopped().await?.is_some() {
				anyhow::bail!("the peer would not take the message");
			}
			anyhow::Ok(())
		};
		match timeout(REQUEST_TIMEOUT, sent).await {
			Ok(Ok(())) => Ok(()),
			Ok(Err(err)) => Err(explain(&conn, &label, err)),
			Err(_) => Err(LinkError::Timeout {
				peer: label,
				seconds: REQUEST_TIMEOUT.as_secs(),
			}),
		}
	}

	pub async fn ping(&self, peer: EndpointId) -> Result<PingReport, LinkError> {
		let peer = self.peer(peer)?;
		let (conn, answer, timing) = self.call(&peer, op::PING, &(), Attempts::AgainIfStale).await?;
		let info: InstanceInfo = serde_json::from_value(answer).context("the peer sent an unreadable answer")?;
		self.remember_addrs(&conn);
		Ok(PingReport {
			id: peer.id,
			name: clean_name(&info.name).unwrap_or_default(),
			rtt_us: micros(timing.round_trip),
			connect_us: timing.connect.map(micros),
			paths: path_reports(&conn),
		})
	}

	/// Closes connections to instances that are no longer peers. Their next request would be
	/// refused anyway; this ends what they still have open.
	pub fn drop_unaccepted(&self) {
		let mut conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		conns.retain(|id, conn| {
			let keep = self.is_accepted(*id);
			if !keep {
				info!(peer = %id.fmt_short(), "closing the connection to a removed peer");
				conn.close(VarInt::from_u32(close::NOT_ACCEPTED), b"not an accepted peer");
			}
			keep
		});
	}

	/// Stops accepting, tells connected peers, and waits for what is in flight.
	pub async fn shutdown(&self) {
		self.0.cancel.cancel();
		let conns: Vec<Connection> = self
			.0
			.conns
			.lock()
			.unwrap_or_else(PoisonError::into_inner)
			.drain()
			.map(|(_, conn)| conn)
			.collect();
		for conn in conns {
			conn.close(VarInt::from_u32(close::SHUTDOWN), b"shutting down");
		}
		self.0.endpoint.close().await;
		self.0.tasks.close();
		if timeout(SHUTDOWN_TIMEOUT, self.0.tasks.wait()).await.is_err() {
			warn!("some connections did not finish in time");
		}
	}

	fn peer(&self, id: EndpointId) -> Result<Peer, LinkError> {
		self.0.peers.get(id)?.ok_or_else(|| LinkError::NotAPeer(id.fmt_short().to_string()))
	}

	/// Unreadable peer records admit nobody.
	fn is_accepted(&self, id: EndpointId) -> bool {
		match self.0.peers.get(id) {
			Ok(peer) => peer.is_some(),
			Err(err) => {
				warn!(err = %format!("{err:#}"), "cannot read the peer records; refusing");
				false
			}
		}
	}

	fn live(&self, peer: EndpointId) -> Option<Connection> {
		let conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		conns.get(&peer).filter(|conn| conn.close_reason().is_none()).cloned()
	}

	/// Makes `conn` the connection requests to its peer go out on, unless a better one is open.
	///
	/// Two instances that dial each other at the same moment end up with two connections. Both
	/// keep the one dialled by the lower instance id, so both stop using the other, which is
	/// then closed once what was in flight on it has finished (see `serve_link`).
	fn register(&self, conn: &Connection) {
		let dialler = |conn: &Connection| match conn.side() {
			Side::Client => self.id(),
			Side::Server => conn.remote_id(),
		};
		let mut conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		let outranked = conns
			.get(&conn.remote_id())
			.is_some_and(|current| current.close_reason().is_none() && dialler(current) < dialler(conn));
		if !outranked {
			conns.insert(conn.remote_id(), conn.clone());
		}
	}

	fn is_current(&self, conn: &Connection) -> bool {
		let conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		conns
			.get(&conn.remote_id())
			.is_some_and(|current| current.stable_id() == conn.stable_id())
	}

	fn forget(&self, conn: &Connection) {
		let mut conns = self.0.conns.lock().unwrap_or_else(PoisonError::into_inner);
		if conns
			.get(&conn.remote_id())
			.is_some_and(|current| current.stable_id() == conn.stable_id())
		{
			conns.remove(&conn.remote_id());
		}
	}

	/// Stops using `conn` and ends it, so that a connection given up on does not stay open.
	fn discard(&self, conn: &Connection) {
		self.forget(conn);
		conn.close(VarInt::from_u32(close::DONE), b"");
	}

	fn remember_addrs(&self, conn: &Connection) {
		if let Err(err) = self.0.peers.note_addrs(conn.remote_id(), path_addrs(conn)) {
			debug!(err = %format!("{err:#}"), "cannot record where the peer was reached");
		}
	}

	/// The open connection to `peer`, dialling when there is none; with how long the dial took
	/// when one was needed.
	async fn connection(&self, peer: &Peer) -> Result<(Connection, Option<Duration>), LinkError> {
		if let Some(conn) = self.live(peer.id) {
			return Ok((conn, None));
		}
		let gate = {
			let mut dials = self.0.dials.lock().unwrap_or_else(PoisonError::into_inner);
			dials.entry(peer.id).or_default().clone()
		};
		let _dialling = gate.lock().await;
		if let Some(conn) = self.live(peer.id) {
			return Ok((conn, None));
		}
		let started = Instant::now();
		let addr = EndpointAddr::from_parts(peer.id, peer.transport_addrs());
		let conn = self.dial(addr, ALPN_LINK, &label(peer)).await?;
		let took = started.elapsed();
		debug!(peer = %peer.id.fmt_short(), ?took, "connected");
		self.register(&conn);
		let serving = self.clone();
		let served = conn.clone();
		let span = info_span!("link", peer = %peer.id.fmt_short(), dialled = true);
		self.0.tasks.spawn(async move { serving.serve_link(served).await }.instrument(span));
		Ok((conn, Some(took)))
	}

	async fn dial(&self, addr: EndpointAddr, alpn: &[u8], label: &str) -> Result<Connection, LinkError> {
		if addr.addrs.is_empty() && !self.0.config.lookup {
			return Err(LinkError::Unreachable {
				peer: label.to_owned(),
				reason: "no address is known for it and lookup by id is off; use a URL with a hint, or run without --no-lookup".into(),
			});
		}
		match timeout(DIAL_TIMEOUT, self.0.endpoint.connect(addr, alpn)).await {
			Ok(Ok(conn)) => Ok(conn),
			Ok(Err(err)) => Err(LinkError::Unreachable {
				peer: label.to_owned(),
				reason: format!("{err:#}; check that `know-link run` is running there"),
			}),
			Err(_) => Err(LinkError::Unreachable {
				peer: label.to_owned(),
				reason: format!(
					"no connection within {}s; check that `know-link run` is running there and that this machine is online",
					DIAL_TIMEOUT.as_secs()
				),
			}),
		}
	}

	/// One request to `peer`. With [`Attempts::AgainIfStale`], a connection that was open
	/// before and fails now is replaced once: the peer may have restarted since it was used.
	async fn call(
		&self,
		peer: &Peer,
		op: &str,
		params: &impl Serialize,
		attempts: Attempts,
	) -> Result<(Connection, Value, Timing), LinkError> {
		let label = label(peer);
		let mut may_retry = attempts == Attempts::AgainIfStale;
		loop {
			let (conn, connect) = self.connection(peer).await?;
			let sent = Instant::now();
			match self.exchange(&conn, &label, op, params).await {
				Ok(value) => {
					return Ok((
						conn,
						value,
						Timing {
							connect,
							round_trip: sent.elapsed(),
						},
					));
				}
				Err(err @ (LinkError::Transport { .. } | LinkError::RemoteShutdown { .. })) if connect.is_none() && may_retry => {
					debug!(peer = %peer.id.fmt_short(), %err, "the connection had gone bad; dialling again");
					self.discard(&conn);
					may_retry = false;
				}
				Err(err) => {
					if matches!(
						err,
						LinkError::Refused { .. } | LinkError::RemoteShutdown { .. } | LinkError::Transport { .. }
					) {
						self.discard(&conn);
					}
					return Err(err);
				}
			}
		}
	}

	/// Sends one request on a new stream of `conn` and waits for its response.
	async fn exchange(&self, conn: &Connection, label: &str, op: &str, params: &impl Serialize) -> Result<Value, LinkError> {
		let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
		let req = Request::new(op, params).map_err(|err| LinkError::Invalid(err.to_string()))?;
		let frame = Frame::Request { id, req };
		let answered = async {
			let (mut send, mut recv) = conn.open_bi().await?;
			write_frame(&mut send, &frame).await?;
			send.finish()?;
			read_frame(&mut recv, MAX_FRAME)
				.await?
				.context("the stream ended without a response")
		};
		match timeout(REQUEST_TIMEOUT, answered).await {
			Err(_) => Err(LinkError::Timeout {
				peer: label.to_owned(),
				seconds: REQUEST_TIMEOUT.as_secs(),
			}),
			Ok(Err(err)) => Err(explain(conn, label, err)),
			Ok(Ok(Frame::Response { id: answered, result })) if answered == id => result.map_err(|error| LinkError::Remote {
				peer: label.to_owned(),
				error,
			}),
			Ok(Ok(_)) => Err(LinkError::Transport {
				peer: label.to_owned(),
				reason: "it sent something other than the response".into(),
			}),
		}
	}

	async fn accept_loop(self) {
		loop {
			let incoming = tokio::select! {
				() = self.0.cancel.cancelled() => break,
				incoming = self.0.endpoint.accept() => incoming,
			};
			let Some(incoming) = incoming else { break };
			let link = self.clone();
			self.0.tasks.spawn(async move { link.handle_incoming(incoming).await });
		}
	}

	async fn handle_incoming(self, incoming: Incoming) {
		let conn = match timeout(HANDSHAKE_TIMEOUT, incoming.into_future()).await {
			Ok(Ok(conn)) => conn,
			Ok(Err(err)) => return debug!(%err, "an incoming connection failed its handshake"),
			Err(_) => return debug!("an incoming connection did not finish its handshake"),
		};
		let remote = conn.remote_id();
		if conn.alpn() == ALPN_PAIR {
			let span = info_span!("pair", remote = %remote.fmt_short());
			return self.serve_pair(conn).instrument(span).await;
		}
		if !self.is_accepted(remote) {
			warn!(remote = %remote, "refused a connection from an instance that is not a peer");
			return conn.close(VarInt::from_u32(close::NOT_ACCEPTED), b"not an accepted peer");
		}
		self.register(&conn);
		self.remember_addrs(&conn);
		let span = info_span!("link", peer = %remote.fmt_short(), dialled = false);
		self.serve_link(conn).instrument(span).await;
	}

	/// The pairing exchange: one request, answered, then the connection ends.
	async fn serve_pair(&self, conn: Connection) {
		let exchange = async {
			let (mut send, mut recv) = conn.accept_bi().await?;
			let frame = read_frame(&mut recv, MAX_PAIR_FRAME)
				.await?
				.context("the stream ended without a request")?;
			let Frame::Request { id, req } = frame else {
				anyhow::bail!("expected a request");
			};
			let result = self.answer_pair(&conn, &req);
			write_frame(&mut send, &Frame::Response { id, result }).await?;
			send.finish()?;
			// The dialler closes once it has read the answer.
			conn.closed().await;
			anyhow::Ok(())
		};
		match timeout(PAIR_TIMEOUT, exchange).await {
			Ok(Ok(())) => {}
			Ok(Err(err)) => debug!(err = %format!("{err:#}"), "the pairing exchange failed"),
			Err(_) => debug!("the pairing exchange timed out"),
		}
		conn.close(VarInt::from_u32(close::DONE), b"");
	}

	fn answer_pair(&self, conn: &Connection, req: &Request) -> Result<Value, ErrorBody> {
		let remote = conn.remote_id();
		if req.op() != op::PAIR {
			return Err(ErrorBody::new(code::UNSUPPORTED, "only link.pair is answered before pairing"));
		}
		let params: PairParams = req
			.params()
			.map_err(|err| ErrorBody::new(code::BAD_REQUEST, format!("link.pair: {err}")))?;
		let name = clean_name(&params.name)
			.ok_or_else(|| ErrorBody::new(code::BAD_REQUEST, "link.pair: the name needs at least one visible character"))?;

		if let Err(err) = self.0.invites.redeem(&params.token, now()) {
			let code = match &err {
				RedeemError::Unknown => code::INVITE_UNKNOWN,
				RedeemError::Expired => code::INVITE_EXPIRED,
				RedeemError::UsedUp => code::INVITE_USED,
				RedeemError::Store(_) => return Err(internal("redeeming an invite", &err)),
			};
			warn!(remote = %remote, %name, reason = code, "refused a pairing attempt");
			return Err(ErrorBody::new(code, err.to_string()));
		}
		self.0
			.peers
			.accept(remote, &name, now())
			.map_err(|err| internal("recording a peer", &err))?;
		self.remember_addrs(conn);
		info!(peer = %remote, %name, "paired: accepted a new peer");

		let me = InstanceInfo {
			id: self.id(),
			name: self.0.state.name().map_err(|err| internal("reading the name", &err))?,
		};
		serde_json::to_value(me).map_err(|err| internal("encoding the answer", &err))
	}

	/// Serves what the peer opens on `conn` until the connection ends.
	async fn serve_link(self, conn: Connection) {
		debug!("serving");
		let mut check = interval(SUPERSEDED_CHECK);
		let mut superseded_since: Option<Instant> = None;
		let reason = loop {
			tokio::select! {
				() = self.0.cancel.cancelled() => {
					conn.close(VarInt::from_u32(close::SHUTDOWN), b"shutting down");
					break None;
				}
				_ = check.tick() => {
					// Neither side starts anything on a connection that lost to another (see
					// `register`); once what was in flight has had time to finish, it goes.
					if self.is_current(&conn) {
						superseded_since = None;
					} else if superseded_since.get_or_insert_with(Instant::now).elapsed() >= SUPERSEDED_GRACE {
						debug!("closing a connection that another has replaced");
						conn.close(VarInt::from_u32(close::DONE), b"superseded");
						break None;
					}
				}
				stream = conn.accept_bi() => match stream {
					Ok((send, recv)) => {
						let (link, conn) = (self.clone(), conn.clone());
						self.0.tasks.spawn(async move { link.serve_request(conn, send, recv).await }.in_current_span());
					}
					Err(err) => break Some(err),
				},
				stream = conn.accept_uni() => match stream {
					Ok(recv) => {
						let (link, conn) = (self.clone(), conn.clone());
						self.0.tasks.spawn(async move { link.serve_pushes(conn, recv).await }.in_current_span());
					}
					Err(err) => break Some(err),
				},
			}
		};
		self.forget(&conn);
		match reason {
			Some(reason) => debug!(%reason, "connection ended"),
			None => debug!("connection closed"),
		}
	}

	/// Checked on every stream, not only when the connection is made, so that removing a peer
	/// takes effect on what it already has open.
	fn still_accepted(&self, conn: &Connection) -> bool {
		let accepted = self.is_accepted(conn.remote_id());
		if !accepted {
			warn!("the instance is no longer a peer; closing its connection");
			self.forget(conn);
			conn.close(VarInt::from_u32(close::NOT_ACCEPTED), b"not an accepted peer");
		}
		accepted
	}

	async fn serve_request(self, conn: Connection, mut send: SendStream, mut recv: RecvStream) {
		if !self.still_accepted(&conn) {
			return;
		}
		let (id, req) = match timeout(REQUEST_TIMEOUT, read_frame(&mut recv, MAX_FRAME)).await {
			Ok(Ok(Some(Frame::Request { id, req }))) => (id, req),
			Ok(Ok(_)) => return self.protocol_violation(&conn, "expected a request on a bidirectional stream"),
			Ok(Err(err)) => return self.protocol_violation(&conn, &err.to_string()),
			Err(_) => return debug!("a request did not arrive in time"),
		};
		let result = self.answer(conn.remote_id(), &req);
		debug!(id, op = req.op(), ok = result.is_ok(), "request");
		let written = async {
			write_frame(&mut send, &Frame::Response { id, result }).await?;
			send.finish()?;
			anyhow::Ok(())
		};
		if let Err(err) = written.await {
			debug!(id, err = %format!("{err:#}"), "the response could not be sent");
		}
	}

	fn answer(&self, remote: EndpointId, req: &Request) -> Result<Value, ErrorBody> {
		let answer = match req.op() {
			op::PING => {
				let name = self.0.state.name().map_err(|err| internal("reading the name", &err))?;
				serde_json::to_value(InstanceInfo { id: self.id(), name })
			}
			op::WHOAMI => {
				let peer = self
					.0
					.peers
					.get(remote)
					.map_err(|err| internal("reading the peer records", &err))?
					.ok_or_else(|| ErrorBody::new(code::INTERNAL, "the peer record is gone"))?;
				serde_json::to_value(WhoAmI {
					id: peer.id,
					name: peer.name,
					accepted_at: peer.accepted_at,
				})
			}
			other => {
				return Err(ErrorBody::new(
					code::UNSUPPORTED,
					format!("this instance does not answer `{other}`"),
				));
			}
		};
		answer.map_err(|err| internal("encoding the answer", &err))
	}

	async fn serve_pushes(self, conn: Connection, mut recv: RecvStream) {
		loop {
			if !self.still_accepted(&conn) {
				return;
			}
			match read_frame(&mut recv, MAX_FRAME).await {
				Ok(None) => return,
				Ok(Some(Frame::Push(push))) => {
					debug!(kind = push.kind(), "push");
					// No receiver only means nothing on this instance listens yet.
					let _ = self.0.pushes.send(PeerPush {
						from: conn.remote_id(),
						push,
					});
				}
				Ok(Some(_)) => return self.protocol_violation(&conn, "expected a push on a unidirectional stream"),
				Err(err) => return self.protocol_violation(&conn, &err.to_string()),
			}
		}
	}

	/// A peer that does not speak the protocol is disconnected; it may dial again.
	fn protocol_violation(&self, conn: &Connection, what: &str) {
		if conn.close_reason().is_some() {
			return;
		}
		warn!(what, "protocol violation; closing the connection");
		self.forget(conn);
		conn.close(VarInt::from_u32(close::PROTOCOL), what.as_bytes());
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Attempts {
	One,
	/// For requests that are harmless to make twice.
	AgainIfStale,
}

struct Timing {
	connect: Option<Duration>,
	round_trip: Duration,
}

/// The invite in `url`, if `own` could redeem it. Needs no network, so a command can refuse a
/// useless URL before it starts an endpoint.
pub fn pairing_token(url: &KnowUrl, own: EndpointId) -> Result<&str, LinkError> {
	if url.instance == own {
		return Err(LinkError::Invalid(
			"this invite is this instance's own; redeem it on the other instance".into(),
		));
	}
	url.invite
		.as_deref()
		.ok_or_else(|| LinkError::Invalid("this URL carries no invite; ask for one made with `know-link invite`".into()))
}

fn now() -> OffsetDateTime {
	OffsetDateTime::now_utc()
		.replace_nanosecond(0)
		.unwrap_or_else(|_| OffsetDateTime::now_utc())
}

fn micros(duration: Duration) -> u64 {
	u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

fn label(peer: &Peer) -> String {
	format!("{} ({})", peer.name, peer.id.fmt_short())
}

/// The detail stays in this instance's log; the other side learns only that it failed here.
fn internal(doing: &str, err: &dyn std::fmt::Display) -> ErrorBody {
	warn!(%err, "failed while {doing}");
	ErrorBody::new(code::INTERNAL, "the instance could not complete the request")
}

/// Turns a failed exchange into what happened to the connection, which says more than the
/// stream error does.
fn explain(conn: &Connection, label: &str, err: anyhow::Error) -> LinkError {
	let peer = label.to_owned();
	match conn.close_reason() {
		Some(ConnectionError::ApplicationClosed(closed)) => match u32::try_from(closed.error_code.into_inner()) {
			Ok(close::NOT_ACCEPTED) => LinkError::Refused { peer },
			Ok(close::SHUTDOWN) => LinkError::RemoteShutdown { peer },
			_ => LinkError::Transport {
				peer,
				reason: format!("closed by the other instance: {}", String::from_utf8_lossy(&closed.reason)),
			},
		},
		Some(reason) => LinkError::Transport {
			peer,
			reason: reason.to_string(),
		},
		None => LinkError::Transport {
			peer,
			reason: format!("{err:#}"),
		},
	}
}

fn path_addrs(conn: &Connection) -> Vec<TransportAddr> {
	conn.paths().iter().map(|path| path.remote_addr().clone()).collect()
}

fn path_reports(conn: &Connection) -> Vec<PathReport> {
	let mut reports: Vec<PathReport> = conn
		.paths()
		.iter()
		.map(|path| {
			let (kind, addr) = match path.remote_addr() {
				TransportAddr::Ip(addr) => (PathKind::Direct, addr.to_string()),
				TransportAddr::Relay(url) => (PathKind::Relay, url.to_string()),
				other => (PathKind::Other, other.to_string()),
			};
			PathReport {
				kind,
				addr,
				selected: path.is_selected(),
				rtt_us: micros(path.rtt()),
			}
		})
		.collect();
	reports.sort_by_key(|path| !path.selected);
	reports
}
