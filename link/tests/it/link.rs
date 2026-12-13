//! Two or three endpoints in one process, each with its own state directory and its own
//! stand-in `knowd`, talking over loopback with no relay and no lookup service.

use std::{
	net::{SocketAddr, UdpSocket},
	time::Instant,
};

use iroh::SecretKey;
use know_link::{
	knowd::KnowdState,
	lan::LocalDiscovery,
	net::{Bind, Exposure, NetConfig, RelayUse},
	node::PathKind,
	proto::Mdns,
	state::StateDir,
};
use serde_json::{Value, json};

use crate::{
	fake_knowd::{FakeKnowd, Reply, peer},
	harness::{Instance, failure, knowd_state, linked, response, run_link},
};

fn connected(to: &Instance) -> impl Fn(&crate::fake_knowd::Seen) -> Option<()> {
	let id = to.id.clone();
	move |seen| (seen.connected(&id) == Some(true)).then_some(())
}

fn disconnected(from: &Instance) -> impl Fn(&crate::fake_knowd::Seen) -> Option<()> {
	let id = from.id.clone();
	move |seen| (seen.connected(&id) == Some(false)).then_some(())
}

#[tokio::test]
async fn a_request_travels_from_knowd_to_knowd_and_the_response_comes_back() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	assert_eq!(a.id.len(), 64);
	assert!(
		a.id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
		"lowercase hex: {}",
		a.id
	);
	assert_ne!(a.id, b.id);
	a.list(&[&b]).await;
	b.list(&[&a]).await;

	b.knowd().respond(|request| match request["req"]["op"].as_str() {
		Some("peer.message") => Reply::ok(json!({ "stored": request["req"]["message"]["id"], "heard_from": request["from"] })),
		_ => Reply::refuse("not_granted", "no grant covers this; the owner of beta can grant it"),
	});

	// Nothing in it is the endpoint's business: it arrives as it left, `id` field and all.
	let carried = json!({
		"op": "peer.message", "id": "not the frame's id", "channel": "direct-1",
		"message": { "id": "m1", "body": "héllo" }, "as": "u1",
		"unknown_to_the_link": [1, null, { "deep": true }],
	});
	let sent = a.send(&b, carried.clone()).await;
	assert_eq!(
		sent,
		json!({ "ok": true, "result": { "response": { "ok": true, "result": { "stored": "m1", "heard_from": a.id } } } })
	);
	assert_eq!(
		b.knowd().seen().requests,
		// The test's instances dial each other on loopback, so what knowd is told of the
		// connection is "direct, and from an address of this machine's own networks".
		[json!({ "op": "link.request", "from": a.id, "alpn": "link", "origin": { "direct": true, "local": true }, "req": carried })]
	);

	// A refusal by the other knowd is a response like any other, code and all.
	let refused = a.send(&b, json!({ "op": "peer.direct", "with": ["u2"] })).await;
	assert_eq!(
		*response(&refused),
		json!({ "ok": false, "error": "no grant covers this; the owner of beta can grant it", "code": "not_granted" })
	);

	// Each knowd is told the other instance is connected, once there has been an answer.
	a.knowd().wait("beta is connected", connected(&b)).await;
	b.knowd().wait("alpha is connected", connected(&a)).await;
	let status = a.status().await;
	assert_eq!(status.knowd.state, KnowdState::Attached);
	assert_eq!(
		(
			status.link.peers.len(),
			status.link.peers[0].name.as_str(),
			status.link.peers[0].connected
		),
		(1, "beta", true)
	);

	// The other way, on the connection alpha opened.
	a.echo();
	let back = b.send(&a, json!({ "op": "peer.accepted", "name": "beta" })).await;
	assert_eq!(
		*response(&back),
		json!({ "ok": true, "result": { "echo": { "op": "peer.accepted", "name": "beta" } } })
	);
	assert_eq!(a.knowd().seen().requests[0]["from"], b.id);

	// Many at once share the connection and come back each with its own answer.
	let many = (0..20).map(|n| a.send(&b, json!({ "op": "peer.message", "message": { "id": n } })));
	for (n, sent) in futures_util::future::join_all(many).await.iter().enumerate() {
		assert_eq!(response(sent)["result"]["stored"], n);
	}

	// One connection carried all of it: neither knowd heard of a second or of one lost.
	assert_eq!(a.knowd().seen().peers, [(b.id.clone(), true)]);
	assert_eq!(b.knowd().seen().peers, [(a.id.clone(), true)]);
}

