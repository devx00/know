//! Two or three link endpoints in one process, each with its own state directory, talking over
//! loopback with no relay and no lookup service.

use std::{net::SocketAddr, time::Duration};

use iroh::TransportAddr;
use know_link::{
	control::{self, Client, DaemonStatus},
	daemon,
	frame::{ErrorBody, Push},
	net::{NetConfig, Relays},
	node::{Link, LinkError, Mode, PathKind, PingReport},
	peers::Peer,
	proto::{InstanceInfo, WhoAmI, code, op},
	state::StateDir,
	url::KnowUrl,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use time::OffsetDateTime;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const HOUR: Duration = Duration::from_secs(3600);

struct Instance {
	_dir: TempDir,
	state: StateDir,
	link: Link,
}

impl Instance {
	async fn start(name: &str) -> Self {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		state.set_name(name).unwrap();
		let link = Link::start(&state, NetConfig::loopback(), Mode::Serve).await.unwrap();
		Self { _dir: dir, state, link }
	}

	fn addr(&self) -> SocketAddr {
		self.link.status().unwrap().hint().expect("a bound loopback address")
	}

	/// An invite URL as `know-link invite` prints it.
	fn invite(&self, uses: u32, ttl: Option<Duration>, issued: OffsetDateTime) -> KnowUrl {
		let (token, _) = self.link.invites().create(uses, ttl, issued).unwrap();
		KnowUrl {
			hints: vec![self.addr().to_string()],
			invite: Some(token.as_str().to_owned()),
			..KnowUrl::instance(self.link.id())
		}
	}

	fn peer_ids(&self) -> Vec<iroh::EndpointId> {
		self.link.peers().list().unwrap().into_iter().map(|peer| peer.id).collect()
	}
}

fn now() -> OffsetDateTime {
	OffsetDateTime::now_utc()
}

fn remote_code(result: Result<Peer, LinkError>) -> String {
	match result {
		Err(LinkError::Remote { error, .. }) => error.code.expect("a refusal carries a code"),
		other => panic!("expected the other instance to refuse, got {other:?}"),
	}
}

fn assert_direct(report: &PingReport) {
	let path = report.selected_path().expect("a selected path");
	assert_eq!(path.kind, PathKind::Direct, "{report:?}");
	assert!(path.addr.starts_with("127.0.0.1:"), "{report:?}");
}

#[tokio::test]
async fn pair_through_a_url_then_ping_both_ways() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	assert_ne!(a.link.id(), b.link.id());

	// The URL survives being printed and typed in again.
	let url: KnowUrl = a.invite(1, Some(HOUR), now()).to_string().parse().unwrap();
	let paired = b.link.pair(&url).await.unwrap();
	assert_eq!((paired.id, paired.name.as_str()), (a.link.id(), "alpha"));

	let seen_by_a = a.link.peers().get(b.link.id()).unwrap().expect("alpha recorded beta");
	assert_eq!(seen_by_a.name, "beta");
	assert_eq!(a.peer_ids(), [b.link.id()]);
	assert_eq!(b.peer_ids(), [a.link.id()]);

	// Alpha was never told where beta is: it dials the address beta paired from.
	let there = a.link.ping(b.link.id()).await.unwrap();
	assert_eq!((there.id, there.name.as_str()), (b.link.id(), "beta"));
	assert!(there.connect_us.is_some(), "the first ping connects");
	assert_direct(&there);

	let back = b.link.ping(a.link.id()).await.unwrap();
	assert_eq!((back.id, back.name.as_str()), (a.link.id(), "alpha"));
	assert!(back.connect_us.is_none(), "beta answers over the connection alpha opened");
	assert_direct(&back);
	assert_eq!(a.link.status().unwrap().connected, [b.link.id()]);
	assert_eq!(b.link.status().unwrap().connected, [a.link.id()]);

	let whoami: WhoAmI = serde_json::from_value(b.link.request(a.link.id(), op::WHOAMI, ()).await.unwrap()).unwrap();
	assert_eq!((whoami.id, whoami.name.as_str()), (b.link.id(), "beta"));
	assert_eq!(whoami.accepted_at, seen_by_a.accepted_at);

	a.link.shutdown().await;
	b.link.shutdown().await;
}

