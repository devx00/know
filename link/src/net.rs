//! How the iroh endpoint is set up: relays, lookup of instances by id, and the sockets it binds.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};

use anyhow::{Context, Result};
use iroh::{
	Endpoint, RelayMode, RelayUrl, SecretKey,
	address_lookup::{DnsAddressLookup, PkarrPublisher, PkarrResolver},
	endpoint::presets,
};

#[derive(Debug, Clone, Default, PartialEq)]
pub enum Relays {
	/// The public relays run by number 0.
	#[default]
	Default,
	Custom(Vec<RelayUrl>),
	/// No relay: peers are reached only on addresses they can be dialled at directly.
	Disabled,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NetConfig {
	pub relays: Relays,
	/// Publish this instance's relay under its id, and find other instances by theirs, through
	/// number 0's DNS service. Without it a peer is reached only at addresses already known:
	/// a hint in its URL, or where it was last seen.
	pub lookup: bool,
	/// Socket addresses to bind instead of a free port on every interface; at most one per
	/// address family.
	pub bind: Vec<SocketAddr>,
}

impl Default for NetConfig {
	fn default() -> Self {
		Self {
			relays: Relays::Default,
			lookup: true,
			bind: Vec::new(),
		}
	}
}

impl NetConfig {
	/// Nothing leaves the machine: for tests and for two instances on one host.
	pub fn loopback() -> Self {
		Self {
			relays: Relays::Disabled,
			lookup: false,
			bind: vec![SocketAddr::from(([127, 0, 0, 1], 0))],
		}
	}
}

pub async fn bind(secret_key: SecretKey, config: &NetConfig, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
	let mut builder = Endpoint::builder(presets::Minimal).secret_key(secret_key).alpns(alpns);
	builder = builder.relay_mode(match &config.relays {
		Relays::Default => RelayMode::Default,
		Relays::Custom(urls) => RelayMode::custom(urls.iter().cloned()),
		Relays::Disabled => RelayMode::Disabled,
	});
	if config.lookup {
		builder = builder
			.address_lookup(PkarrPublisher::n0_dns())
			.address_lookup(PkarrResolver::n0_dns())
			.address_lookup(DnsAddressLookup::n0_dns());
	}
	if !config.bind.is_empty() {
		// Explicit addresses replace the default sockets of their own family only, so drop the
		// other family too: `--bind 127.0.0.1:0` must not leave a socket on every IPv6 interface.
		builder = builder.clear_ip_transports();
		for addr in &config.bind {
			builder = builder.bind_addr(*addr).with_context(|| format!("cannot bind {addr}"))?;
		}
	}
	builder
		.bind()
		.await
		.map_err(|err| anyhow::anyhow!("cannot start the link endpoint: {err:#}; if the address is taken, choose another with --bind"))
}

/// The address to put in a URL as the hint: one another machine on the same network could
/// dial. `outbound` is the address this host sends from by default (see
/// [`outbound_ip`]); it wins, because a host with virtual interfaces has several private
/// addresses and only that one is on the network other machines share.
pub fn local_hint(addrs: impl IntoIterator<Item = SocketAddr>, outbound: Option<IpAddr>) -> Option<SocketAddr> {
	addrs
		.into_iter()
		.filter(|addr| !addr.ip().is_unspecified() && addr.port() != 0)
		.min_by_key(|addr| match addr.ip() {
			ip if Some(ip) == outbound => 0,
			IpAddr::V4(ip) if ip.is_private() => 1,
			IpAddr::V6(ip) if ip.is_unique_local() => 2,
			IpAddr::V4(ip) if ip.is_link_local() => 3,
			IpAddr::V6(ip) if ip.is_unicast_link_local() => 6,
			ip if ip.is_loopback() => 5,
			_ => 4,
		})
}

/// The local address of the default route. Connecting a UDP socket only asks the routing
/// table; nothing is sent to the (unroutable, documentation-range) destination.
pub fn outbound_ip() -> Option<IpAddr> {
	let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
	socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
	socket.local_addr().ok().map(|addr| addr.ip()).filter(|ip| !ip.is_unspecified())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn hint(addrs: &[&str], outbound: Option<&str>) -> Option<String> {
		let outbound = outbound.map(|ip| ip.parse().unwrap());
		local_hint(addrs.iter().map(|addr| addr.parse().unwrap()), outbound).map(|addr| addr.to_string())
	}

	#[test]
	fn hint_prefers_an_address_on_the_local_network() {
		assert_eq!(
			hint(&["127.0.0.1:4000", "203.0.113.7:4000", "192.168.1.20:4000", "[fd00::2]:4000"], None).unwrap(),
			"192.168.1.20:4000"
		);
		assert_eq!(
			hint(&["127.0.0.1:4000", "203.0.113.7:4000", "[fd00::2]:4000"], None).unwrap(),
			"[fd00::2]:4000"
		);
		assert_eq!(hint(&["127.0.0.1:4000", "203.0.113.7:4000"], None).unwrap(), "203.0.113.7:4000");
		assert_eq!(hint(&["[fe80::1]:4000", "127.0.0.1:4000"], None).unwrap(), "127.0.0.1:4000");
		assert_eq!(hint(&["0.0.0.0:4000", "[::]:4000", "10.0.0.1:0"], None), None);
		assert_eq!(hint(&[], Some("192.168.1.20")), None);
	}

	#[test]
	fn hint_is_the_outbound_address_among_several_private_ones() {
		let addrs = ["10.37.129.2:4000", "10.211.55.2:4000", "203.0.113.7:4000", "192.168.1.154:4000"];
		assert_eq!(hint(&addrs, Some("192.168.1.154")).unwrap(), "192.168.1.154:4000");
		assert_eq!(hint(&addrs, Some("203.0.113.7")).unwrap(), "203.0.113.7:4000");
		assert_eq!(
			hint(&addrs, Some("172.16.0.9")).unwrap(),
			"10.37.129.2:4000",
			"an address the endpoint is not bound to is no hint"
		);
	}
}