#[tokio::test]
async fn ping_and_whoami_are_the_endpoints_own_and_never_reach_knowd() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;
	a.list(&[&b]).await;
	// What beta's knowd calls alpha is not what alpha calls itself.
	b.list_exactly(vec![peer(&a.id, "the laptop", &a.hints)]).await;

	let report = a.ping("beta").await.unwrap();
	assert_eq!((report.id.to_string(), report.name.as_str()), (b.id.clone(), "beta"));
	assert!(report.connect_us.is_some(), "the first ping connects");
	let path = report.selected_path().expect("a selected path");
	assert_eq!(path.kind, PathKind::Direct);
	assert!(path.addr.starts_with("127.0.0.1:"), "{report:?}");

	// By the start of its id, and back over the same connection.
	assert_eq!(a.ping(&b.id[..10]).await.unwrap().connect_us, None);
	let back = b.ping("the laptop").await.unwrap();
	assert_eq!((back.name.as_str(), back.connect_us), ("alpha", None));
	assert!(
		b.ping("alpha")
			.await
			.unwrap_err()
			.to_string()
			.contains("no peer has the id or name")
	);

	// knowd can ask too; the far endpoint answers without asking its own.
	let who = a.send(&b, json!({ "op": "link.whoami" })).await;
	assert_eq!(
		*response(&who),
		json!({ "ok": true, "result": { "id": a.id, "name": "the laptop" } })
	);
	let ping = a.send(&b, json!({ "op": "link.ping" })).await;
	assert_eq!(*response(&ping), json!({ "ok": true, "result": { "id": b.id, "name": "beta" } }));

	// On the pair protocol they are not answered, and not passed on either.
	let stranger = a
		.knowd()
		.send(&b.id, "pair", json!({ "op": "link.whoami" }), &b.hints, 10_000)
		.await;
	assert_eq!(response(&stranger)["code"], "unsupported");
	assert!(b.knowd().seen().requests.is_empty());
	assert!(a.knowd().seen().requests.is_empty());
}

#[tokio::test]
async fn the_pair_protocol_carries_a_stranger_to_knowd_which_opens_the_gate() {
	let a = Instance::start("alpha").await;
	let b = Instance::start("beta").await;

	// Beta's knowd already lists alpha, having been given its URL. Alpha knows nothing of beta.
	b.list(&[&a]).await;
	let turned_away = b.send(&a, json!({ "op": "peer.directory" })).await;
	assert_eq!(failure(&turned_away), "not_accepted");
	assert!(
		a.knowd().seen().requests.is_empty(),
		"nothing of a stranger's reaches knowd on know/link/1"
	);
	assert_eq!(
		b.knowd().seen().peers,
		[],
		"an instance that turns this one away was never connected"
	);

	// Alpha's knowd takes one token. Accepting, it lists beta first and then answers.
	let beta_listed = peer(&b.id, "desk", &[]);
	let alpha = a.id.clone();
	a.knowd().respond(move |request| {
		if request["req"]["op"] != "peer.pair" {
			return Reply::ok(json!({ "echo": request["req"] }));
		}
		if request["req"]["token"] != "k3" {
			return Reply::refuse("invite_unknown", "this invite is not recognised");
		}
		let result = json!({ "instance": { "id": alpha, "name": "alpha" }, "tier": "peer", "principals": [] });
		Reply::ok(result).listing(vec![beta_listed.clone()])
	});

	// A third instance, in nobody's list, may ask on know/pair/1 and is answered by knowd.
	let c = Instance::start("gamma").await;
	let pair = |token: &str| json!({ "op": "peer.pair", "name": "desk", "token": token, "to": null, "as": null, "principals": [] });
	let wrong = c.knowd().send(&a.id, "pair", pair("nope"), &a.hints, 10_000).await;
	assert_eq!(
		*response(&wrong),
		json!({ "ok": false, "error": "this invite is not recognised", "code": "invite_unknown" })
	);
	assert_eq!(
		a.knowd().seen().requests,
		[json!({ "op": "link.request", "from": c.id, "alpn": "pair", "origin": { "direct": true, "local": true }, "req": pair("nope") })]
	);
	assert!(a.status().await.link.peers.is_empty(), "asking opened nothing");

	let paired = b.knowd().send(&a.id, "pair", pair("k3"), &a.hints, 10_000).await;
	assert_eq!(response(&paired)["result"]["tier"], "peer");
	let request = a.knowd().seen().requests[1].clone();
	assert_eq!((&request["from"], &request["alpn"]), (&json!(b.id), &json!("pair")));

	// The gate was open before the answer left. Alpha's knowd has no address for beta (it
	// dialled, and gave none): the endpoint dials back where the pairing came from.
	b.echo();
	let back = a.send(&b, json!({ "op": "peer.accepted", "name": "alpha" })).await;
	assert_eq!(response(&back)["result"]["echo"]["op"], "peer.accepted");
	let onward = b.send(&a, json!({ "op": "peer.directory" })).await;
	assert_eq!(response(&onward)["result"]["echo"]["op"], "peer.directory");
	a.knowd().wait("beta is connected", connected(&b)).await;
	b.knowd().wait("alpha is connected", connected(&a)).await;
	assert_eq!(a.status().await.link.peers[0].name, "desk");

	// Gamma is still nobody.
	let still = c.knowd().send(&a.id, "pair", pair("nope"), &a.hints, 10_000).await;
	assert_eq!(response(&still)["code"], "invite_unknown");
	assert_eq!(c.knowd().seen().peers, []);
}

