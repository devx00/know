//! The `know-link` binary end to end: two endpoints as separate processes with separate state
//! directories, driven only through the command line. Loopback only: no relay, no lookup.

use std::{
	path::Path,
	process::{Child, Command, Output, Stdio},
	thread::sleep,
	time::{Duration, Instant},
};

use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_know-link");

struct Endpoint {
	home: TempDir,
	/// `None` once the process has been stopped and reaped.
	process: Option<Child>,
}

impl Endpoint {
	fn start(name: &str) -> Self {
		let home = tempfile::tempdir().unwrap();
		assert!(cli(home.path(), &["name", name]).status.success());
		let process = Command::new(BIN)
			.arg("--home")
			.arg(home.path())
			.args(["run", "--no-knowd", "--no-relay", "--no-lookup", "--bind", "127.0.0.1:0"])
			.env_remove("KNOW_LINK_LOG")
			.stdout(Stdio::null())
			.stderr(Stdio::piped())
			.spawn()
			.unwrap();
		let endpoint = Self {
			home,
			process: Some(process),
		};
		let started = Instant::now();
		while !endpoint.run(&["status"]).status.success() {
			assert!(started.elapsed() < Duration::from_secs(20), "the endpoint did not come up");
			sleep(Duration::from_millis(50));
		}
		endpoint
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

fn cli(home: &Path, args: &[&str]) -> Output {
	Command::new(BIN)
		.arg("--home")
		.arg(home)
		.args(args)
		.env_remove("KNOW_LINK_HOME")
		.env_remove("KNOW_LINK_LOG")
		.output()
		.unwrap()
}

#[test]
fn two_processes_pair_through_a_url_and_ping_both_ways() {
	let alpha = Endpoint::start("alpha");
	let beta = Endpoint::start("beta");
	let (alpha_id, beta_id) = (alpha.ok(&["id"]), beta.ok(&["id"]));
	assert_eq!(alpha_id.len(), 64);
	assert_ne!(alpha_id, beta_id);

	let status = alpha.ok(&["status"]);
	assert!(status.contains(&format!("id:     {alpha_id}")), "{status}");
	assert!(status.contains("name:   alpha") && status.contains("knowd:  not used"), "{status}");
	assert!(status.contains("peers:  0 accepted, 0 connected"), "{status}");
	assert!(beta.fails(&["ping", &alpha_id]).contains("not a peer"));

	let url = alpha.ok(&["invite", "--expires", "10m"]);
	assert!(url.starts_with(&format!("know://{alpha_id}?hint=127.0.0.1:")), "{url}");
	assert!(url.contains("&invite="), "{url}");

	assert_eq!(beta.ok(&["pair", &url]), format!("paired with alpha ({alpha_id})"));
	let listed = alpha.ok(&["peers"]);
	assert!(listed.contains(&beta_id) && listed.contains("beta"), "{listed}");
	let listed = beta.ok(&["peers", "--json"]);
	let listed: serde_json::Value = serde_json::from_str(&listed).unwrap();
	assert_eq!(listed[0]["id"], alpha_id.as_str());
	assert_eq!(listed[0]["name"], "alpha");

	// By id from one side, by name from the other.
	let there = beta.ok(&["ping", &alpha_id, "--count", "2"]);
	assert!(there.contains("seq=1 time=") && there.contains("seq=2 time="), "{there}");
	assert!(there.contains("path=direct 127.0.0.1:"), "{there}");
	assert!(there.contains("--- alpha: 2 answered"), "{there}");
	let back = alpha.ok(&["ping", "beta", "--count", "1"]);
	assert!(
		back.contains("path=direct 127.0.0.1:") && back.contains("--- beta: 1 answered"),
		"{back}"
	);
	assert!(alpha.ok(&["status"]).contains("peers:  1 accepted, 1 connected"));

	// The invite was for one use.
	let again = beta.fails(&["pair", &url]);
	assert!(again.contains("already been used"), "{again}");

	assert_eq!(alpha.ok(&["unpair", "beta"]), format!("removed beta ({beta_id})"));
	assert!(alpha.ok(&["status"]).contains("peers:  0 accepted, 0 connected"));
	let refused = beta.fails(&["ping", "alpha"]);
	assert!(refused.contains("refused the connection"), "{refused}");
	assert!(alpha.fails(&["ping", "beta"]).contains("no peer has the id or name"));

	// One endpoint per state directory.
	let second = alpha.fails(&["run", "--no-knowd", "--no-relay", "--no-lookup", "--bind", "127.0.0.1:0"]);
	assert!(second.contains("already running"), "{second}");

	let (mut alpha, mut beta) = (alpha, beta);
	let log = alpha.terminate();
	assert!(
		log.contains("know-link is running") && log.contains("paired: accepted a new peer"),
		"{log}"
	);
	assert!(log.contains("received SIGTERM") && log.contains("stopped"), "{log}");
	assert!(alpha.fails(&["status"]).contains("not running"));
	beta.terminate();
}

#[test]
fn commands_that_need_no_endpoint() {
	let home = tempfile::tempdir().unwrap();
	let ok = |args: &[&str]| {
		let output = cli(home.path(), args);
		assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).unwrap().trim().to_owned()
	};

	let id = ok(&["id"]);
	let other = iroh::SecretKey::generate().public();
	assert_eq!(ok(&["id"]), id, "the key is created once");
	assert_eq!(ok(&["name", "studio"]), "studio");
	assert_eq!(ok(&["name"]), "studio");
	assert_eq!(ok(&["peers"]), "");

	// Without a running endpoint there is no address to hint at.
	let invite = cli(home.path(), &["invite", "--uses", "3", "--expires", "never"]);
	let url = String::from_utf8(invite.stdout).unwrap();
	assert!(url.starts_with(&format!("know://{id}?invite=")), "{url}");
	let note = String::from_utf8(invite.stderr).unwrap();
	assert!(
		note.contains("not running") && note.contains("valid for 3 uses, with no expiry"),
		"{note}"
	);

	for (args, expected) in [
		(&["invite", "--expires", "soon"][..], "not a duration"),
		(&["invite", "--expires", "0s"][..], "expires at once"),
		(&["invite", "--uses", "0"][..], "at least one use"),
		(&["pair", "https://example.org"][..], "expected a know:// URL"),
		(&["pair", &format!("know://{other}")][..], "carries no invite"),
		(&["pair", url.trim()][..], "this instance's own"),
		(&["unpair", "nobody"][..], "no peer has the id or name"),
		(&["status"][..], "not running"),
		(&["run", "--knowd", "http://127.0.0.1:7575"][..], "ws://"),
		(&["--log", "loud", "id"][..], "not a log level"),
	] {
		let output = cli(home.path(), args);
		let stderr = String::from_utf8_lossy(&output.stderr);
		assert!(!output.status.success() && stderr.contains(expected), "{args:?}: {stderr}");
	}
}
