//! Accepted peer instances.
//!
//! A peer is an instance this one has paired with. Only accepted peers may use the link
//! protocol; what each may do beyond that is `knowd`'s policy, not kept here.

use std::net::SocketAddr;

use anyhow::{Result, bail};
use iroh::{EndpointId, RelayUrl, TransportAddr};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::state::{JsonFile, StateDir};

const PEERS_FILE: &str = "peers.json";
/// Enough to cover a relay and the addresses of a multi-homed host.
const MAX_ADDRS: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Peer {
	pub id: EndpointId,
	/// The display name the peer gave when it was accepted.
	pub name: String,
	#[serde(with = "time::serde::rfc3339")]
	pub accepted_at: OffsetDateTime,
	/// Where the peer has been reached, most recent first: socket addresses and relay URLs.
	/// Tried first when dialling; the peer is still looked up by its id when they have gone
	/// stale.
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub addrs: Vec<String>,
}

impl Peer {
	pub fn transport_addrs(&self) -> Vec<TransportAddr> {
		self.addrs.iter().filter_map(|addr| parse_addr(addr)).collect()
	}
}

/// The form addresses are stored in: `host:port` for a socket, the URL for a relay.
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

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct PeersFile {
	peers: Vec<Peer>,
}

#[derive(Debug)]
pub struct PeerStore {
	file: JsonFile<PeersFile>,
}

impl PeerStore {
	pub fn open(state: &StateDir) -> Self {
		Self {
			file: JsonFile::new(state.path(PEERS_FILE)),
		}
	}

	/// Oldest first.
	pub fn list(&self) -> Result<Vec<Peer>> {
		Ok(self.file.read()?.peers)
	}

	pub fn get(&self, id: EndpointId) -> Result<Option<Peer>> {
		Ok(self.file.read()?.peers.into_iter().find(|peer| peer.id == id))
	}

	/// Records a peer. Pairing again keeps the first acceptance time and takes the new name.
	pub fn accept(&self, id: EndpointId, name: &str, now: OffsetDateTime) -> Result<Peer> {
		self.file.update(|file| {
			if let Some(peer) = file.peers.iter_mut().find(|peer| peer.id == id) {
				name.clone_into(&mut peer.name);
				return Ok(peer.clone());
			}
			let peer = Peer {
				id,
				name: name.to_owned(),
				accepted_at: now,
				addrs: Vec::new(),
			};
			file.peers.push(peer.clone());
			Ok(peer)
		})
	}

	pub fn remove(&self, id: EndpointId) -> Result<Option<Peer>> {
		self.file.update(|file| {
			let index = file.peers.iter().position(|peer| peer.id == id);
			Ok(index.map(|index| file.peers.remove(index)))
		})
	}

	/// Remembers where a peer was just reached, ahead of where it was reached before. Does
	/// nothing for an instance that is not a peer.
	pub fn note_addrs(&self, id: EndpointId, addrs: impl IntoIterator<Item = TransportAddr>) -> Result<()> {
		// Sorted, so that the same set of open paths always gives the same record.
		let mut seen: Vec<String> = addrs.into_iter().filter_map(|addr| format_addr(&addr)).collect();
		seen.sort();
		seen.dedup();
		let merged = |known: &[String]| -> Vec<String> {
			let older = known.iter().filter(|addr| !seen.contains(addr));
			seen.iter().chain(older).take(MAX_ADDRS).cloned().collect()
		};
		if seen.is_empty() || self.get(id)?.is_none_or(|peer| merged(&peer.addrs) == peer.addrs) {
			return Ok(());
		}
		self.file.update(|file| {
			if let Some(peer) = file.peers.iter_mut().find(|peer| peer.id == id) {
				peer.addrs = merged(&peer.addrs);
			}
			Ok(())
		})
	}

	/// Finds the peer a person means: by its id, the start of its id, or its display name.
	pub fn find(&self, needle: &str) -> Result<Peer> {
		let peers = self.list()?;
		if let Ok(id) = needle.parse::<EndpointId>() {
			return match peers.into_iter().find(|peer| peer.id == id) {
				Some(peer) => Ok(peer),
				None => bail!("{} is not a peer of this instance; see `know-link peers`", id.fmt_short()),
			};
		}
		let lowered = needle.to_ascii_lowercase();
		let mut matches: Vec<Peer> = peers
			.into_iter()
			.filter(|peer| peer.name == needle || (!lowered.is_empty() && peer.id.to_string().starts_with(&lowered)))
			.collect();
		match matches.len() {
			0 => bail!("no peer has the id or name `{needle}`; see `know-link peers`"),
			1 => Ok(matches.remove(0)),
			n => bail!("`{needle}` matches {n} peers; give more of the instance id"),
		}
	}
}

#[cfg(test)]
mod tests {
	use iroh::SecretKey;

	use super::*;

	fn store() -> (tempfile::TempDir, PeerStore) {
		let dir = tempfile::tempdir().unwrap();
		let store = StateDir::open(dir.path()).unwrap().peers();
		(dir, store)
	}

	fn id() -> EndpointId {
		SecretKey::generate().public()
	}

	fn at(seconds: i64) -> OffsetDateTime {
		OffsetDateTime::from_unix_timestamp(1_800_000_000 + seconds).unwrap()
	}