#[tokio::test]
async fn the_gate_follows_knowds_peer_list() {
	let (a, b) = linked("alpha", "beta").await;
	assert_eq!(response(&a.send(&b, json!({ "op": "peer.directory" })).await)["ok"], true);
	a.knowd().wait("beta is connected", connected(&b)).await;
	b.knowd().wait("alpha is connected", connected(&a)).await;

	// Alpha's knowd removes beta: the connection beta has is cut, and both knowds hear of it.
	a.list(&[]).await;
	a.knowd().wait("beta went away", disconnected(&b)).await;
	b.knowd().wait("alpha went away", disconnected(&a)).await;
	assert!(a.status().await.link.peers.is_empty());
	assert!(!b.status().await.link.peers[0].connected);

	// Beta still lists alpha and dials again: turned away at the door.
	let heard = a.knowd().seen().requests.len();
	assert_eq!(failure(&b.send(&a, json!({ "op": "peer.message" })).await), "not_accepted");
	assert_eq!(a.knowd().seen().requests.len(), heard);
	// And alpha's endpoint will not carry anything to an instance its knowd does not list.
	let unlisted = a.send(&b, json!({ "op": "peer.message" })).await;
	assert_eq!(failure(&unlisted), "bad_request");
	assert!(unlisted["error"].as_str().unwrap().contains("not a peer"), "{unlisted}");
	assert!(a.ping("beta").await.is_err());
	assert_eq!(b.knowd().seen().peers, [(a.id.clone(), true), (a.id.clone(), false)]);

	// Listed again, it gets through again.
	a.list(&[&b]).await;
	assert_eq!(response(&b.send(&a, json!({ "op": "peer.message" })).await)["ok"], true);
	a.knowd().wait("beta is back", connected(&b)).await;
	b.knowd().wait("alpha is back", connected(&a)).await;
}

/// An endpoint that is up without its `knowd` has no peer list to answer from, and a receiver
/// reads a close as "not a peer" as the source's answer about a subscription: it stopped one and
/// put its copies away over a source that was merely starting. The two are therefore closed with
/// different codes.
#[tokio::test]
async fn an_endpoint_whose_knowd_has_not_listed_its_peers_says_so_rather_than_turning_them_away() {
	// A pinned port, so that the endpoint comes back where beta already knows it to be: what this
	// is about is the gate, not an address beta would have to be told again.
	let port = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
	let net = NetConfig {
		bind: Bind::Exactly(vec![SocketAddr::from(([127, 0, 0, 1], port))]),
		..NetConfig::loopback()
	};
	let mut alpha = Instance::start_with("alpha", net).await;
	let beta = Instance::start("beta").await;
	alpha.list(&[&beta]).await;
	beta.list(&[&alpha]).await;
	alpha.echo();
	beta.echo();
	assert_eq!(response(&beta.send(&alpha, json!({ "op": "peer.message" })).await)["ok"], true);

	// Alpha's knowd goes away and its endpoint is started again while it is gone: it is listening,
	// and knows of nobody.
	let addr = alpha.stop_knowd().await;
	alpha.stop_link().await;
	alpha.start_link_alone(addr).await;
	assert_eq!(failure(&beta.send(&alpha, json!({ "op": "peer.message" })).await), "not_ready");

	// What happens once its knowd is back — the gate rebuilt and requests carried again — is
	// `the_endpoint_reattaches_when_knowd_comes_back_and_rebuilds_its_gate`; waiting for it here
	// would be waiting out the endpoint's reconnect backoff, which this has nothing to say about.
}