#[tokio::test]
async fn requests_and_one_way_messages_flow_in_both_directions() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	b.link.pair(&a.invite(1, None, now())).await.unwrap();

	// Many requests at once share one connection and are answered each on its own stream.
	let pings = (0..20).map(|_| b.link.request(a.link.id(), op::PING, ()));
	for answer in futures_util::future::join_all(pings).await {
		let info: InstanceInfo = serde_json::from_value(answer.unwrap()).unwrap();
		assert_eq!(
			info,
			InstanceInfo {
				id: a.link.id(),
				name: "alpha".into()
			}
		);
	}
	assert_eq!(a.link.status().unwrap().connected.len(), 1);

	// What the link does not answer itself is for knowd, which later phases bring in.
	match b.link.request(a.link.id(), "entry.query", json!({ "text": "x" })).await {
		Err(LinkError::Remote { error, .. }) => assert!(error.is(code::UNSUPPORTED), "{error:?}"),
		other => panic!("expected a refusal, got {other:?}"),
	}

	let mut at_a = a.link.pushes();
	let mut at_b = b.link.pushes();
	b.link
		.push(a.link.id(), Push::new("message", json!({ "text": "from beta" })).unwrap())
		.await
		.unwrap();
	a.link
		.push(b.link.id(), Push::new("message", json!({ "text": "from alpha" })).unwrap())
		.await
		.unwrap();

	let got = timeout(Duration::from_secs(5), at_a.recv()).await.unwrap().unwrap();
	assert_eq!((got.from, got.push.kind()), (b.link.id(), "message"));
	assert_eq!(got.push.into_value(), json!({ "push": "message", "text": "from beta" }));
	let got = timeout(Duration::from_secs(5), at_b.recv()).await.unwrap().unwrap();
	assert_eq!(got.from, a.link.id());
	assert_eq!(got.push.body::<Value>().unwrap()["text"], "from alpha");

	a.link.shutdown().await;
	b.link.shutdown().await;
}

#[tokio::test]
async fn an_instance_that_never_paired_is_refused() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	let stranger = Instance::start("stranger").await;
	b.link.pair(&a.invite(1, None, now())).await.unwrap();

	// The stranger knows alpha's id and address, and considers alpha a peer; alpha does not.
	stranger.link.peers().accept(a.link.id(), "alpha", now()).unwrap();
	stranger
		.link
		.peers()
		.note_addrs(a.link.id(), [TransportAddr::Ip(a.addr())])
		.unwrap();

	let refused = stranger.link.ping(a.link.id()).await;
	assert!(matches!(refused, Err(LinkError::Refused { .. })), "{refused:?}");
	let refused = stranger.link.request(a.link.id(), op::WHOAMI, ()).await;
	assert!(matches!(refused, Err(LinkError::Refused { .. })), "{refused:?}");
	let refused = stranger.link.push(a.link.id(), Push::new("message", json!({})).unwrap()).await;
	assert!(refused.is_err(), "a push to an instance that refuses us cannot be delivered");

	assert_eq!(a.peer_ids(), [b.link.id()], "the attempt changed nothing");
	assert!(a.link.status().unwrap().connected.is_empty());

	// And an instance does not dial what it has not paired with.
	let unknown = a.link.ping(stranger.link.id()).await;
	assert!(matches!(unknown, Err(LinkError::NotAPeer(_))), "{unknown:?}");

	// Being refused does not get in the way of those who are accepted.
	b.link.ping(a.link.id()).await.unwrap();

	for instance in [&a, &b, &stranger] {
		instance.link.shutdown().await;
	}
}

#[tokio::test]
async fn spent_expired_and_unknown_invites_do_not_pair() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	let c = Instance::start("gamma").await;

	let single = a.invite(1, Some(HOUR), now());
	b.link.pair(&single).await.unwrap();
	assert_eq!(remote_code(c.link.pair(&single).await), code::INVITE_USED);

	let expired = a.invite(5, Some(HOUR), now() - 2 * HOUR);
	assert_eq!(remote_code(c.link.pair(&expired).await), code::INVITE_EXPIRED);

	let mut forged = a.invite(1, None, now());
	forged.invite = Some("a".repeat(32));
	assert_eq!(remote_code(c.link.pair(&forged).await), code::INVITE_UNKNOWN);

	let mut bare = forged.clone();
	bare.invite = None;
	assert!(matches!(c.link.pair(&bare).await, Err(LinkError::Invalid(_))));

	assert_eq!(a.peer_ids(), [b.link.id()], "only the valid invite made a peer");
	assert!(c.peer_ids().is_empty(), "a refused instance records nothing either");
	let refused = c.link.ping(a.link.id()).await;
	assert!(matches!(refused, Err(LinkError::NotAPeer(_))), "{refused:?}");

	// An invite for two pairs two, and no more.
	let double = a.invite(2, Some(HOUR), now());
	c.link.pair(&double).await.unwrap();
	b.link.pair(&double).await.unwrap();
	let d = Instance::start("delta").await;
	assert_eq!(remote_code(d.link.pair(&double).await), code::INVITE_USED);
	assert_eq!(a.peer_ids().len(), 2);

	for instance in [&a, &b, &c, &d] {
		instance.link.shutdown().await;
	}
}