	#[test]
	fn accept_list_remove() {
		let (_dir, store) = store();
		let (a, b) = (id(), id());
		assert!(store.list().unwrap().is_empty());
		assert!(store.get(a).unwrap().is_none());

		store.accept(a, "laptop", at(0)).unwrap();
		store.accept(b, "server", at(10)).unwrap();
		let names: Vec<String> = store.list().unwrap().into_iter().map(|peer| peer.name).collect();
		assert_eq!(names, ["laptop", "server"]);
		assert_eq!(store.get(b).unwrap().unwrap().accepted_at, at(10));

		assert_eq!(store.remove(a).unwrap().unwrap().name, "laptop");
		assert!(store.remove(a).unwrap().is_none());
		assert!(store.get(a).unwrap().is_none());
		assert!(store.get(b).unwrap().is_some());
	}

	#[test]
	fn pairing_again_renames_and_keeps_the_first_acceptance() {
		let (_dir, store) = store();
		let a = id();
		store.accept(a, "laptop", at(0)).unwrap();
		store.note_addrs(a, [TransportAddr::Ip("10.0.0.2:4000".parse().unwrap())]).unwrap();
		let again = store.accept(a, "new laptop", at(500)).unwrap();
		assert_eq!(again.name, "new laptop");
		assert_eq!(again.accepted_at, at(0));
		assert_eq!(again.addrs, ["10.0.0.2:4000"]);
		assert_eq!(store.list().unwrap().len(), 1);
	}

	#[test]
	fn a_second_process_sees_changes() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		let (running, command) = (state.peers(), state.peers());
		let a = id();
		assert!(running.get(a).unwrap().is_none());
		command.accept(a, "laptop", at(0)).unwrap();
		assert!(running.get(a).unwrap().is_some());
		command.remove(a).unwrap();
		assert!(running.get(a).unwrap().is_none());
	}

	#[test]
	fn addresses_round_trip_and_are_kept_only_for_peers() {
		let (_dir, store) = store();
		let (a, stranger) = (id(), id());
		store.accept(a, "laptop", at(0)).unwrap();
		let relay: RelayUrl = "https://relay.example.org./".parse().unwrap();
		let addrs = [
			TransportAddr::Relay(relay.clone()),
			TransportAddr::Ip("192.168.1.20:51820".parse().unwrap()),
			TransportAddr::Ip("[fd00::2]:51820".parse().unwrap()),
			TransportAddr::Ip("192.168.1.20:51820".parse().unwrap()),
		];
		store.note_addrs(a, addrs.clone()).unwrap();
		store.note_addrs(stranger, addrs.clone()).unwrap();

		let peer = store.get(a).unwrap().unwrap();
		assert_eq!(peer.addrs.len(), 3);
		let mut expected = addrs[..3].to_vec();
		let mut parsed = peer.transport_addrs();
		expected.sort();
		parsed.sort();
		assert_eq!(parsed, expected);
		assert!(store.get(stranger).unwrap().is_none());

		store.note_addrs(a, []).unwrap();
		assert_eq!(store.get(a).unwrap().unwrap().addrs.len(), 3, "an empty report keeps what is known");
	}

	#[test]
	fn newly_seen_addresses_go_first_and_the_oldest_fall_off() {
		let (_dir, store) = store();
		let a = id();
		store.accept(a, "laptop", at(0)).unwrap();
		let ip = |host: u8| TransportAddr::Ip(SocketAddr::from(([10, 0, 0, host], 4000)));
		let stored = || store.get(a).unwrap().unwrap().addrs;

		store.note_addrs(a, [ip(1), ip(2)]).unwrap();
		store.note_addrs(a, [ip(3)]).unwrap();
		assert_eq!(stored(), ["10.0.0.3:4000", "10.0.0.1:4000", "10.0.0.2:4000"]);
		// Reached again where it was before: that address moves to the front, nothing is lost.
		store.note_addrs(a, [ip(2)]).unwrap();
		assert_eq!(stored(), ["10.0.0.2:4000", "10.0.0.3:4000", "10.0.0.1:4000"]);

		store.note_addrs(a, (10..10 + MAX_ADDRS as u8).map(ip)).unwrap();
		let now = stored();
		assert_eq!(now.len(), MAX_ADDRS);
		assert!(!now.contains(&"10.0.0.2:4000".to_owned()));
	}

	#[test]
	fn find_by_id_prefix_or_name() {
		let (_dir, store) = store();
		let (a, b) = (id(), id());
		store.accept(a, "laptop", at(0)).unwrap();
		store.accept(b, "server", at(0)).unwrap();

		assert_eq!(store.find(&a.to_string()).unwrap().id, a);
		assert_eq!(store.find("server").unwrap().id, b);
		assert_eq!(store.find(&b.to_string()[..12]).unwrap().id, b);
		assert_eq!(store.find(&b.to_string()[..12].to_uppercase()).unwrap().id, b);
		assert!(store.find("desktop").is_err());
		assert!(store.find("").is_err());
		assert!(store.find(&id().to_string()).unwrap_err().to_string().contains("not a peer"));

		store.accept(id(), "server", at(0)).unwrap();
		assert!(store.find("server").unwrap_err().to_string().contains("matches 2"));
	}
}
