//! The `know-link` binary end to end: two endpoints as separate processes with separate state
//! directories, each attached to a stand-in `knowd`, driven only through the command line.
//! The endpoints run as they do by default, bound to loopback: nothing is on that reaches
//! further or that announces them.

use std::{
	os::unix::fs::PermissionsExt,
	path::Path,
	process::{Child, Command, Output, Stdio},
};

use serde_json::{Value, json};
use tempfile::TempDir;

use crate::fake_knowd::{FakeKnowd, peer};

const BIN: &str = env!("CARGO_BIN_EXE_know-link");

struct Endpoint {
	home: TempDir,
	knowd: FakeKnowd,
	id: String,
	hints: Vec<String>,
	/// `None` once the process has been stopped and reaped.
	process: Option<Child>,
}

impl Endpoint {
	async fn start(name: &str) -> Self {
		let home = tempfile::tempdir().unwrap();
		assert!(cli(home.path(), &["name", name]).status.success());
		let knowd = FakeKnowd::start(&home.path().join("knowd.secret"), Vec::new()).await;
		let process = command(home.path())
			.args(["run", "--knowd", &knowd.url(), "--bind", "127.0.0.1:0"])
			.stdout(Stdio::null())
			.stderr(Stdio::piped())
			.spawn()
			.unwrap();
		let hello = knowd.wait("link.hello", |seen| seen.hellos.first().cloned()).await;
		Self {
			home,
			knowd,
			id: hello["instance"]["id"].as_str().unwrap().to_owned(),
			hints: serde_json::from_value(hello["hints"].clone()).unwrap(),
			process: Some(process),
		}
	}

	/// Makes `other` this endpoint's only peer, as its `knowd` would.
	async fn list(&self, other: &Endpoint, name: &str) {
		self.knowd.set_peers(vec![peer(&other.id, name, &other.hints)]);
		self.knowd.command(json!({ "op": "link.nothing" })).await;
	}

	fn run(&self, args: &[&str]) -> Output {
		cli(self.home.path(), args)
	}

	/// Stdout of a command that must succeed.
	fn ok(&self, args: &[&str]) -> String {
		let output = self.run(args);
		assert!(
			output.status.success(),
			"know-link {args:?} failed: {}",
			String::from_utf8_lossy(&output.stderr)
		);
		String::from_utf8(output.stdout).unwrap().trim().to_owned()
	}

	/// Stderr of a command that must fail.
	fn fails(&self, args: &[&str]) -> String {
		let output = self.run(args);
		assert!(!output.status.success(), "know-link {args:?} should have failed");
		String::from_utf8(output.stderr).unwrap()
	}

	/// Asks the process to stop as launchd or a terminal would, and returns what it logged.
	fn terminate(&mut self) -> String {
		let process = self.process.take().expect("the endpoint is running");
		let pid = process.id().to_string();
		assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
		let output = process.wait_with_output().unwrap();
		assert!(output.status.success(), "a signalled endpoint exits cleanly: {:?}", output.status);
		String::from_utf8(output.stderr).unwrap()
	}
}

impl Drop for Endpoint {
	fn drop(&mut self) {
		if let Some(mut process) = self.process.take() {
			let _ = process.kill();
			let _ = process.wait();
		}
	}
}

/// `know-link --home <home>`, with nothing of the caller's environment deciding how it runs.
fn command(home: &Path) -> Command {
	let mut command = Command::new(BIN);
	command.arg("--home").arg(home);
	for (name, _) in std::env::vars_os() {
		if name.to_string_lossy().starts_with("KNOW_LINK_") {
			command.env_remove(name);
		}
	}
	command
}

fn cli(home: &Path, args: &[&str]) -> Output {
	command(home).args(args).output().unwrap()
}