#[tokio::test]
async fn link_send_fails_only_on_transport_and_says_how_far_it_got() {
	let (a, mut b) = linked("alpha", "beta").await;
	let ghost = SecretKey::generate().public().to_string();
	let request = || json!({ "op": "peer.message", "message": { "id": "m" } });

	// unreachable: nowhere to dial (lookup by id is off in these tests). Nothing was sent.
	a.list_exactly(vec![b.as_peer(), peer(&ghost, "ghost", &[])]).await;
	let nowhere = a.knowd().send(&ghost, "link", request(), &[], 10_000).await;
	assert_eq!(failure(&nowhere), "unreachable");

	// unreachable: an address where nothing answers. The budget covers the dialling.
	let dead = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().to_string();
	let started = Instant::now();
	let silent = a.knowd().send(&ghost, "pair", request(), &[dead], 1_500).await;
	assert_eq!(failure(&silent), "unreachable");
	assert!(started.elapsed().as_secs() < 6, "took {:?}", started.elapsed());

	// timeout: the request went out, and beta's knowd keeps it to itself.
	b.knowd().respond(|_| Reply::silence());
	let started = Instant::now();
	let unanswered = a.knowd().send(&b.id, "link", request(), &[], 1_000).await;
	assert_eq!(failure(&unanswered), "timeout");
	assert!(started.elapsed().as_millis() >= 900, "took {:?}", started.elapsed());
	assert_eq!(b.knowd().seen().requests.len(), 1, "it did go out");

	// lost: beta's endpoint goes down with the request in its hands.
	let beta = b.id.clone();
	let (lost, ()) = tokio::join!(a.knowd().send(&beta, "link", request(), &[], 20_000), async {
		b.knowd()
			.wait("the second request", |seen| (seen.requests.len() == 2).then_some(()))
			.await;
		b.stop_link().await;
	});
	assert_eq!(failure(&lost), "lost");
	// Beta never answered anything, so alpha's knowd was never told it was connected.
	assert_eq!(a.knowd().seen().peers, []);

	// unreachable again: beta is down, at an address that was good a moment ago.
	let down = a.knowd().send(&beta, "link", request(), &[], 1_500).await;
	assert_eq!(failure(&down), "unreachable");

	// What knowd asks wrongly is refused before anything is dialled.
	let me = a.id.clone();
	for (send, code) in [
		(
			json!({ "op": "link.send", "to": beta, "alpn": "smoke", "req": request(), "timeout_ms": 1000 }),
			"bad_request",
		),
		(
			json!({ "op": "link.send", "to": beta, "alpn": "link", "req": { "no": "op" }, "timeout_ms": 1000 }),
			"bad_request",
		),
		(
			json!({ "op": "link.send", "to": beta, "alpn": "link", "req": request(), "timeout_ms": 0 }),
			"bad_request",
		),
		(
			json!({ "op": "link.send", "to": "beta", "alpn": "link", "req": request(), "timeout_ms": 1000 }),
			"bad_request",
		),
		(
			json!({ "op": "link.send", "to": me, "alpn": "pair", "req": request(), "timeout_ms": 1000 }),
			"bad_request",
		),
		(json!({ "op": "link.fly" }), "unsupported"),
	] {
		assert_eq!(failure(&a.knowd().command(send.clone()).await), code, "{send}");
	}

	// Beta is back, on another port; then its knowd goes away. Its endpoint still accepts
	// alpha and answers for the absent knowd: a response, so not a failure of link.send.
	b.start_link().await;
	a.list(&[&b]).await;
	b.stop_knowd().await;
	knowd_state(&b.state, |state| matches!(state, KnowdState::Disconnected { .. })).await;
	let orphan = a.send(&b, request()).await;
	assert_eq!(response(&orphan)["code"], "internal");
	assert!(
		!response(&orphan)["error"].as_str().unwrap().contains("knowd"),
		"another instance is not told why: {orphan}"
	);
}

