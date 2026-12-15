//! The link endpoint: dials and accepts other instances and carries requests between their
//! `knowd`s and this one's. It decides nothing. Who may connect is the peer list `knowd` gives
//! it, and what a request means is for `knowd` to say; the endpoint reads only `link.ping` and
//! `link.whoami`.

use std::{
	collections::{HashMap, HashSet},
	sync::{
		Arc, Mutex, MutexGuard, PoisonError, RwLock,
		atomic::{AtomicU64, Ordering},
	},
	time::Duration,
};

use anyhow::Context;
use iroh::{
	Endpoint, EndpointAddr, EndpointId, RelayUrl, TransportAddr, Watcher,
	endpoint::{Connection, ConnectionError, Incoming, RecvStream, SendStream, Side, VarInt},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
	sync::{Semaphore, mpsc},
	time::{Instant, interval, sleep, timeout, timeout_at},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{Instrument, debug, info, info_span, warn};

use crate::{
	frame::{ErrorBody, Frame, MAX_FRAME, Request, read_frame, response_value, write_frame},
	knowd::{BoxFuture, Handler, Knowd},
	lan::{AskError, Lan, Sighting},
	net::{self, Bound, Exposure, NetConfig, Relays},
	proto::{ALPN_LINK, ALPN_PAIR, Alpn, Described, Discovery, InstanceInfo, LinkPeer, Origin, Seen, SendParams, close, code, op},
	reached::{Reached, format_addr},
	state::{InstanceName, NameSource, StateDir, clean_name},
};

const DIAL_TIMEOUT: Duration = Duration::from_secs(20);
const PING_TIMEOUT: Duration = Duration::from_secs(30);
/// A request frame has this long to arrive once its stream is open.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(3);
/// The most `knowd` can ask a `link.send` to wait.
const MAX_SEND_TIMEOUT: Duration = Duration::from_secs(300);
/// A stranger has this long to send its one request.
const PAIR_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// And this long to take the answer and close.
const PAIR_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
/// What `peer.pair` needs, many times over.
const MAX_PAIR_FRAME: usize = 64 * 1024;
/// Strangers served at once; the rest are turned away until one is done.
const MAX_PAIRING: usize = 32;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const UPKEEP: Duration = Duration::from_secs(15);
/// Longer than `knowd` waits for an answer, so nothing is in flight when a replaced connection
/// goes.
const SUPERSEDED_GRACE: Duration = Duration::from_secs(45);
/// Addresses change in bursts when the network does.
const ADDR_SETTLE: Duration = Duration::from_secs(1);

#[derive(Debug, thiserror::Error)]
pub enum LinkError {
	#[error("{0} is not a peer of this instance: knowd decides who is, and it has not listed it")]
	NotAPeer(String),
	#[error("{peer} refused the connection: it does not have this instance as a peer (it may have removed it)")]
	Refused { peer: String },
	#[error("{peer}'s endpoint is up without its knowd, so it has no peer list to answer from yet")]
	NotReady { peer: String },
	#[error("could not reach {peer}: {reason}")]
	Unreachable { peer: String, reason: String },
	#[error("{peer} did not answer in time")]
	Timeout { peer: String },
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
	/// The code `knowd` and the control socket are answered with. Of a failed `link.send`:
	/// `unreachable` when nothing was sent, `not_accepted` when the other instance turned this
	/// one away because this one is not its peer, `not_ready` when it turned this one away for
	/// having no peer list yet — which says nothing about the peering — and `timeout` and `lost`
	/// when the request went out and no response was read.
	pub fn code(&self) -> &str {
		match self {
			Self::Unreachable { .. } => code::UNREACHABLE,
			Self::Refused { .. } => code::NOT_ACCEPTED,
			Self::NotReady { .. } => code::NOT_READY,
			Self::Timeout { .. } => code::TIMEOUT,
			Self::RemoteShutdown { .. } | Self::Transport { .. } => code::LOST,
			Self::Remote { error, .. } => error.code.as_deref().unwrap_or("remote"),
			Self::NotAPeer(_) | Self::Invalid(_) => code::BAD_REQUEST,
			Self::Local(_) => code::INTERNAL,
		}
	}

	fn body(&self) -> ErrorBody {
		ErrorBody::new(self.code(), self.to_string())
	}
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
pub struct PeerStatus {
	pub id: EndpointId,
	/// The name `knowd` has for it.
	pub name: String,
	pub connected: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Status {
	pub id: EndpointId,
	pub name: String,
	/// Whether the name was chosen or derived from the host name at first run.
	pub name_source: NameSource,
	/// The sockets the endpoint listens on.
	pub bound: Vec<String>,
	/// Which ways to be found or reached from beyond the local network are on.
	pub exposure: Exposure,
	/// The relays other instances reach this one through, once connected to one.
	pub relays: Vec<String>,
	/// Addresses this endpoint may be dialled at directly, best first: what `knowd` puts in
	/// the URLs it gives out.
	pub hints: Vec<String>,
	/// Addresses of this machine that belong to the internet at large, not to a local network.
	/// The endpoint listens on them; they are hints only when it reaches out.
	pub public_addrs: Vec<String>,
	/// The peers `knowd` listed last.
	pub peers: Vec<PeerStatus>,
}

#[derive(Clone)]
pub struct Link(Arc<Inner>);

struct Inner {
	endpoint: Endpoint,
	config: NetConfig,
	lan: Lan,
	state: StateDir,
	reached: Reached,
	knowd: Knowd,
	/// The peer list `knowd` gave last: who is accepted on [`ALPN_LINK`]. Written only while
	/// `conns` is held, so that a connection is never registered against a list that has just
	/// dropped its peer.
	gate: RwLock<Gate>,
	conns: Mutex<Conns>,
	/// One dial per peer at a time, so concurrent requests share its connection.
	dials: Mutex<HashMap<EndpointId, Arc<tokio::sync::Mutex<()>>>>,
	pairing: Semaphore,
	next_id: AtomicU64,
	tasks: TaskTracker,
	cancel: CancellationToken,
}

/// The connections to peers, all on [`ALPN_LINK`].
#[derive(Default)]
struct Conns {
	/// The one requests to each peer go out on; either side may have dialled it.
	current: HashMap<EndpointId, Connection>,
	/// Every open one. A peer has two for a while when both sides dialled at once.
	open: HashMap<EndpointId, Vec<Connection>>,
	/// The peers `knowd` was told are connected.
	announced: HashSet<EndpointId>,
}

/// Who `knowd` says is a peer, and whether it has said at all. The two are one value behind one
/// lock so that a refusal and its reason are read together.
#[derive(Default)]
struct Gate {
	peers: HashMap<EndpointId, LinkPeer>,
	/// Whether `knowd` has ever listed its peers here. Until it has, the gate is empty because
	/// nothing has filled it, not because nobody is a peer, and the two must be told apart: a
	/// receiver reads a close as not a peer as the source's answer about its subscription. A
	/// knowd that goes away afterwards leaves the list it gave in force (see `knowd.rs`), so this
	/// is false only between this endpoint's start and the first list.
	listed: bool,
}

impl Gate {
	fn admit(&self, id: EndpointId) -> Result<&LinkPeer, Refusal> {
		self.peers.get(&id).ok_or(Refusal { listed: self.listed })
	}
}

/// An instance the gate kept out, with what the gate was when it did.
#[derive(Clone, Copy, Debug)]
struct Refusal {
	/// Whether `knowd` had listed its peers: if not, the refusal says nothing about the instance.
	listed: bool,
}

impl Link {
	/// Binds the endpoint and starts accepting. Nobody is accepted on [`ALPN_LINK`] until
	/// `knowd` has attached and listed its peers.
	pub async fn start(state: &StateDir, config: NetConfig, knowd: Knowd) -> anyhow::Result<Self> {
		let secret_key = state.secret_key()?;
		let alpns = vec![ALPN_LINK.to_vec(), ALPN_PAIR.to_vec()];
		let Bound { endpoint, lan, sightings } = net::bind(secret_key, &config, alpns).await?;
		let link = Self(Arc::new(Inner {
			endpoint,
			config,
			lan,
			state: state.clone(),
			reached: state.reached(),
			knowd,
			gate: RwLock::default(),
			conns: Mutex::default(),
			dials: Mutex::default(),
			pairing: Semaphore::new(MAX_PAIRING),
			next_id: AtomicU64::new(1),
			tasks: TaskTracker::new(),
			cancel: CancellationToken::new(),
		}));
		link.0.tasks.spawn(link.clone().accept_loop());
		link.0.tasks.spawn(link.clone().watch_addr());
		link.0.tasks.spawn(link.clone().watch_lan(sightings));
		Ok(link)
	}

	pub fn id(&self) -> EndpointId {
		self.0.endpoint.id()
	}

	/// Resolves once this endpoint is connected to a relay. Never, when it uses none.
	pub async fn online(&self) {
		self.0.endpoint.online().await;
	}

	/// The display name was changed on disk: `knowd` is told.
	pub fn described_changed(&self) {
		self.0.knowd.described_changed();
	}

	pub fn status(&self) -> Status {
		let described = self.describe();
		let mut public_addrs: Vec<String> = self
			.0
			.endpoint
			.addr()
			.ip_addrs()
			.map(|addr| addr.ip())
			.filter(|ip| !ip.is_unspecified() && !net::is_local(*ip))
			.map(|ip| ip.to_string())
			.collect();
		public_addrs.sort();
		public_addrs.dedup();
		let conns = self.conns();
		let mut peers: Vec<PeerStatus> = self
			.gate()
			.peers
			.values()
			.map(|peer| PeerStatus {
				id: peer.id,
				name: peer.name.clone(),
				connected: conns.announced.contains(&peer.id),
			})
			.collect();
		peers.sort_by(|a, b| (&a.name, a.id).cmp(&(&b.name, b.id)));
		Status {
			id: described.id,
			name: described.name,
			name_source: self.name().source,
			bound: self.0.endpoint.bound_sockets().iter().map(ToString::to_string).collect(),
			exposure: Exposure::of(&self.0.config, self.0.lan.status()),
			relays: described.relays,
			hints: described.hints,
			public_addrs,
			peers,
		}
	}

	/// Measures the round trip to the peer a person names: by its id, the start of its id, or
	/// the name `knowd` has for it.
	pub async fn ping(&self, needle: &str) -> Result<PingReport, LinkError> {
		let peer = self.find_peer(needle)?;
		let label = label(&peer);
		let deadline = Instant::now() + PING_TIMEOUT;
		// Harmless to ask twice, so a connection that was open before and fails now is replaced
		// once: the peer may have restarted since it was used.
		let mut may_retry = true;
		loop {
			let (conn, connect) = self.connection(&peer, Vec::new(), deadline).await?;
			let sent = Instant::now();
			let ping = Request::new(op::PING, ()).map_err(|err| LinkError::Invalid(err.to_string()))?;
			match self.exchange(&conn, &label, ping, deadline).await {
				Ok(answer) => {
					let round_trip = sent.elapsed();
					self.answered(&conn);
					let answer = answer.map_err(|error| LinkError::Remote {
						peer: label.clone(),
						error,
					})?;
					let info: InstanceInfo = serde_json::from_value(answer).context("the peer sent an unreadable answer")?;
					return Ok(PingReport {
						id: peer.id,
						name: clean_name(&info.name).unwrap_or_default(),
						rtt_us: micros(round_trip),
						connect_us: connect.map(micros),
						paths: path_reports(&conn),
					});
				}
				Err(err) => {
					let broken = matches!(
						err,
						LinkError::Refused { .. }
							| LinkError::NotReady { .. }
							| LinkError::RemoteShutdown { .. }
							| LinkError::Transport { .. }
					);
					if broken {
						self.discard(&conn);
					}
					let stale = matches!(err, LinkError::RemoteShutdown { .. } | LinkError::Transport { .. }) && connect.is_none();
					if !(stale && may_retry) {
						return Err(err);
					}
					debug!(peer = %peer.id.fmt_short(), %err, "the connection had gone bad; dialling again");
					may_retry = false;
				}
			}
		}
	}

	/// Stops accepting, tells connected peers, and waits for what is in flight.
	pub async fn shutdown(&self) {
		self.0.cancel.cancel();
		self.0.lan.stop();
		let open: Vec<Connection> = self.conns().open.values().flatten().cloned().collect();
		for conn in open {
			conn.close(VarInt::from_u32(close::SHUTDOWN), b"shutting down");
		}
		self.0.endpoint.close().await;
		self.0.tasks.close();
		if timeout(SHUTDOWN_TIMEOUT, self.0.tasks.wait()).await.is_err() {
			warn!("some connections did not finish in time");
		}
	}

	fn conns(&self) -> MutexGuard<'_, Conns> {
		self.0.conns.lock().unwrap_or_else(PoisonError::into_inner)
	}

	fn gate(&self) -> std::sync::RwLockReadGuard<'_, Gate> {
		self.0.gate.read().unwrap_or_else(PoisonError::into_inner)
	}

	/// Closes a connection this endpoint will not serve, saying which of the two reasons it is:
	/// not a peer, or no peer list here yet. The second is no answer about the other instance,
	/// and a receiver that reads it as one stops a subscription nobody revoked. The reason is the
	/// one the decision was taken on: the gate read again could hold a list that came since, and
	/// would turn a refusal taken for want of one into a revocation.
	fn turn_away(&self, conn: &Connection, refused: Refusal) {
		if refused.listed {
			conn.close(VarInt::from_u32(close::NOT_ACCEPTED), b"not a peer");
		} else {
			conn.close(VarInt::from_u32(close::NOT_READY), b"knowd has not listed its peers yet");
		}
	}

	fn name(&self) -> InstanceName {
		self.0.state.name().unwrap_or_else(|err| {
			warn!(err = %format!("{err:#}"), "cannot read the display name; using the instance id");
			InstanceName {
				name: self.id().fmt_short().to_string(),
				source: NameSource::Derived,
			}
		})
	}

	/// The peer `id` is, or why it is not let in, read from one look at the gate.
	fn admit(&self, id: EndpointId) -> Result<LinkPeer, Refusal> {
		self.gate().admit(id).cloned()
	}

	fn peer(&self, id: EndpointId) -> Result<LinkPeer, LinkError> {
		self.admit(id).map_err(|_| LinkError::NotAPeer(id.fmt_short().to_string()))
	}

	fn is_peer(&self, id: EndpointId) -> bool {
		self.gate().admit(id).is_ok()
	}

	fn find_peer(&self, needle: &str) -> Result<LinkPeer, LinkError> {
		if let Ok(id) = needle.parse::<EndpointId>() {
			return self.peer(id);
		}
		let lowered = needle.to_ascii_lowercase();
		let gate = self.gate();
		let mut matches = gate
			.peers
			.values()
			.filter(|peer| peer.name == needle || (!lowered.is_empty() && peer.id.to_string().starts_with(&lowered)));
		match (matches.next(), matches.count()) {
			(None, _) => Err(LinkError::Invalid(format!(
				"no peer has the id or name `{needle}`; `know-link status` lists them"
			))),
			(Some(peer), 0) => Ok(peer.clone()),
			(Some(_), more) => Err(LinkError::Invalid(format!(
				"`{needle}` matches {} peers; give more of the instance id",
				more + 1
			))),
		}
	}

	/// Carries a request of `knowd`'s to another instance and returns the response it read.
	/// A refusal by that instance is a response like any other.
	async fn send(&self, params: SendParams) -> Result<Value, LinkError> {
		let req = Request::from_value(params.req).map_err(|err| LinkError::Invalid(format!("link.send: {err}")))?;
		if params.timeout_ms == 0 {
			return Err(LinkError::Invalid("link.send: timeout_ms must be positive".into()));
		}
		if params.to == self.id() {
			return Err(LinkError::Invalid("link.send: `to` is this instance".into()));
		}
		let deadline = Instant::now() + Duration::from_millis(params.timeout_ms).min(MAX_SEND_TIMEOUT);
		let given = self.resolve(&params.hints, &params.relays).await;

		let response = match params.alpn {
			Alpn::Link => {
				let peer = self.peer(params.to)?;
				let label = label(&peer);
				let (conn, _) = self.connection(&peer, given, deadline).await?;
				let outcome = self.exchange(&conn, &label, req, deadline).await;
				match &outcome {
					Ok(_) => self.answered(&conn),
					Err(
						LinkError::Refused { .. }
						| LinkError::NotReady { .. }
						| LinkError::RemoteShutdown { .. }
						| LinkError::Transport { .. },
					) => self.discard(&conn),
					Err(_) => {}
				}
				outcome?
			}
			// To anyone, on a connection of its own that ends with the answer.
			Alpn::Pair => {
				let label = params.to.fmt_short().to_string();
				let conn = self
					.dial(EndpointAddr::from_parts(params.to, given), ALPN_PAIR, &label, deadline)
					.await?;
				let outcome = self.exchange(&conn, &label, req, deadline).await;
				conn.close(VarInt::from_u32(close::DONE), b"");
				outcome?
			}
		};
		Ok(json!({ "response": response_value(&response) }))
	}

	/// Addresses as `knowd` gives them (`host:port`, relay URLs) in the form the endpoint dials.
	/// One that cannot be used is left out: the instance may still be reached by the others.
	async fn resolve(&self, hints: &[String], relays: &[String]) -> Vec<TransportAddr> {
		let mut addrs = Vec::new();
		for hint in hints {
			if let Ok(addr) = hint.parse() {
				addrs.push(TransportAddr::Ip(addr));
				continue;
			}
			match timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host(hint.as_str())).await {
				Ok(Ok(resolved)) => addrs.extend(resolved.map(TransportAddr::Ip)),
				Ok(Err(err)) => debug!(%hint, %err, "cannot resolve a hint"),
				Err(_) => debug!(%hint, "resolving a hint took too long"),
			}
		}
		// An instance at a relay is reached through it only by an instance that uses relays.
		if self.0.config.relays == Relays::Disabled {
			if !relays.is_empty() {
				debug!(?relays, "leaving out relay addresses: this instance uses no relay");
			}
			return addrs;
		}
		for relay in relays {
			match relay.parse::<RelayUrl>() {
				Ok(url) => addrs.push(TransportAddr::Relay(url)),
				Err(err) => debug!(%relay, %err, "not a relay URL"),
			}
		}
		addrs
	}

	fn live(&self, peer: EndpointId) -> Option<Connection> {
		self.conns()
			.current
			.get(&peer)
			.filter(|conn| conn.close_reason().is_none())
			.cloned()
	}

	/// Takes `conn` in as a connection to a peer, unless its remote is not one (any more).
	///
	/// Two instances that dial each other at the same moment end up with two connections. Both
	/// keep sending on the one dialled by the lower instance id, so both stop using the other,
	/// which is closed once what was in flight on it has finished (see `serve_link`).
	fn register(&self, conn: &Connection) -> Result<(), Refusal> {
		let remote = conn.remote_id();
		let dialler = |conn: &Connection| match conn.side() {
			Side::Client => self.id(),
			Side::Server => conn.remote_id(),
		};
		let mut conns = self.conns();
		self.gate().admit(remote)?;
		conns.open.entry(remote).or_default().push(conn.clone());
		let outranked = conns
			.current
			.get(&remote)
			.is_some_and(|current| current.close_reason().is_none() && dialler(current) < dialler(conn));
		if !outranked {
			conns.current.insert(remote, conn.clone());
		}
		// A peer that dialled has been let in by this side's list and is there. One this side
		// dialled may yet turn it away, so that waits for a first answer (see `answered`).
		if conn.side() == Side::Server && conns.announced.insert(remote) {
			self.0.knowd.peer(remote, true);
		}
		Ok(())
	}

	/// `conn` is over: forgets it, and tells `knowd` when it was the last one to its peer.
	fn unregister(&self, conn: &Connection) {
		let remote = conn.remote_id();
		let mut conns = self.conns();
		if conns
			.current
			.get(&remote)
			.is_some_and(|current| current.stable_id() == conn.stable_id())
		{
			conns.current.remove(&remote);
		}
		let Some(open) = conns.open.get_mut(&remote) else { return };
		open.retain(|other| other.stable_id() != conn.stable_id());
		if !open.is_empty() {
			return;
		}
		conns.open.remove(&remote);
		if conns.announced.remove(&remote) {
			self.0.knowd.peer(remote, false);
		}
	}

	fn is_current(&self, conn: &Connection) -> bool {
		self.conns()
			.current
			.get(&conn.remote_id())
			.is_some_and(|current| current.stable_id() == conn.stable_id())
	}

	/// Stops sending on `conn` and ends it, so that a connection given up on does not stay open.
	fn discard(&self, conn: &Connection) {
		{
			let mut conns = self.conns();
			if conns
				.current
				.get(&conn.remote_id())
				.is_some_and(|current| current.stable_id() == conn.stable_id())
			{
				conns.current.remove(&conn.remote_id());
			}
		}
		conn.close(VarInt::from_u32(close::DONE), b"");
	}

	/// The peer answered or asked on `conn`, so it has this instance as a peer too: `knowd` is
	/// told it is connected.
	fn answered(&self, conn: &Connection) {
		let remote = conn.remote_id();
		let mut conns = self.conns();
		if conns.open.contains_key(&remote) && conns.announced.insert(remote) {
			self.0.knowd.peer(remote, true);
		}
	}

	fn remember_addrs(&self, conn: &Connection) {
		if !self.is_peer(conn.remote_id()) {
			return;
		}
		if let Err(err) = self.0.reached.note(conn.remote_id(), path_addrs(conn)) {
			debug!(err = %format!("{err:#}"), "cannot record where the peer was reached");
		}
	}

	/// The open connection to `peer`, dialling when there is none: at `given`, at what `knowd`
	/// listed for it, where it was last reached, and by its id. With how long the dial took when
	/// one was needed.
	async fn connection(
		&self,
		peer: &LinkPeer,
		given: Vec<TransportAddr>,
		deadline: Instant,
	) -> Result<(Connection, Option<Duration>), LinkError> {
		if let Some(conn) = self.live(peer.id) {
			return Ok((conn, None));
		}
		let turn = {
			let mut dials = self.0.dials.lock().unwrap_or_else(PoisonError::into_inner);
			dials.entry(peer.id).or_default().clone()
		};
		let label = label(peer);
		// Another request is dialling the same peer; its connection will do for this one too.
		let Ok(_dialling) = timeout_at(deadline, turn.lock()).await else {
			return Err(LinkError::Unreachable {
				peer: label,
				reason: "no connection in time".into(),
			});
		};
		if let Some(conn) = self.live(peer.id) {
			return Ok((conn, None));
		}
		let started = Instant::now();
		let mut addrs = given;
		addrs.extend(self.resolve(&peer.hints, &peer.relays).await);
		match self.0.reached.get(peer.id) {
			// A relay it was reached through when this instance used one is no address now.
			Ok(reached) => {
				let relays_off = self.0.config.relays == Relays::Disabled;
				addrs.extend(reached.into_iter().filter(|addr| !(relays_off && addr.is_relay())));
			}
			Err(err) => debug!(err = %format!("{err:#}"), "cannot read where the peer was reached"),
		}
		let conn = self
			.dial(EndpointAddr::from_parts(peer.id, addrs), ALPN_LINK, &label, deadline)
			.await?;
		let took = started.elapsed();
		// `knowd` may have dropped the peer while the dial was under way.
		if let Err(refused) = self.register(&conn) {
			self.turn_away(&conn, refused);
			return Err(LinkError::NotAPeer(label));
		}
		debug!(peer = %peer.id.fmt_short(), ?took, "connected");
		let span = info_span!("link", peer = %peer.id.fmt_short(), dialled = true);
		self.0.tasks.spawn(self.clone().serve_link(conn.clone()).instrument(span));
		Ok((conn, Some(took)))
	}

	async fn dial(&self, addr: EndpointAddr, alpn: &[u8], label: &str, deadline: Instant) -> Result<Connection, LinkError> {
		let unreachable = |reason: String| LinkError::Unreachable {
			peer: label.to_owned(),
			reason,
		};
		let finds_by_id = self.0.config.lookup || self.0.lan.finds();
		if addr.addrs.is_empty() && !finds_by_id {
			let dialled = match self.0.config.relays {
				Relays::Disabled => "no address is known for it that can be dialled without a relay",
				_ => "no address is known for it",
			};
			return Err(unreachable(format!(
				"{dialled}, and nothing is on that finds an instance by its id; `know-link status` says what is"
			)));
		}
		let by = deadline.min(Instant::now() + DIAL_TIMEOUT);
		match timeout_at(by, self.0.endpoint.connect(addr, alpn)).await {
			Ok(Ok(conn)) => Ok(conn),
			Ok(Err(err)) => Err(unreachable(format!("{err:#}"))),
			Err(_) => Err(unreachable("no connection in time; it may be off, or this machine offline".into())),
		}
	}

	/// Sends one request on a new stream of `conn` and reads its response: the other
	/// instance's answer or its refusal.
	async fn exchange(
		&self,
		conn: &Connection,
		label: &str,
		req: Request,
		deadline: Instant,
	) -> Result<Result<Value, ErrorBody>, LinkError> {
		let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
		let frame = Frame::Request { id, req };
		let answered = async {
			let (mut send, mut recv) = conn.open_bi().await?;
			write_frame(&mut send, &frame).await?;
			send.finish()?;
			read_frame(&mut recv, MAX_FRAME)
				.await?
				.context("the stream ended without a response")
		};
		match timeout_at(deadline, answered).await {
			Err(_) => Err(LinkError::Timeout { peer: label.to_owned() }),
			Ok(Err(err)) => Err(explain(conn, label, err)),
			Ok(Ok(Frame::Response { id: answered, result })) if answered == id => Ok(result),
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
			self.0.tasks.spawn(self.clone().handle_incoming(incoming));
		}
	}

	/// Tells `knowd` when the addresses or the relay this endpoint is reached at change.
	async fn watch_addr(self) {
		let mut addr = self.0.endpoint.watch_addr();
		loop {
			tokio::select! {
				() = self.0.cancel.cancelled() => return,
				changed = addr.updated() => if changed.is_err() { return },
			}
			tokio::select! {
				() = self.0.cancel.cancelled() => return,
				() = sleep(ADDR_SETTLE) => {}
			}
			self.0.knowd.described_changed();
		}
	}

	/// Tells `knowd` what is heard on the local network.
	async fn watch_lan(self, mut sightings: mpsc::UnboundedReceiver<Sighting>) {
		loop {
			let sighting = tokio::select! {
				() = self.0.cancel.cancelled() => return,
				sighting = sightings.recv() => sighting,
			};
			match sighting {
				Some(Sighting::Seen(seen)) => {
					debug!(id = %seen.id.fmt_short(), addrs = ?seen.addrs, "an endpoint is on the local network");
					self.0.knowd.seen(&seen);
				}
				Some(Sighting::Gone(id)) => {
					debug!(id = %id.fmt_short(), "an endpoint on the local network no longer answers");
					self.0.knowd.gone(id);
				}
				None => return,
			}
		}
	}

	/// `link.discovery`.
	fn discover(&self, req: &Request) -> Result<Value, ErrorBody> {
		let refused = |err: &dyn std::fmt::Display| ErrorBody::new(code::BAD_REQUEST, format!("link.discovery: {err}"));
		let asked: Discovery = req.params().map_err(|err| refused(&err))?;
		match self.0.lan.ask(asked) {
			Ok(()) => Ok(json!({})),
			Err(err @ AskError::TooLong(_)) => Err(refused(&err)),
			Err(err @ AskError::Unavailable(_)) => {
				warn!(%err, "cannot do on the local network what knowd asks");
				Err(ErrorBody::new(code::INTERNAL, err.to_string()))
			}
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
		if let Err(refused) = self.register(&conn) {
			warn!(remote = %remote, ready = refused.listed, "turned away a connection from an instance that is not a peer");
			return self.turn_away(&conn, refused);
		}
		let span = info_span!("link", peer = %remote.fmt_short(), dialled = false);
		self.serve_link(conn).instrument(span).await;
	}

	/// [`ALPN_PAIR`], open to anyone: one request, handed to `knowd`, answered, and the
	/// connection ends.
	async fn serve_pair(&self, conn: Connection) {
		let remote = conn.remote_id();
		let Ok(_serving) = self.0.pairing.try_acquire() else {
			warn!(remote = %remote, "too many instances are pairing at once; turned one away");
			return conn.close(VarInt::from_u32(close::BUSY), b"busy");
		};
		let asked = async {
			let (send, mut recv) = conn.accept_bi().await?;
			match read_frame(&mut recv, MAX_PAIR_FRAME)
				.await?
				.context("the stream ended without a request")?
			{
				Frame::Request { id, req } => Ok((send, id, req)),
				_ => anyhow::bail!("expected a request"),
			}
		};
		let (mut send, id, req) = match timeout(PAIR_READ_TIMEOUT, asked).await {
			Ok(Ok(asked)) => asked,
			Ok(Err(err)) => {
				debug!(err = %format!("{err:#}"), "no request came");
				return conn.close(VarInt::from_u32(close::PROTOCOL), b"expected one request");
			}
			Err(_) => {
				debug!("no request came in time");
				return conn.close(VarInt::from_u32(close::PROTOCOL), b"expected one request");
			}
		};
		let asked_op = req.op().to_owned();
		let result = match asked_op.as_str() {
			op::PING | op::WHOAMI => Err(ErrorBody::new(code::UNSUPPORTED, format!("`{asked_op}` is answered to peers only"))),
			_ => tokio::select! {
				answer = self.0.knowd.forward(remote, Alpn::Pair, req, Some(origin_of(&conn))) => answer,
				() = self.0.cancel.cancelled() => return conn.close(VarInt::from_u32(close::SHUTDOWN), b"shutting down"),
			},
		};
		match &result {
			Ok(_) => info!(remote = %remote, op = %asked_op, "answered an instance that is pairing"),
			Err(refusal) => {
				info!(remote = %remote, op = %asked_op, code = refusal.code.as_deref().unwrap_or("none"), "refused an instance that is pairing")
			}
		}
		// If `knowd` made it a peer, this is where it can be dialled back.
		self.remember_addrs(&conn);
		let answered = async {
			write_frame(&mut send, &Frame::Response { id, result }).await?;
			send.finish()?;
			// The dialler closes once it has read the answer.
			conn.closed().await;
			anyhow::Ok(())
		};
		match timeout(PAIR_CLOSE_TIMEOUT, answered).await {
			Ok(Ok(())) => {}
			Ok(Err(err)) => debug!(err = %format!("{err:#}"), "the answer could not be sent"),
			Err(_) => debug!("the instance did not take its answer in time"),
		}
		conn.close(VarInt::from_u32(close::DONE), b"");
	}

	/// Serves the requests a peer opens on `conn` until the connection ends.
	async fn serve_link(self, conn: Connection) {
		debug!("serving");
		let mut upkeep = interval(UPKEEP);
		let mut superseded_since: Option<Instant> = None;
		let reason = loop {
			tokio::select! {
				() = self.0.cancel.cancelled() => {
					conn.close(VarInt::from_u32(close::SHUTDOWN), b"shutting down");
					break None;
				}
				_ = upkeep.tick() => {
					// Neither side starts anything on a connection that lost to another (see
					// `register`); once what was in flight has had time to finish, it goes.
					if self.is_current(&conn) {
						superseded_since = None;
						// Now and again, because a connection that began on a relay moves to a
						// direct path, and that is the address worth keeping.
						self.remember_addrs(&conn);
					} else if superseded_since.get_or_insert_with(Instant::now).elapsed() >= SUPERSEDED_GRACE {
						debug!("closing a connection that another has replaced");
						conn.close(VarInt::from_u32(close::DONE), b"superseded");
						break None;
					}
				}
				stream = conn.accept_bi() => match stream {
					Ok((send, recv)) => {
						let serving = self.clone().serve_request(conn.clone(), send, recv);
						self.0.tasks.spawn(serving.in_current_span());
					}
					Err(err) => break Some(err),
				},
			}
		};
		self.unregister(&conn);
		match reason {
			Some(reason) => debug!(%reason, "connection ended"),
			None => debug!("connection closed"),
		}
	}

	async fn serve_request(self, conn: Connection, mut send: SendStream, mut recv: RecvStream) {
		let remote = conn.remote_id();
		// Checked on every stream, not only when the connection is made: the list may have
		// changed since.
		let asker = match self.admit(remote) {
			Ok(asker) => asker,
			Err(refused) => {
				warn!(ready = refused.listed, "the instance is not a peer; closing its connection");
				return self.turn_away(&conn, refused);
			}
		};
		let (id, req) = match timeout(READ_TIMEOUT, read_frame(&mut recv, MAX_FRAME)).await {
			Ok(Ok(Some(Frame::Request { id, req }))) => (id, req),
			Ok(Ok(_)) => return protocol_violation(&conn, "expected a request"),
			Ok(Err(err)) => return protocol_violation(&conn, &err.to_string()),
			Err(_) => return debug!("a request did not arrive in time"),
		};
		self.answered(&conn);
		let asked_op = req.op().to_owned();
		let result = match asked_op.as_str() {
			op::PING => encode(InstanceInfo {
				id: self.id(),
				name: self.name().name,
			}),
			op::WHOAMI => encode(InstanceInfo {
				id: remote,
				name: asker.name,
			}),
			// At shutdown the connection is closed under the request: the peer reads that it
			// was lost, which is the truth, since knowd may yet have acted on it.
			_ => tokio::select! {
				answer = self.0.knowd.forward(remote, Alpn::Link, req, Some(origin_of(&conn))) => answer,
				() = self.0.cancel.cancelled() => return,
			},
		};
		debug!(id, op = %asked_op, ok = result.is_ok(), "request");
		let written = async {
			write_frame(&mut send, &Frame::Response { id, result }).await?;
			send.finish()?;
			anyhow::Ok(())
		};
		if let Err(err) = written.await {
			debug!(id, err = %format!("{err:#}"), "the response could not be sent");
		}
	}
}

impl Handler for Link {
	fn describe(&self) -> Described {
		let addr = self.0.endpoint.addr();
		let bound = self
			.0
			.endpoint
			.bound_sockets()
			.into_iter()
			.filter(|bound| !bound.ip().is_unspecified());
		let hints = net::hints(
			addr.ip_addrs().copied().chain(bound),
			net::outbound_ip(),
			self.0.config.reaches_out(),
		);
		Described {
			id: self.id(),
			name: self.name().name,
			hints: hints.iter().map(ToString::to_string).collect(),
			relays: addr.relay_urls().map(ToString::to_string).collect(),
		}
	}

	/// The list is the gate: connections to instances it no longer names are closed.
	fn peers(&self, peers: Vec<LinkPeer>) {
		let list: HashMap<EndpointId, LinkPeer> = peers.into_iter().map(|peer| (peer.id, peer)).collect();
		let cut: Vec<Connection> = {
			let conns = self.conns();
			let gone = conns.open.iter().filter(|(id, _)| !list.contains_key(*id));
			let cut = gone.flat_map(|(_, open)| open.iter().cloned()).collect();
			let mut gate = self.0.gate.write().unwrap_or_else(PoisonError::into_inner);
			if list.len() != gate.peers.len() || !list.keys().all(|id| gate.peers.contains_key(id)) {
				info!(peers = list.len(), "knowd changed the peer list");
			}
			// From here the gate is an answer about who is a peer, empty or not: knowd has said.
			*gate = Gate { peers: list, listed: true };
			cut
		};
		for conn in cut {
			info!(peer = %conn.remote_id().fmt_short(), "closing the connection to an instance that is no longer a peer");
			conn.close(VarInt::from_u32(close::NOT_ACCEPTED), b"not a peer");
		}
		if let Err(err) = self.0.reached.retain(|id| self.is_peer(*id)) {
			debug!(err = %format!("{err:#}"), "cannot tidy the record of where peers were reached");
		}
	}

	fn connected(&self) -> Vec<EndpointId> {
		let conns = self.conns();
		let mut connected: Vec<EndpointId> = conns.announced.iter().copied().collect();
		connected.sort();
		connected
	}

	fn discovery(&self, asked: Discovery) {
		if let Err(err) = self.0.lan.ask(asked) {
			warn!(%err, "cannot do on the local network what knowd asks");
		}
	}

	fn seen(&self) -> Vec<Seen> {
		self.0.lan.seen()
	}

	fn command(&self, req: Request) -> BoxFuture<Result<Value, ErrorBody>> {
		// Done before this returns, so that what `knowd` asks one after the other takes effect
		// in that order: commands otherwise run side by side.
		if req.op() == op::DISCOVERY {
			return Box::pin(std::future::ready(self.discover(&req)));
		}
		let link = self.clone();
		Box::pin(async move {
			match req.op() {
				op::SEND => {
					let params: SendParams = req
						.params()
						.map_err(|err| ErrorBody::new(code::BAD_REQUEST, format!("link.send: {err}")))?;
					let (to, alpn) = (params.to, params.alpn);
					let sent = link.send(params).await;
					if let Err(err) = &sent {
						debug!(to = %to.fmt_short(), ?alpn, code = err.code(), %err, "link.send failed");
					}
					sent.map_err(|err| err.body())
				}
				other => Err(ErrorBody::new(code::UNSUPPORTED, format!("know-link does not know `{other}`"))),
			}
		})
	}
}

fn encode(value: impl Serialize) -> Result<Value, ErrorBody> {
	serde_json::to_value(value).map_err(|err| {
		warn!(%err, "cannot encode an answer");
		ErrorBody::new(code::INTERNAL, "the instance cannot answer right now")
	})
}

fn micros(duration: Duration) -> u64 {
	u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

fn label(peer: &LinkPeer) -> String {
	format!("{} ({})", peer.name, peer.id.fmt_short())
}

/// A peer that does not speak the protocol is disconnected; it may dial again.
fn protocol_violation(conn: &Connection, what: &str) {
	if conn.close_reason().is_some() {
		return;
	}
	warn!(what, "protocol violation; closing the connection");
	conn.close(VarInt::from_u32(close::PROTOCOL), what.as_bytes());
}

/// Turns a failed exchange into what happened to the connection, which says more than the
/// stream error does.
fn explain(conn: &Connection, label: &str, err: anyhow::Error) -> LinkError {
	let peer = label.to_owned();
	match conn.close_reason() {
		Some(ConnectionError::ApplicationClosed(closed)) => match u32::try_from(closed.error_code.into_inner()) {
			Ok(close::NOT_ACCEPTED) => LinkError::Refused { peer },
			Ok(close::NOT_READY) => LinkError::NotReady { peer },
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

/// What a connection is, for knowd to judge where a request came from: the path iroh is sending
/// on, or the only one there is. A relay path, a path of a kind this build does not know, and a
/// connection with no path at all are all "not direct", which is the reading that gives nothing
/// away.
fn origin_of(conn: &Connection) -> Origin {
	let paths = conn.paths();
	let selected = paths.iter().find(|path| path.is_selected());
	let path = match selected {
		Some(path) => Some(path),
		None => paths.iter().next(),
	};
	match path.map(|path| path.remote_addr().clone()) {
		Some(TransportAddr::Ip(addr)) => Origin {
			direct: true,
			local: net::is_local(addr.ip()),
		},
		_ => Origin {
			direct: false,
			local: false,
		},
	}
}

fn path_reports(conn: &Connection) -> Vec<PathReport> {
	let mut reports: Vec<PathReport> = conn
		.paths()
		.iter()
		.map(|path| {
			let addr = path.remote_addr();
			let kind = match addr {
				TransportAddr::Ip(_) => PathKind::Direct,
				TransportAddr::Relay(_) => PathKind::Relay,
				_ => PathKind::Other,
			};
			PathReport {
				kind,
				addr: format_addr(addr).unwrap_or_else(|| addr.to_string()),
				selected: path.is_selected(),
				rtt_us: micros(path.rtt()),
			}
		})
		.collect();
	reports.sort_by_key(|path| !path.selected);
	reports
}

#[cfg(test)]
mod tests {
	use iroh::SecretKey;

	use super::*;

	/// At start-up knowd's first list can land between the gate's refusal and the close it
	/// leads to. The close must give the reason the refusal was taken on, no list, and not read
	/// the list that came since as a revocation.
	#[tokio::test]
	async fn a_refusal_from_before_the_first_list_closes_as_not_ready_after_it() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		// The driver never runs: no knowd is attached, as at start-up.
		let (knowd, _driver) = Knowd::new("ws://127.0.0.1:9/link", "secret".into(), dir.path().join("secret")).unwrap();
		let link = Link::start(&state, NetConfig::loopback(), knowd).await.unwrap();
		let Bound { endpoint: other, .. } = net::bind(SecretKey::generate(), &NetConfig::loopback(), vec![ALPN_LINK.to_vec()])
			.await
			.unwrap();
		let addrs = other.bound_sockets().into_iter().map(TransportAddr::Ip);
		let (dialled, accepted) = tokio::join!(
			link.0.endpoint.connect(EndpointAddr::from_parts(other.id(), addrs), ALPN_LINK),
			async { other.accept().await.unwrap().await.unwrap() },
		);
		let conn = dialled.unwrap();

		let refused = link.register(&conn).unwrap_err();
		link.peers(vec![LinkPeer {
			id: other.id(),
			name: "other".into(),
			hints: Vec::new(),
			relays: Vec::new(),
		}]);
		link.turn_away(&conn, refused);

		match accepted.closed().await {
			ConnectionError::ApplicationClosed(closed) => {
				assert_eq!(closed.error_code, VarInt::from_u32(close::NOT_READY), "closed as {closed:?}");
			}
			err => panic!("the connection ended otherwise: {err}"),
		}
		link.shutdown().await;
		other.close().await;
	}
}
