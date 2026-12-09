//! Over the real network: number 0's public relays and lookup service, and mDNS on the local
//! one. Not run by default; `cargo test -- --ignored` runs them on a machine that is online.

use std::{
	net::{Ipv4Addr, SocketAddr},
	time::{Duration, Instant},
};

use know_link::{
	net::{Bind, NetConfig, Relays, is_local},
	proto::Mdns,
};
use serde_json::{Value, json};

use crate::harness::{Instance, failure, response};

/// A newly built binary can take half a minute to reach a relay on macOS.
const ONLINE: Duration = Duration::from_secs(90);
/// The network is asked who is there every five seconds.
const HEARD: Duration = Duration::from_secs(30);
/// An endpoint that stopped announcing is missed after about three rounds of asking.
const MISSED: Duration = Duration::from_secs(60);

/// What `--public-relays` (and `--lookup`) turn on.
fn public(lookup: bool) -> NetConfig {
	NetConfig {
		relays: Relays::Public,
		lookup,
		bind: any_port(),
		..NetConfig::default()
	}
}

fn any_port() -> Bind {
	Bind::Exactly(vec![SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))])
}

/// What `--local-discovery` turns on, with no relay, no lookup service and no port mapping.
/// Each knowd knows the other instance's id and nothing else, and the endpoints find each
/// other on the local network.
#[tokio::test]
#[ignore = "announces on the local network (mDNS)"]
async fn peers_on_one_network_find_each_other_by_id_with_local_discovery() {
	let lan_only = || NetConfig {
		local_discovery: true,
		bind: any_port(),
		..NetConfig::default()
	};
	let a = Instance::start_with("alpha", lan_only()).await;
	let b = Instance::start_with("beta", lan_only()).await;
	for instance in [&a, &b] {
		let status = instance.status().await;
		assert!(status.link.exposure.local_only());
		let local = status.link.exposure.local_discovery;
		assert_eq!((local.mdns, local.flag, local.knowd), (Mdns::Announce, true, None));
		assert!(status.link.relays.is_empty());
		println!("{}: hints {:?}", instance.name, instance.hints);
	}

	a.list_exactly(vec![json!({ "id": b.id, "name": "beta", "hints": [], "relays": [] })])
		.await;
	b.list_exactly(vec![json!({ "id": a.id, "name": "alpha", "hints": [], "relays": [] })])
		.await;
	b.echo();
	let started = Instant::now();
	let sent = a.send(&b, json!({ "op": "peer.directory" })).await;
	assert_eq!(response(&sent)["result"]["echo"]["op"], "peer.directory");
	println!("found and answered in {:?}", started.elapsed());
	println!("ping: {:?}", a.ping("beta").await.unwrap());

	// Each knowd is told of the other, though neither asked for anything.
	let seen = a
		.knowd()
		.wait_within(HEARD, "link.seen for beta", |seen| seen.on_the_network(&b.id).cloned());
	let seen = seen.await;
	println!("alpha saw beta: {seen}");
	assert_eq!(seen["data"], Value::Null);
	b.knowd()
		.wait_within(HEARD, "link.seen for alpha", |seen| seen.on_the_network(&a.id).cloned())
		.await;

	// The option is a floor: knowd's `off` does not silence an endpoint started to announce.
	let taken = a.knowd().command(discovery("off", Value::Null)).await;
	assert_eq!(taken, json!({ "ok": true, "result": {} }));
	let local = a.status().await.link.exposure.local_discovery;
	assert_eq!((local.mdns, local.knowd, local.seen), (Mdns::Announce, Some(Mdns::Off), 1));
}

fn discovery(mdns: &str, data: Value) -> Value {
	json!({ "op": "link.discovery", "mdns": mdns, "data": data })
}