#[tokio::test]
async fn the_endpoint_reattaches_when_knowd_comes_back_and_rebuilds_its_gate() {
	let (mut a, b) = linked("alpha", "beta").await;
	assert_eq!(response(&a.send(&b, json!({ "op": "peer.directory" })).await)["ok"], true);
	b.knowd().wait("alpha is connected", connected(&a)).await;

	// knowd goes away. The endpoint keeps its last list: beta stays connected and is pinged,
	// and what beta asks is answered `internal` in knowd's place.
	let addr = a.stop_knowd().await;
	knowd_state(&a.state, |state| matches!(state, KnowdState::Disconnected { .. })).await;
	a.ping("beta").await.unwrap();
	assert_eq!(response(&b.send(&a, json!({ "op": "peer.message" })).await)["code"], "internal");
	assert_eq!(
		b.knowd().seen().peers,
		[(a.id.clone(), true)],
		"beta's knowd heard of no disconnection"
	);

	// It comes back knowing nothing. The endpoint says hello again with the same secret and
	// id, takes the list, and says who is connected, since knowd starts from nobody.
	a.start_knowd(addr, vec![b.as_peer()]).await;
	let hello = a.knowd().seen().hellos[0].clone();
	assert_eq!(
		(&hello["op"], &hello["version"], &hello["instance"]),
		(&json!("link.hello"), &json!(1), &json!({ "id": a.id, "name": "alpha" }))
	);
	assert_eq!(hello["hints"], json!(a.hints));
	a.knowd().wait("beta is still connected", connected(&b)).await;
	a.echo();
	assert_eq!(response(&b.send(&a, json!({ "op": "peer.message" })).await)["ok"], true);
	assert_eq!(a.knowd().seen().requests.len(), 1);

	// It goes and comes back again, this time without beta in its list: beta is cut.
	let addr = a.stop_knowd().await;
	a.start_knowd(addr, Vec::new()).await;
	b.knowd().wait("alpha cut the connection", disconnected(&a)).await;
	assert_eq!(failure(&b.send(&a, json!({ "op": "peer.message" })).await), "not_accepted");
	assert!(a.status().await.link.peers.is_empty());
	// Alpha's knowd is told on its own connection; beta having noticed does not mean it has arrived.
	a.knowd().wait("alpha's knowd is told beta is gone", disconnected(&b)).await;
}

#[tokio::test]
async fn instances_that_dial_each_other_at_once_both_get_through() {
	let (a, b) = linked("alpha", "beta").await;
	let ask = || json!({ "op": "peer.directory" });
	for _ in 0..4 {
		let (there, back) = tokio::join!(a.send(&b, ask()), b.send(&a, ask()));
		assert_eq!(response(&there)["ok"], true);
		assert_eq!(response(&back)["ok"], true);
	}
	a.knowd().wait("beta is connected", connected(&b)).await;
	b.knowd().wait("alpha is connected", connected(&a)).await;
	// Two connections may be open for a while; each knowd hears of one peer, connected, once.
	assert_eq!(a.knowd().seen().peers, [(b.id.clone(), true)]);
	assert_eq!(b.knowd().seen().peers, [(a.id.clone(), true)]);
}

#[tokio::test]
async fn a_knowd_that_refuses_the_secret_is_reported_and_nobody_is_let_in() {
	for (knowds_secret, code) in [("not the endpoint's secret\n", "unauthorized"), ("", "disabled")] {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path().join("link")).unwrap();
		let elsewhere = dir.path().join("knowd.secret");
		std::fs::write(&elsewhere, knowds_secret).unwrap();
		let knowd = FakeKnowd::start(&elsewhere, Vec::new()).await;
		let link = run_link(&state, knowd.url(), know_link::net::NetConfig::loopback());

		knowd.wait("a refused hello", |seen| (seen.refused > 0).then_some(())).await;
		let refused = knowd_state(&state, |state| matches!(state, KnowdState::Refused { .. })).await;
		assert!(
			matches!(&refused, KnowdState::Refused { code: Some(given), .. } if given == code),
			"{refused:?}"
		);
		assert!(knowd.seen().hellos.is_empty());
		link.stop().await;
	}
}

#[tokio::test]
async fn only_the_link_path_of_knowd_is_attached_to() {
	let a = Instance::start("alpha").await;
	let hello = a.knowd().seen().hellos[0].clone();
	let secret = std::fs::read_to_string(a.state.path(know_link::state::KNOWD_SECRET_FILE)).unwrap();
	assert_eq!(hello["secret"], secret.trim());
	assert_eq!(secret.trim().len(), 64);
	assert_eq!(hello["relays"], Value::Array(Vec::new()), "no relay is used in these tests");
	assert_eq!(a.hints.len(), 1, "{:?}", a.hints);
	assert!(a.hints[0].starts_with("127.0.0.1:"));

	// The stand-in serves /link only, as knowd keeps /ws for sessions.
	let dir = tempfile::tempdir().unwrap();
	let state = StateDir::open(dir.path()).unwrap();
	let url = a.knowd().url().replace("/link", "/ws");
	let link = run_link(&state, url, know_link::net::NetConfig::loopback());
	let away = knowd_state(&state, |state| matches!(state, KnowdState::Disconnected { .. })).await;
	assert!(away.to_string().contains("404"), "{away}");
	link.stop().await;
}