#[tokio::test]
async fn removing_a_peer_cuts_what_it_has_open() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	b.link.pair(&a.invite(1, None, now())).await.unwrap();
	b.link.ping(a.link.id()).await.unwrap();

	// As `know-link unpair` does it: another handle on the same state directory.
	a.state.peers().remove(b.link.id()).unwrap();

	let refused = b.link.ping(a.link.id()).await;
	assert!(matches!(refused, Err(LinkError::Refused { .. })), "{refused:?}");
	// Beta dials again and is turned away at the door.
	let refused = b.link.ping(a.link.id()).await;
	assert!(matches!(refused, Err(LinkError::Refused { .. })), "{refused:?}");
	let gone = a.link.ping(b.link.id()).await;
	assert!(matches!(gone, Err(LinkError::NotAPeer(_))), "{gone:?}");

	// Pairing again restores the link.
	b.link.pair(&a.invite(1, None, now())).await.unwrap();
	b.link.ping(a.link.id()).await.unwrap();

	a.link.shutdown().await;
	b.link.shutdown().await;
}

#[tokio::test]
async fn a_peer_that_restarts_is_dialled_again() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	b.link.pair(&a.invite(1, None, now())).await.unwrap();
	b.link.ping(a.link.id()).await.unwrap();

	let addr = a.addr();
	a.link.shutdown().await;
	let Instance { _dir: dir, state, link } = a;
	drop(link);

	// Alpha said goodbye; beta has no connection left to mistake for a live one.
	timeout(Duration::from_secs(5), async {
		while !b.link.status().unwrap().connected.is_empty() {
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
	})
	.await
	.expect("beta notices that alpha closed the connection");

	let config = NetConfig {
		relays: Relays::Disabled,
		lookup: false,
		bind: vec![addr],
	};
	let link = Link::start(&state, config, Mode::Serve).await.unwrap();
	let a = Instance { _dir: dir, state, link };
	let report = b.link.ping(a.link.id()).await.unwrap();
	assert!(report.connect_us.is_some());
	assert_eq!(report.name, "alpha");

	a.link.shutdown().await;
	b.link.shutdown().await;
}

#[tokio::test]
async fn instances_that_dial_each_other_at_once_both_get_through() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	b.link.pair(&a.invite(1, None, now())).await.unwrap();

	let (there, back) = tokio::join!(a.link.ping(b.link.id()), b.link.ping(a.link.id()));
	assert_eq!(there.unwrap().name, "beta");
	assert_eq!(back.unwrap().name, "alpha");

	// Whichever connections that left open, later requests need no new one.
	for _ in 0..3 {
		let (there, back) = tokio::join!(a.link.ping(b.link.id()), b.link.ping(a.link.id()));
		assert!(there.unwrap().connect_us.is_none());
		assert!(back.unwrap().connect_us.is_none());
	}
	assert_eq!(a.link.status().unwrap().connected, [b.link.id()]);
	assert_eq!(b.link.status().unwrap().connected, [a.link.id()]);

	a.link.shutdown().await;
	b.link.shutdown().await;
}

#[tokio::test]
async fn an_instance_without_addresses_or_lookup_says_how_to_be_reached() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	let mut url = a.invite(1, None, now());
	url.hints.clear();
	match b.link.pair(&url).await {
		Err(LinkError::Unreachable { reason, .. }) => assert!(reason.contains("hint"), "{reason}"),
		other => panic!("expected the dial to be refused locally, got {other:?}"),
	}
	a.link.shutdown().await;
	b.link.shutdown().await;
}