/// Nothing is on when the endpoints start. Their `knowd`s have one announce and the other
/// listen, change what is announced, and turn it off again, while the endpoints run.
#[tokio::test]
#[ignore = "announces on the local network (mDNS)"]
async fn knowd_turns_local_discovery_on_and_off_while_the_endpoints_run() {
	let quiet = || NetConfig {
		bind: any_port(),
		..NetConfig::default()
	};
	let mut a = Instance::start_with("alpha", quiet()).await;
	let b = Instance::start_with("beta", quiet()).await;
	let peers_of_a = vec![json!({ "id": b.id, "name": "beta", "hints": [], "relays": [] })];
	a.list_exactly(peers_of_a.clone()).await;
	b.list_exactly(vec![json!({ "id": a.id, "name": "alpha", "hints": [], "relays": [] })])
		.await;
	a.echo();
	for instance in [&a, &b] {
		let local = instance.status().await.link.exposure.local_discovery;
		assert_eq!((local.mdns, local.flag, local.knowd), (Mdns::Off, false, None));
	}
	assert_eq!(failure(&b.send(&a, json!({ "op": "peer.directory" })).await), "unreachable");

	let taken = |answer: Value| assert_eq!(answer, json!({ "ok": true, "result": {} }));
	let card = "know1;n=alpha;u=Ada%20L;k=0123456789abcdef;q=a";
	taken(a.knowd().command(discovery("announce", json!(card))).await);
	taken(b.knowd().command(discovery("listen", Value::Null)).await);
	let started = Instant::now();
	let seen = b
		.knowd()
		.wait_within(HEARD, "link.seen for alpha", |seen| seen.on_the_network(&a.id).cloned());
	let seen = seen.await;
	println!("beta saw alpha after {:?}: {seen}", started.elapsed());
	assert_eq!(seen["data"], card);
	let addrs: Vec<SocketAddr> = serde_json::from_value(seen["addrs"].clone()).unwrap();
	assert!(!addrs.is_empty());
	assert!(
		addrs.iter().all(|addr| is_local(addr.ip()) && !addr.ip().is_loopback()),
		"{addrs:?}"
	);
	let local = a.status().await.link.exposure.local_discovery;
	assert_eq!(
		(local.mdns, local.knowd, local.data.as_deref()),
		(Mdns::Announce, Some(Mdns::Announce), Some(card))
	);
	let local = b.status().await.link.exposure.local_discovery;
	assert_eq!((local.mdns, local.data, local.seen), (Mdns::Listen, None, 1));

	// The one that listens finds the one that announces by its id.
	let sent = b.send(&a, json!({ "op": "peer.directory" })).await;
	assert_eq!(response(&sent)["result"]["echo"]["op"], "peer.directory");

	// What is announced changes without anything being lost from sight.
	let renamed = "know1;n=alpha%202;q=i";
	taken(a.knowd().command(discovery("announce", json!(renamed))).await);
	b.knowd()
		.wait_within(HEARD, "alpha's new line", |seen| {
			seen.on_the_network(&a.id).filter(|seen| seen["data"] == renamed).cloned()
		})
		.await;

	// Listening announces nothing: in all this time alpha has heard nobody.
	tokio::time::sleep(Duration::from_secs(12)).await;
	assert_eq!(a.knowd().seen().sightings, Vec::<Value>::new());
	assert_eq!(a.status().await.link.exposure.local_discovery.seen, 0);

	// Beta announces too, with no line. It hears alpha again within the time it has for that,
	// so alpha is never reported gone.
	taken(b.knowd().command(discovery("announce", Value::Null)).await);
	let seen = a
		.knowd()
		.wait_within(HEARD, "link.seen for beta", |seen| seen.on_the_network(&b.id).cloned());
	assert_eq!(seen.await["data"], Value::Null);
	tokio::time::sleep(Duration::from_secs(25)).await;
	let said = b.knowd().seen().sightings;
	assert!(said.iter().all(|said| said["push"] == "link.seen"), "{said:?}");
	assert_eq!(b.status().await.link.exposure.local_discovery.seen, 1);

	// A knowd that comes back says nothing new here: the endpoint goes on as it was, and
	// tells it all that is seen.
	let addr = a.stop_knowd().await;
	a.start_knowd(addr, peers_of_a).await;
	a.knowd()
		.wait_within(HEARD, "link.seen for beta again", |seen| seen.on_the_network(&b.id).cloned())
		.await;
	assert_eq!(a.status().await.link.exposure.local_discovery.mdns, Mdns::Announce);

	// Off: alpha forgets what it saw at once, and beta misses it after a while.
	taken(a.knowd().command(discovery("off", Value::Null)).await);
	let stopped = Instant::now();
	let gone = |seen: &crate::fake_knowd::Seen, id: &str| seen.last_said(id).filter(|said| said["push"] == "link.gone").cloned();
	a.knowd().wait("link.gone for beta", |seen| gone(seen, &b.id)).await;
	let local = a.status().await.link.exposure.local_discovery;
	assert_eq!((local.mdns, local.knowd, local.seen), (Mdns::Off, Some(Mdns::Off), 0));
	b.knowd().wait_within(MISSED, "link.gone for alpha", |seen| gone(seen, &a.id)).await;
	println!("beta missed alpha {:?} after it stopped announcing", stopped.elapsed());
	assert_eq!(b.status().await.link.exposure.local_discovery.seen, 0);
}

