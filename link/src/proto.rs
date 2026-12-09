//! What two link endpoints say to each other.
//!
//! Two ALPNs keep strangers apart from peers: a connection on [`ALPN_LINK`] is closed at once
//! unless its remote is an accepted peer, and [`ALPN_PAIR`] serves nothing but the one exchange
//! that redeems an invite.
//!
//! On a link connection, each request is one bidirectional stream (a request frame, then a
//! response frame) and one-way messages are frames on unidirectional streams. Either side may
//! open streams, whichever dialled.

use iroh::EndpointId;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

pub const ALPN_LINK: &[u8] = b"know/link/1";
pub const ALPN_PAIR: &[u8] = b"know/pair/1";

/// Application codes a connection is closed with.
pub mod close {
	pub const DONE: u32 = 0;
	/// The remote is not an accepted peer of the closing instance.
	pub const NOT_ACCEPTED: u32 = 1;
	pub const SHUTDOWN: u32 = 2;
	pub const PROTOCOL: u32 = 3;
}

/// Operations a link endpoint answers itself. Everything else is `knowd`'s to answer.
pub mod op {
	pub const PING: &str = "link.ping";
	pub const WHOAMI: &str = "link.whoami";
	pub const PAIR: &str = "link.pair";
}

/// `code` of a failed response.
pub mod code {
	pub const INVITE_UNKNOWN: &str = "invite_unknown";
	pub const INVITE_EXPIRED: &str = "invite_expired";
	pub const INVITE_USED: &str = "invite_used";
	pub const BAD_REQUEST: &str = "bad_request";
	pub const UNSUPPORTED: &str = "unsupported";
	pub const INTERNAL: &str = "internal";
}

/// Result of `link.ping` and of `link.pair`: who answered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstanceInfo {
	pub id: EndpointId,
	pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairParams {
	pub token: String,
	/// The display name of the instance asking to pair.
	pub name: String,
}

/// Result of `link.whoami`: what the asking instance is to the one that answers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WhoAmI {
	pub id: EndpointId,
	/// The name the answering instance has recorded for the asker.
	pub name: String,
	#[serde(with = "time::serde::rfc3339")]
	pub accepted_at: OffsetDateTime,
}