// The commands block this thread while the stand-in knowds answer on the others.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_processes_attach_to_their_knowds_and_ping_each_other() {
	let mut alpha = Endpoint::start("alpha").await;
	let mut beta = Endpoint::start("beta").await;
	assert_eq!(alpha.ok(&["id"]), alpha.id);
	assert_ne!(alpha.id, beta.id);
	assert_eq!(alpha.knowd.seen().hellos[0]["instance"]["name"], "alpha");

	// The endpoint made the secret its knowd reads, for the owner only.
	let secret = alpha.home.path().join("knowd.secret");
	assert_eq!(std::fs::metadata(&secret).unwrap().permissions().mode() & 0o777, 0o600);
	assert_eq!(
		alpha.knowd.seen().hellos[0]["secret"],
		std::fs::read_to_string(&secret).unwrap().trim()
	);

	let status = alpha.ok(&["status"]);
	assert!(
		status.contains(&format!("id:      {}", alpha.id)) && status.contains("name:    alpha (chosen)"),
		"{status}"
	);
	assert!(status.contains(&format!("knowd:   {} attached", alpha.knowd.url())), "{status}");
	assert!(status.contains(&format!("hints:   {}", alpha.hints[0])), "{status}");
	assert!(status.contains("listen:  UDP 127.0.0.1:"), "{status}");
	// What is on, and what that means for who can find or reach the instance.
	assert!(status.contains("reach:   local network only"), "{status}");
	for line in [
		"relay            off: connects to no relay.",
		"lookup by id     off: its id is published nowhere",
		"port mapping     off: the router is not asked to open a port",
		"local discovery  off: announces nothing and looks for nobody",
	] {
		assert!(status.contains(line), "{line}: {status}");
	}
	assert!(status.contains("peers:   0 listed by knowd, 0 connected"), "{status}");
	assert!(alpha.fails(&["ping", "beta"]).contains("no peer has the id or name"));

	// Who is a peer is knowd's to say; the endpoint and its commands follow.
	alpha.list(&beta, "beta").await;
	beta.list(&alpha, "laptop").await;
	let status = alpha.ok(&["status"]);
	assert!(status.contains("peers:   1 listed by knowd, 0 connected"), "{status}");
	assert!(status.contains(&format!("         beta ({})", &beta.id[..10])), "{status}");

	let there = alpha.ok(&["ping", "beta", "--count", "2"]);
	assert!(there.contains(&format!("PING beta ({})", beta.id)), "{there}");
	assert!(there.contains("seq=1 time=") && there.contains("seq=2 time="), "{there}");
	assert!(
		there.contains("path=direct 127.0.0.1:") && there.contains("--- beta: 2 answered"),
		"{there}"
	);
	let back = beta.ok(&["ping", &alpha.id[..12], "--count", "1"]);
	assert!(back.contains("PING alpha (") && back.contains("path=direct 127.0.0.1:"), "{back}");

	let status: Value = serde_json::from_str(&alpha.ok(&["status", "--json"])).unwrap();
	assert_eq!(status["knowd"], json!({ "url": alpha.knowd.url(), "state": "attached" }));
	assert_eq!(status["peers"], json!([{ "id": beta.id, "name": "beta", "connected": true }]));
	let quiet = json!({ "mdns": "off", "flag": false, "knowd": null, "data": null, "unavailable": null, "seen": 0 });
	assert_eq!(
		status["exposure"],
		json!({ "relay": { "use": "off" }, "lookup": false, "port_mapping": false, "local_discovery": quiet })
	);
	assert_eq!(status["relays"], json!([]));
	assert!(
		beta.ok(&["status"])
			.contains(&format!("         laptop ({})  connected", &alpha.id[..10]))
	);
	let said = |knowd: &FakeKnowd, id: &str| knowd.seen().connected(id);
	assert_eq!(
		(said(&alpha.knowd, &beta.id), said(&beta.knowd, &alpha.id)),
		(Some(true), Some(true))
	);

	// A new name is told to knowd, which is what gives it to peers and puts it in URLs.
	assert_eq!(alpha.ok(&["name", "alpha two"]), "alpha two");
	let update = alpha.knowd.wait("link.update", |seen| seen.updates.first().cloned()).await;
	assert_eq!(update, json!({ "op": "link.update", "name": "alpha two" }));
	assert!(beta.ok(&["ping", "laptop", "--count", "1"]).contains("--- alpha two: 1 answered"));

	// One endpoint per state directory.
	let second = alpha.fails(&["run", "--knowd", &alpha.knowd.url(), "--bind", "127.0.0.1:0"]);
	assert!(second.contains("already running"), "{second}");

	let log = alpha.terminate();
	assert!(log.contains("know-link is running") && log.contains("attached to knowd"), "{log}");
	assert!(log.contains("received SIGTERM") && log.contains("stopped"), "{log}");
	assert!(
		!log.contains(std::fs::read_to_string(&secret).unwrap().trim()),
		"the secret is not logged"
	);
	assert!(alpha.fails(&["status"]).contains("not running"));
	// Beta's knowd hears that alpha is gone.
	let alpha_id = alpha.id.clone();
	beta.knowd
		.wait("alpha went away", |seen| (seen.connected(&alpha_id) == Some(false)).then_some(()))
		.await;
	beta.terminate();
}

