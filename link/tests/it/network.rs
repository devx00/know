//! Over the real network: number 0's public relays and lookup service. Not run by default;
//! `cargo test -- --ignored` runs them on a machine that is online.

use std::{
	net::{Ipv4Addr, SocketAddr},
	time::Duration,
};

use know_link::net::{Bind, NetConfig, Relays};
use serde_json::{Value, json};

use crate::harness::{Instance, response};

/// A newly built binary can take half a minute to reach a relay on macOS.
const ONLINE: Duration = Duration::from_secs(90);

fn public(lookup: bool) -> NetConfig {
	NetConfig {
		relays: Relays::Default,
		lookup,
		bind: Bind::Exactly(vec![SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))]),
	}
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
