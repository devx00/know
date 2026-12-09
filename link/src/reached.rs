//! Where peers were last reached.
//!
//! A cache and nothing more: who is a peer is `knowd`'s to say. It lets this endpoint dial a
//! peer back when `knowd` has no address for it (the peer dialled first) and lookup by id is
//! off or the lookup service is out of reach.

use std::{collections::BTreeMap, net::SocketAddr};

use anyhow::Result;
use iroh::{EndpointId, RelayUrl, TransportAddr};
use serde::{Deserialize, Serialize};

use crate::state::{JsonFile, StateDir};

const REACHED_FILE: &str = "reached.json";
/// Enough to cover a relay and the addresses of a multi-homed host.
const MAX_ADDRS: usize = 8;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct ReachedFile {
	/// Per instance: socket addresses and relay URLs, most recent first.
	reached: BTreeMap<EndpointId, Vec<String>>,
}

#[derive(Debug)]
pub struct Reached {
	file: JsonFile<ReachedFile>,
}

/// The form addresses are stored and exchanged in: `host:port` for a socket, the URL for a
/// relay.
pub fn format_addr(addr: &TransportAddr) -> Option<String> {
	match addr {
		TransportAddr::Ip(socket) => Some(socket.to_string()),
		TransportAddr::Relay(url) => Some(url.to_string()),
		_ => None,
	}
}

fn parse_addr(addr: &str) -> Option<TransportAddr> {
	if let Ok(socket) = addr.parse::<SocketAddr>() {
		return Some(TransportAddr::Ip(socket));
	}
	addr.parse::<RelayUrl>().ok().map(TransportAddr::Relay)
}

impl Reached {
	pub fn open(state: &StateDir) -> Self {
		Self {
			file: JsonFile::new(state.path(REACHED_FILE)),
		}
	}

	/// Most recent first.
	pub fn get(&self, id: EndpointId) -> Result<Vec<TransportAddr>> {
		let file = self.file.read()?;
		Ok(file
			.reached
			.get(&id)
			.into_iter()
			.flatten()
			.filter_map(|addr| parse_addr(addr))
			.collect())
	}

	/// Remembers where an instance was just reached, ahead of where it was reached before.
	pub fn note(&self, id: EndpointId, addrs: impl IntoIterator<Item = TransportAddr>) -> Result<()> {
		// Sorted, so that the same set of open paths always gives the same record.
		let mut seen: Vec<String> = addrs.into_iter().filter_map(|addr| format_addr(&addr)).collect();
		seen.sort();
		seen.dedup();
		let merged = |known: &[String]| -> Vec<String> {
			let older = known.iter().filter(|addr| !seen.contains(addr));
			seen.iter().chain(older).take(MAX_ADDRS).cloned().collect()
		};
		let known = self.file.read()?.reached.get(&id).cloned().unwrap_or_default();
		if seen.is_empty() || merged(&known) == known {
			return Ok(());
		}
		self.file.update(|file| {
			let known = file.reached.entry(id).or_default();
			*known = merged(known);
			Ok(())
		})
	}

	/// Forgets every instance `keep` does not name.
	pub fn retain(&self, keep: impl Fn(&EndpointId) -> bool) -> Result<()> {
		if self.file.read()?.reached.keys().all(&keep) {
			return Ok(());
		}
		self.file.update(|file| {
			file.reached.retain(|id, _| keep(id));
			Ok(())
		})
	}
}

#[cfg(test)]
mod tests {
	use iroh::SecretKey;

	use super::*;

	fn cache() -> (tempfile::TempDir, Reached) {
		let dir = tempfile::tempdir().unwrap();
		let cache = StateDir::open(dir.path()).unwrap().reached();
		(dir, cache)
	}

	fn id() -> EndpointId {
		SecretKey::generate().public()
	}

	fn ip(host: u8) -> TransportAddr {
		TransportAddr::Ip(SocketAddr::from(([10, 0, 0, host], 4000)))
	}

	fn stored(cache: &Reached, id: EndpointId) -> Vec<String> {
		cache.get(id).unwrap().iter().filter_map(format_addr).collect()
	}

	#[test]
	fn addresses_round_trip_and_survive_a_restart() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		let a = id();
		let relay: RelayUrl = "https://relay.example.org./".parse().unwrap();
		let addrs = [
			TransportAddr::Relay(relay),
			TransportAddr::Ip("192.168.1.20:51820".parse().unwrap()),
			TransportAddr::Ip("[fd00::2]:51820".parse().unwrap()),
			TransportAddr::Ip("192.168.1.20:51820".parse().unwrap()),
		];
		state.reached().note(a, addrs.clone()).unwrap();

		let mut read = state.reached().get(a).unwrap();
		let mut expected = addrs[..3].to_vec();
		read.sort();
		expected.sort();
		assert_eq!(read, expected);
		assert!(state.reached().get(id()).unwrap().is_empty());
	}

	#[test]
	fn newly_seen_addresses_go_first_and_the_oldest_fall_off() {
		let (_dir, cache) = cache();
		let a = id();
		cache.note(a, [ip(1), ip(2)]).unwrap();
		cache.note(a, [ip(3)]).unwrap();
		assert_eq!(stored(&cache, a), ["10.0.0.3:4000", "10.0.0.1:4000", "10.0.0.2:4000"]);
		// Reached again where it was before: that address moves to the front, nothing is lost.
		cache.note(a, [ip(2)]).unwrap();
		assert_eq!(stored(&cache, a), ["10.0.0.2:4000", "10.0.0.3:4000", "10.0.0.1:4000"]);
		cache.note(a, []).unwrap();
		assert_eq!(stored(&cache, a).len(), 3, "an empty report keeps what is known");

		cache.note(a, (10..10 + MAX_ADDRS as u8).map(ip)).unwrap();
		let now = stored(&cache, a);
		assert_eq!(now.len(), MAX_ADDRS);
		assert!(!now.contains(&"10.0.0.2:4000".to_owned()));
	}

	#[test]
	fn instances_that_are_no_longer_peers_are_forgotten() {
		let (_dir, cache) = cache();
		let (a, b) = (id(), id());
		cache.note(a, [ip(1)]).unwrap();
		cache.note(b, [ip(2)]).unwrap();
		cache.retain(|id| *id == b).unwrap();
		assert!(cache.get(a).unwrap().is_empty());
		assert_eq!(stored(&cache, b), ["10.0.0.2:4000"]);
	}
}