#[test]
fn commands_that_need_no_endpoint_and_commands_that_are_knowds_now() {
	let home = tempfile::tempdir().unwrap();
	let ok = |args: &[&str]| {
		let output = cli(home.path(), args);
		assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).unwrap().trim().to_owned()
	};

	let id = ok(&["id"]);
	assert_eq!(id.len(), 64);
	assert_eq!(ok(&["id"]), id, "the key is created once");
	// Derived from the host name on the first ask, and kept from then on: this process cannot
	// change the host name, so what it says is only that the second ask reads the first's answer.
	let derived = ok(&["name"]);
	assert!(!derived.is_empty());
	assert_eq!(ok(&["name"]), derived);
	let stored: Value = serde_json::from_str(&std::fs::read_to_string(home.path().join("instance.json")).unwrap()).unwrap();
	assert_eq!(stored, json!({ "name": derived, "name_source": "derived" }));
	assert_eq!(ok(&["name", "studio"]), "studio");
	assert_eq!(ok(&["name"]), "studio");
	let stored: Value = serde_json::from_str(&std::fs::read_to_string(home.path().join("instance.json")).unwrap()).unwrap();
	assert_eq!(stored, json!({ "name": "studio", "name_source": "chosen" }));
	let help = ok(&["--help"]);
	for gone in ["invite", "pair", "unpair"] {
		assert!(!help.contains(&format!("\n  {gone}")), "{help}");
	}

	for (args, expected) in [
		(&["ping", "anyone"][..], "not running"),
		(&["status"][..], "not running"),
		(&["invite"][..], "unrecognized subcommand"),
		(&["pair", "know://x"][..], "unrecognized subcommand"),
		(&["peers"][..], "unrecognized subcommand"),
		(&["unpair", "x"][..], "unrecognized subcommand"),
		(&["run", "--knowd", "http://127.0.0.1:7575/link"][..], "ws://"),
		(
			&["run", "--bind", "127.0.0.1:0", "--bind", "127.0.0.1:1"][..],
			"one IPv4 and one IPv6",
		),
		(
			&["run", "--relay", "https://relay.example.org", "--public-relays"][..],
			"cannot be used with",
		),
		// Finding by id is finding the relay: without one there is nothing to publish or to dial.
		(&["run", "--lookup"][..], "--lookup needs a relay"),
		// The earlier defaults were on; there is nothing left to turn off by these names.
		(&["run", "--no-relay"][..], "unexpected argument '--no-relay'"),
		(&["run", "--no-lookup"][..], "unexpected argument '--no-lookup'"),
		(&["run", "--no-local-discovery"][..], "unexpected argument '--no-local-discovery'"),
		(&["--log", "loud", "id"][..], "not a log level"),
	] {
		let output = cli(home.path(), args);
		let stderr = String::from_utf8_lossy(&output.stderr);
		assert!(!output.status.success() && stderr.contains(expected), "{args:?}: {stderr}");
	}

	// The environment turns things on as the flags do, and says nothing when it says no.
	let run_with = |name: &str, value: &str| {
		let output = command(home.path())
			.args(["run", "--knowd", "nowhere"])
			.env(name, value)
			.output()
			.unwrap();
		String::from_utf8_lossy(&output.stderr).into_owned()
	};
	assert!(run_with("KNOW_LINK_LOOKUP", "true").contains("--lookup needs a relay"));
	assert!(run_with("KNOW_LINK_LOOKUP", "false").contains("is not a URL"));
	assert!(run_with("KNOW_LINK_RELAY", "not a url").contains("--relay"));
	let help = ok(&["run", "--help"]);
	for name in [
		"KNOW_LINK_PUBLIC_RELAYS",
		"KNOW_LINK_RELAY",
		"KNOW_LINK_LOOKUP",
		"KNOW_LINK_PORT_MAPPING",
		"KNOW_LINK_LOCAL_DISCOVERY",
	] {
		assert!(help.contains(&format!("[env: {name}=")), "{name}: {help}");
	}
	assert!(help.contains("keeps to the local network"), "{help}");
}