/// The relays the endpoint told its `knowd` it is reached through, once it is at one.
async fn relays(instance: &Instance) -> Vec<Value> {
	let told = instance.knowd().wait_within(ONLINE, "a link.update with relays", |seen| {
		// In `link.hello` if the endpoint was at a relay by then, else in a `link.update`.
		let mut said = seen.hellos.iter().chain(&seen.updates).filter_map(|said| said["relays"].as_array());
		said.rfind(|relays| !relays.is_empty()).cloned()
	});
	told.await
}

#[tokio::test]
#[ignore = "uses number 0's public relays"]
async fn a_relay_url_is_enough_to_reach_an_instance() {
	let a = Instance::start_with("alpha", public(false)).await;
	let b = Instance::start_with("beta", public(false)).await;
	let (at_a, at_b) = (relays(&a).await, relays(&b).await);
	println!("alpha: relays {at_a:?}, hints {:?}", a.hints);
	println!("beta:  relays {at_b:?}, hints {:?}", b.hints);

	// Each knowd has only the other's relay, as from a URL with `relay=` and no `hint=`.
	a.list_exactly(vec![json!({ "id": b.id, "name": "beta", "hints": [], "relays": at_b })])
		.await;
	b.list_exactly(vec![json!({ "id": a.id, "name": "alpha", "hints": [], "relays": at_a })])
		.await;
	b.echo();
	let sent = a.send(&b, json!({ "op": "peer.directory" })).await;
	assert_eq!(response(&sent)["result"]["echo"]["op"], "peer.directory");

	let first = a.ping("beta").await.unwrap();
	println!("first ping: {first:?}");
	tokio::time::sleep(Duration::from_secs(5)).await;
	let later = a.ping("beta").await.unwrap();
	println!("after 5s:   {later:?}");
}

#[tokio::test]
#[ignore = "uses number 0's public relays and lookup service"]
async fn an_instance_is_found_by_its_id_alone() {
	let a = Instance::start_with("alpha", public(true)).await;
	let b = Instance::start_with("beta", public(true)).await;
	// At a relay, and therefore published under its id.
	relays(&b).await;
	relays(&a).await;

	a.list_exactly(vec![json!({ "id": b.id, "name": "beta", "hints": [], "relays": [] })])
		.await;
	b.list_exactly(vec![json!({ "id": a.id, "name": "alpha", "hints": [], "relays": [] })])
		.await;
	b.echo();
	// The record may take a moment to be served.
	let mut sent = Value::Null;
	for _ in 0..10 {
		sent = a.send(&b, json!({ "op": "peer.directory" })).await;
		if sent["ok"] == true {
			break;
		}
		println!("not yet: {sent}");
		tokio::time::sleep(Duration::from_secs(3)).await;
	}
	assert_eq!(response(&sent)["result"]["echo"]["op"], "peer.directory");
	println!("ping: {:?}", a.ping("beta").await.unwrap());
}