/// The running endpoint as one-shot commands use it: over its control socket.
#[tokio::test]
async fn running_endpoints_pair_and_ping_through_their_control_sockets() {
	struct Running {
		_dir: TempDir,
		state: StateDir,
		shutdown: CancellationToken,
		task: tokio::task::JoinHandle<anyhow::Result<()>>,
	}

	async fn start(name: &str) -> Running {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		state.set_name(name).unwrap();
		let shutdown = CancellationToken::new();
		let options = daemon::Options {
			net: NetConfig::loopback(),
			knowd: None,
		};
		let task = tokio::spawn({
			let (state, shutdown) = (state.clone(), shutdown.clone());
			async move { daemon::run(&state, options, shutdown).await }
		});
		Running {
			_dir: dir,
			state,
			shutdown,
			task,
		}
	}

	async fn client(running: &Running) -> Client {
		for _ in 0..200 {
			if let Some(client) = Client::connect(&running.state).await.unwrap() {
				return client;
			}
			tokio::time::sleep(Duration::from_millis(25)).await;
		}
		panic!("the control socket never appeared");
	}

	let a = start("alpha").await;
	let b = start("beta").await;
	let (mut to_a, mut to_b) = (client(&a).await, client(&b).await);

	let status_a: DaemonStatus = to_a.call(control::op::STATUS, ()).await.unwrap();
	let status_b: DaemonStatus = to_b.call(control::op::STATUS, ()).await.unwrap();
	assert_eq!(status_a.link.name, "alpha");
	assert_eq!(status_a.link.id, a.state.secret_key().unwrap().public());
	assert_eq!(status_a.pid, std::process::id());
	assert!(status_a.knowd.is_none());

	// A second endpoint on the same state directory would take the first one's place.
	let second = daemon::run(
		&a.state,
		daemon::Options {
			net: NetConfig::loopback(),
			knowd: None,
		},
		CancellationToken::new(),
	)
	.await;
	assert!(second.unwrap_err().to_string().contains("already running"));

	// `know-link invite` on alpha, `know-link pair <url>` on beta.
	let (token, _) = a.state.invites().create(1, Some(HOUR), now()).unwrap();
	let url = KnowUrl {
		hints: vec![status_a.link.hint().unwrap().to_string()],
		invite: Some(token.as_str().to_owned()),
		..KnowUrl::instance(status_a.link.id)
	};
	let paired: Peer = to_b
		.call(control::op::PAIR, control::PairParams { url: url.to_string() })
		.await
		.unwrap();
	assert_eq!((paired.id, paired.name.as_str()), (status_a.link.id, "alpha"));

	let again = to_b
		.call::<Peer>(control::op::PAIR, control::PairParams { url: url.to_string() })
		.await
		.unwrap_err();
	assert!(again.downcast_ref::<ErrorBody>().unwrap().is(code::INVITE_USED), "{again:#}");
	assert!(again.to_string().contains("already been used"), "{again:#}");

	let there: PingReport = to_b
		.call(control::op::PING, control::PingParams { peer: status_a.link.id })
		.await
		.unwrap();
	assert_eq!(there.name, "alpha");
	assert_direct(&there);
	let back: PingReport = to_a
		.call(control::op::PING, control::PingParams { peer: status_b.link.id })
		.await
		.unwrap();
	assert_eq!(back.name, "beta");
	assert_direct(&back);
	let status_a: DaemonStatus = to_a.call(control::op::STATUS, ()).await.unwrap();
	assert_eq!(status_a.link.connected, [status_b.link.id]);

	// `know-link unpair` on alpha: the record goes, then the endpoint is told.
	a.state.peers().remove(status_b.link.id).unwrap();
	to_a.call::<Value>(control::op::PEERS_CHANGED, ()).await.unwrap();
	let status_a: DaemonStatus = to_a.call(control::op::STATUS, ()).await.unwrap();
	assert!(status_a.link.connected.is_empty());
	let refused = to_b
		.call::<PingReport>(control::op::PING, control::PingParams { peer: status_a.link.id })
		.await
		.unwrap_err();
	assert!(refused.downcast_ref::<ErrorBody>().unwrap().is("refused"), "{refused:#}");

	let unknown = to_a.call::<Value>("no.such.op", ()).await.unwrap_err();
	assert!(unknown.downcast_ref::<ErrorBody>().unwrap().is(code::UNSUPPORTED));

	for running in [a, b] {
		running.shutdown.cancel();
		timeout(Duration::from_secs(15), running.task)
			.await
			.expect("shutdown in time")
			.unwrap()
			.unwrap();
		assert!(
			!running.state.path(control::SOCKET_FILE).exists(),
			"the socket is removed on the way out"
		);
		assert!(Client::connect(&running.state).await.unwrap().is_none());
	}
}