#[tokio::test]
async fn an_instance_that_uses_no_relay_dials_none() {
	let a = Instance::start("alpha").await;
	let status = a.status().await.link;
	let nothing_on = Exposure {
		relay: RelayUse::Off,
		lookup: false,
		port_mapping: false,
		local_discovery: LocalDiscovery {
			mdns: Mdns::Off,
			flag: false,
			knowd: None,
			data: None,
			unavailable: None,
			seen: 0,
		},
	};
	assert_eq!(status.exposure, nothing_on);
	assert_eq!(status.exposure.summary(), "local network only");
	assert!(status.relays.is_empty());

	// What a URL's `relay=` gives is no address to this instance: it says so at once, and
	// connects to no relay to find out.
	let ghost = SecretKey::generate().public().to_string();
	let relays = json!(["https://use1-1.relay.n0.iroh.link./"]);
	let request = json!({ "op": "peer.pair", "name": "alpha", "token": null });
	let send = |alpn: &str| json!({ "op": "link.send", "to": ghost, "alpn": alpn, "req": request, "hints": [], "relays": relays, "timeout_ms": 10_000 });
	let started = Instant::now();
	let sent = a.knowd().command(send("pair")).await;
	assert_eq!(failure(&sent), "unreachable");
	assert!(sent["error"].as_str().unwrap().contains("dialled without a relay"), "{sent}");

	// The same for a peer its knowd lists with a relay and nothing else.
	a.list_exactly(vec![json!({ "id": ghost, "name": "ghost", "hints": [], "relays": relays })])
		.await;
	assert_eq!(failure(&a.knowd().command(send("link")).await), "unreachable");
	assert!(started.elapsed().as_secs() < 3, "nothing was waited for: {:?}", started.elapsed());
}

/// What `knowd` asks of the local network reaches the endpoint, when it attaches and after.
/// An endpoint on loopback has no network to do it on: it takes the question, does nothing,
/// and `status` says why.
#[tokio::test]
async fn knowd_says_what_the_endpoint_does_on_the_local_network() {
	let mut a = Instance::start("alpha").await;
	let asked = |mdns: &str, data: Value| json!({ "op": "link.discovery", "mdns": mdns, "data": data });

	let taken = a.knowd().command(asked("announce", json!("know1;n=alpha;q=a"))).await;
	assert_eq!(taken, json!({ "ok": true, "result": {} }));
	let local = a.status().await.link.exposure.local_discovery;
	assert_eq!(
		(local.mdns, local.knowd, local.flag, local.seen),
		(Mdns::Off, Some(Mdns::Announce), false, 0)
	);
	assert_eq!(local.unavailable.as_deref(), Some("the endpoint is bound to loopback alone"));

	// What cannot be read or announced is refused, and changes nothing.
	for (asked, why) in [
		(asked("listen", json!("x".repeat(246))), "246 bytes"),
		(asked("loud", Value::Null), "loud"),
		(json!({ "op": "link.discovery" }), "mdns"),
	] {
		let refused = a.knowd().command(asked).await;
		assert_eq!(failure(&refused), "bad_request");
		assert!(refused["error"].as_str().unwrap().contains(why), "{refused}");
	}
	assert_eq!(a.status().await.link.exposure.local_discovery.knowd, Some(Mdns::Announce));

	let taken = a.knowd().command(asked("off", Value::Null)).await;
	assert_eq!(taken, json!({ "ok": true, "result": {} }));
	let local = a.status().await.link.exposure.local_discovery;
	assert_eq!((local.knowd, local.unavailable), (Some(Mdns::Off), None));

	// An endpoint that starts anew knows nothing of it until `knowd` says so again.
	a.stop_link().await;
	a.knowd().hello_discovery(json!({ "mdns": "listen", "data": null }));
	a.start_link().await;
	knowd_state(&a.state, |state| *state == KnowdState::Attached).await;
	assert_eq!(a.status().await.link.exposure.local_discovery.knowd, Some(Mdns::Listen));
	assert!(a.knowd().seen().sightings.is_empty());
}
