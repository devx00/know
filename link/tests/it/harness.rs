//! An instance for the tests: a state directory, the endpoint as `know-link run` runs it, and
//! the stand-in `knowd` it attaches to.

use std::{net::SocketAddr, time::Duration};

use know_link::{
	control::{self, Client, DaemonStatus},
	daemon,
	knowd::KnowdState,
	net::NetConfig,
	node::PingReport,
	state::{KNOWD_SECRET_FILE, StateDir},
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{task::JoinHandle, time::timeout};
use tokio_util::sync::CancellationToken;

use crate::fake_knowd::{FakeKnowd, Reply, peer};

pub struct Running {
	shutdown: CancellationToken,
	task: JoinHandle<anyhow::Result<()>>,
}

/// Starts the endpoint for `state`, attached to the `knowd` at `url`.
pub fn run_link(state: &StateDir, url: String, net: NetConfig) -> Running {
	let shutdown = CancellationToken::new();
	let task = tokio::spawn({
		let (state, shutdown) = (state.clone(), shutdown.clone());
		async move { daemon::run(&state, daemon::Options { net, knowd: url }, shutdown).await }
	});
	Running { shutdown, task }
}

impl Running {
	pub async fn stop(self) {
		self.shutdown.cancel();
		timeout(Duration::from_secs(15), self.task)
			.await
			.expect("the endpoint shuts down in time")
			.unwrap()
			.unwrap();
	}
}

/// What the endpoint for `state` reports, waiting for it to come up if it has just been started.
pub async fn status(state: &StateDir) -> DaemonStatus {
	let up = async {
		loop {
			if let Some(client) = Client::connect(state).await.unwrap() {
				return client;
			}
			tokio::time::sleep(Duration::from_millis(20)).await;
		}
	};
	let mut client = timeout(Duration::from_secs(10), up).await.expect("the endpoint comes up");
	client.call(control::op::STATUS, ()).await.unwrap()
}

/// Waits until the endpoint says of its `knowd` what `wanted` asks for.
pub async fn knowd_state(state: &StateDir, wanted: impl Fn(&KnowdState) -> bool) -> KnowdState {
	let found = async {
		loop {
			let now = status(state).await.knowd.state;
			if wanted(&now) {
				return now;
			}
			tokio::time::sleep(Duration::from_millis(20)).await;
		}
	};
	timeout(Duration::from_secs(10), found)
		.await
		.expect("the endpoint's view of knowd changes in time")
}

pub struct Instance {
	_dir: TempDir,
	pub state: StateDir,
	pub name: String,
	/// The instance id as the endpoint gave it to its `knowd`.
	pub id: String,
	/// Where the endpoint said it can be dialled.
	pub hints: Vec<String>,
	net: NetConfig,
	knowd: Option<FakeKnowd>,
	link: Option<Running>,
}

impl Instance {
	/// On loopback, announcing nothing: no relay, no lookup, no port mapping, no mDNS.
	pub async fn start(name: &str) -> Self {
		Self::start_with(name, NetConfig::loopback()).await
	}

	pub async fn start_with(name: &str, net: NetConfig) -> Self {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		state.set_name(name).unwrap();
		// The endpoint creates the secret; this `knowd` is pointed at the file, as the real one is.
		let knowd = FakeKnowd::start(&state.path(KNOWD_SECRET_FILE), Vec::new()).await;
		let mut instance = Self {
			_dir: dir,
			state,
			name: name.to_owned(),
			id: String::new(),
			hints: Vec::new(),
			net,
			knowd: Some(knowd),
			link: None,
		};
		instance.start_link().await;
		instance
	}

	pub fn knowd(&self) -> &FakeKnowd {
		self.knowd.as_ref().expect("the stand-in knowd is up")
	}

	/// Starts the endpoint and waits for its `link.hello`.
	pub async fn start_link(&mut self) {
		let earlier = self.knowd().seen().hellos.len();
		self.link = Some(run_link(&self.state, self.knowd().url(), self.net.clone()));
		let hello = self.knowd().wait("link.hello", |seen| seen.hellos.get(earlier).cloned()).await;
		self.id = hello["instance"]["id"].as_str().unwrap().to_owned();
		self.hints = serde_json::from_value(hello["hints"].clone()).unwrap();
	}

	pub async fn stop_link(&mut self) {
		self.link.take().expect("the endpoint is running").stop().await;
	}

	/// Starts the endpoint with its `knowd` away, which is the state every endpoint is in between
	/// its own start and a `knowd` attaching: it has no peer list and knows of nobody. There is no
	/// `link.hello` to wait for, so it waits for the endpoint to say that its knowd is not there.
	pub async fn start_link_alone(&mut self, knowd: SocketAddr) {
		self.link = Some(run_link(&self.state, format!("ws://{knowd}"), self.net.clone()));
		knowd_state(&self.state, |now| matches!(now, KnowdState::Disconnected { .. })).await;
	}

	/// `knowd` goes away; returns where it listened.
	pub async fn stop_knowd(&mut self) -> SocketAddr {
		let knowd = self.knowd.take().expect("the stand-in knowd is up");
		let addr = knowd.addr();
		knowd.stop().await;
		addr
	}

	/// `knowd` comes back where it was, remembering nothing of the endpoint, and is attached to.
	pub async fn start_knowd(&mut self, addr: SocketAddr, peers: Vec<Value>) {
		self.knowd = Some(FakeKnowd::start_on(addr, &self.state.path(KNOWD_SECRET_FILE), peers).await);
		self.knowd().wait("link.hello again", |seen| seen.hellos.first().cloned()).await;
	}

	/// This instance as another's `knowd` lists it.
	pub fn as_peer(&self) -> Value {
		peer(&self.id, &self.name, &self.hints)
	}

	/// Makes `peers` this instance's whole peer list, and returns once the endpoint has it.
	pub async fn list(&self, peers: &[&Instance]) {
		self.list_exactly(peers.iter().map(|peer| peer.as_peer()).collect()).await;
	}

	pub async fn list_exactly(&self, peers: Vec<Value>) {
		self.knowd().set_peers(peers);
		// Frames are handled in order, so an answer to anything sent after the list means the
		// list is in force.
		let answer = self.knowd().command(json!({ "op": "link.nothing" })).await;
		assert_eq!(answer["code"], "unsupported", "an op the endpoint does not know: {answer}");
	}

	/// `link.send` on `know/link/1` to a listed peer, with ten seconds to answer.
	pub async fn send(&self, to: &Instance, req: Value) -> Value {
		self.knowd().send(&to.id, "link", req, &[], 10_000).await
	}

	/// Answers every request another instance sends with `{ "echo": <its req> }`.
	pub fn echo(&self) {
		self.knowd().respond(|request| Reply::ok(json!({ "echo": request["req"] })));
	}

	pub async fn status(&self) -> DaemonStatus {
		status(&self.state).await
	}

	pub async fn ping(&self, peer: &str) -> anyhow::Result<PingReport> {
		let mut client = Client::connect(&self.state).await?.expect("the endpoint is running");
		client.call(control::op::PING, control::PingParams { peer: peer.to_owned() }).await
	}
}

/// Two instances whose `knowd`s list each other and answer with an echo.
pub async fn linked(first: &str, second: &str) -> (Instance, Instance) {
	let (a, b) = (Instance::start(first).await, Instance::start(second).await);
	a.list(&[&b]).await;
	b.list(&[&a]).await;
	a.echo();
	b.echo();
	(a, b)
}

/// The response another instance gave, out of a `link.send` that succeeded.
pub fn response(sent: &Value) -> &Value {
	assert_eq!(sent["ok"], true, "link.send itself failed: {sent}");
	&sent["result"]["response"]
}

/// The code `link.send` failed with.
pub fn failure(sent: &Value) -> &str {
	assert_eq!(sent["ok"], false, "link.send should have failed: {sent}");
	assert!(
		sent["error"].as_str().is_some_and(|error| !error.is_empty()),
		"a failure says what happened: {sent}"
	);
	sent["code"].as_str().expect("a failed link.send carries a code")
}
