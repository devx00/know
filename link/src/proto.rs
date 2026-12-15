//! The words of the two protocols this endpoint speaks: between instances, and with `knowd`.
//!
//! Between instances there are two ALPNs. [`ALPN_LINK`] is for peers: a connection on it is
//! closed at once unless `knowd` lists its remote as a peer. [`ALPN_PAIR`] is open to anyone
//! and carries one request per connection. On both, a request is one bidirectional stream: a
//! request frame, then a response frame.
//!
//! The endpoint reads none of it but [`op::PING`] and [`op::WHOAMI`], which it answers itself.
//! Everything else it hands to `knowd` and carries the answer back. The contract with `knowd`
//! is in `docs/collaboration.md` ("knowd ↔ know-link") and `protocol/index.ts`.

use iroh::EndpointId;
use serde::{Deserialize, Serialize};

pub const ALPN_LINK: &[u8] = b"know/link/1";
pub const ALPN_PAIR: &[u8] = b"know/pair/1";

/// `LINK_VERSION` of the contract with `knowd`.
pub const KNOWD_VERSION: u32 = 1;

/// Which of the two protocols between instances a request travels on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Alpn {
	Pair,
	Link,
}

impl Alpn {
	pub fn bytes(self) -> &'static [u8] {
		match self {
			Self::Pair => ALPN_PAIR,
			Self::Link => ALPN_LINK,
		}
	}
}

/// What the connection a request came over is, as far as the endpoint can tell: `direct` when
/// the path carrying it goes straight to the other instance's address rather than through a
/// relay, and `local` when that address is on a network this machine is on (private, loopback,
/// link-local, or 100.64.0.0/10) rather than on the internet at large. knowd sees which instance
/// asked, never from where, so this is the only thing that can tell it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Origin {
	pub direct: bool,
	pub local: bool,
}

/// Application codes a connection between instances is closed with.
pub mod close {
	pub const DONE: u32 = 0;
	/// The remote is not a peer of the closing instance: knowd has listed its peers and this one
	/// is not among them, which is an answer about it and not a moment in time.
	pub const NOT_ACCEPTED: u32 = 1;
	pub const SHUTDOWN: u32 = 2;
	pub const PROTOCOL: u32 = 3;
	/// Too many instances are pairing at once.
	pub const BUSY: u32 = 4;
	/// The endpoint is up but its knowd has not listed its peers yet, so it knows of nobody and
	/// turns everybody away. It says nothing about whether the remote is a peer: closing with
	/// `NOT_ACCEPTED` here is what made a receiver read a source's start-up as a revocation.
	pub const NOT_READY: u32 = 5;
}

pub mod op {
	/// Between instances, answered by the endpoint.
	pub const PING: &str = "link.ping";
	pub const WHOAMI: &str = "link.whoami";

	/// To `knowd`.
	pub const HELLO: &str = "link.hello";
	pub const UPDATE: &str = "link.update";
	pub const REQUEST: &str = "link.request";
	/// From `knowd`.
	pub const SEND: &str = "link.send";
	pub const DISCOVERY: &str = "link.discovery";
}

pub mod push {
	/// From `knowd`: the whole peer list.
	pub const PEERS: &str = "link.peers";
	/// To `knowd`: a connection to a peer came up or went away.
	pub const PEER: &str = "link.peer";
	/// To `knowd`: an endpoint on the local network was found, or what it announces changed.
	pub const SEEN: &str = "link.seen";
	/// To `knowd`: one that was seen no longer answers.
	pub const GONE: &str = "link.gone";
}

/// `code` of a failed response.
pub mod code {
	pub const BAD_REQUEST: &str = "bad_request";
	pub const UNSUPPORTED: &str = "unsupported";
	pub const INTERNAL: &str = "internal";

	/// Why `link.send` read no response. `UNREACHABLE`: no connection, nothing was sent.
	/// `NOT_ACCEPTED`: the instance does not have this one as a peer. `NOT_READY`: its endpoint
	/// is up without its knowd, so it has no peer list to answer from and this says nothing about
	/// the peering. `TIMEOUT`, `LOST`: the request went out and may or may not have been acted on.
	pub const UNREACHABLE: &str = "unreachable";
	pub const NOT_ACCEPTED: &str = "not_accepted";
	pub const NOT_READY: &str = "not_ready";
	pub const TIMEOUT: &str = "timeout";
	pub const LOST: &str = "lost";

	/// Why `knowd` turned `link.hello` down.
	pub const UNAUTHORIZED: &str = "unauthorized";
	pub const DISABLED: &str = "disabled";
}

/// An instance and what it is called. The result of `link.ping` (who answered) and of
/// `link.whoami` (who asked, under the name the answering instance has for it).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstanceInfo {
	pub id: EndpointId,
	pub name: String,
}

/// A peer as `knowd` lists it: an instance this endpoint accepts on [`ALPN_LINK`] and can be
/// told to dial.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinkPeer {
	pub id: EndpointId,
	/// The name `knowd` has for it.
	pub name: String,
	/// Addresses a URL gave for it, as `host:port`.
	#[serde(default)]
	pub hints: Vec<String>,
	#[serde(default)]
	pub relays: Vec<String>,
}

/// What `knowd` is told about this endpoint: in `link.hello`, then in `link.update`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Described {
	pub id: EndpointId,
	pub name: String,
	/// Where the endpoint can be dialled directly, best first: `hint=` in the URLs `knowd` issues.
	pub hints: Vec<String>,
	/// The relays it is reached through: `relay=` in those URLs.
	pub relays: Vec<String>,
}

/// What the endpoint does on the local network (mDNS). `Listen`: it finds other endpoints and
/// announces nothing. `Announce`: it also announces its id, port and local addresses.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mdns {
	#[default]
	Off,
	Listen,
	Announce,
}

/// `link.discovery`, and `discovery` in the answer to `link.hello`: what `knowd` wants done on
/// the local network from now on.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Discovery {
	pub mdns: Mdns,
	/// Announced with the id and addresses, readable by anyone on the network. `knowd` fills
	/// it; the endpoint does not read it.
	#[serde(default)]
	pub data: Option<String>,
}

/// `link.seen`: an endpoint heard on the local network. The id is what it claims to be.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Seen {
	pub id: EndpointId,
	/// Its addresses on the local network, as `ip:port`.
	pub addrs: Vec<String>,
	/// The string it announces.
	pub data: Option<String>,
}

/// `link.send`: `knowd` asks for a request to be carried to another instance.
#[derive(Debug, Clone, Deserialize)]
pub struct SendParams {
	pub to: EndpointId,
	pub alpn: Alpn,
	/// Sent as the request frame's `req`, unread.
	pub req: serde_json::Value,
	/// Where to try first when there is no connection to `to`.
	#[serde(default)]
	pub hints: Vec<String>,
	#[serde(default)]
	pub relays: Vec<String>,
	/// The whole budget, dialling included.
	pub timeout_ms: u64,
}
