//! How the iroh endpoint is set up: relays, lookup of instances by id, and the sockets it binds.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};

use anyhow::{Context, Result};
use iroh::{
	Endpoint, RelayMode, RelayUrl, SecretKey,
	address_lookup::{DnsAddressLookup, PkarrPublisher, PkarrResolver},
	endpoint::{BindOpts, Builder, QuicTransportConfig, VarInt, presets},
};
use tracing::warn;

/// The UDP port the endpoint binds unless told otherwise: one above `knowd`'s. A port that
/// stays the same keeps the hints in issued URLs good across restarts, and can be forwarded.
pub const DEFAULT_PORT: u16 = 7576;

/// As many as `knowd` takes.
const MAX_HINTS: usize = 16;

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
pub enum Bind {
	/// This port on every interface, or any free port when it is taken.
	Preferred(u16),
	/// Exactly these socket addresses, at most one per address family.
	Exactly(Vec<SocketAddr>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct NetConfig {
	pub relays: Relays,
	/// Publish this instance's relay under its id, and find other instances by theirs, through
	/// number 0's DNS service. Without it a peer is reached only at addresses already known:
	/// those `knowd` has from a URL, or where it was last reached.
	pub lookup: bool,
	pub bind: Bind,
}

impl Default for NetConfig {
	fn default() -> Self {
		Self {
			relays: Relays::Default,
			lookup: true,
			bind: Bind::Preferred(DEFAULT_PORT),
		}
	}
}

impl NetConfig {
	/// Nothing leaves the machine: for tests and for two instances on one host.
	pub fn loopback() -> Self {
		Self {
			relays: Relays::Disabled,
			lookup: false,
			bind: Bind::Exactly(vec![SocketAddr::from(([127, 0, 0, 1], 0))]),
		}
	}
}

pub async fn bind(secret_key: SecretKey, config: &NetConfig, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
	let builder = |port: Option<u16>| -> Result<Builder> {
		// Between instances everything is a request on a bidirectional stream.
		let transport = QuicTransportConfig::builder()
			.max_concurrent_uni_streams(VarInt::from_u32(0))
			.build();
		let mut builder = Endpoint::builder(presets::Minimal)
			.secret_key(secret_key.clone())
			.alpns(alpns.clone())
			.transport_config(transport)
			.relay_mode(match &config.relays {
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
		match (&config.bind, port) {
			(Bind::Exactly(addrs), _) => {
				// Explicit addresses replace the default sockets of their own family only, so
				// drop the other family too: `--bind 127.0.0.1:0` must not leave a socket on
				// every IPv6 interface.
				builder = builder.clear_ip_transports();
				for addr in addrs {
					builder = builder.bind_addr(*addr).with_context(|| format!("cannot bind {addr}"))?;
				}
			}
			(Bind::Preferred(_), Some(port)) => {
				// IPv6 may be missing on the host; without IPv4 there is no endpoint.
				let optional = BindOpts::default().set_is_required(false);
				builder = builder
					.clear_ip_transports()
					.bind_addr((Ipv4Addr::UNSPECIFIED, port))?
					.bind_addr_with_opts((Ipv6Addr::UNSPECIFIED, port), optional)?;
			}
			// The builder's own default: any free port.
			(Bind::Preferred(_), None) => {}
		}
		Ok(builder)
	};

	let failed = |err: &dyn std::fmt::Display| anyhow::anyhow!("cannot start the link endpoint: {err:#}");
	match &config.bind {
		Bind::Exactly(_) => builder(None)?
			.bind()
			.await
			.map_err(|err| anyhow::anyhow!("{}; if the address is taken, choose another with --bind", failed(&err))),
		Bind::Preferred(port) => match builder(Some(*port))?.bind().await {
			Ok(endpoint) => Ok(endpoint),
			Err(err) => {
				warn!(
					port,
					err = %format!("{err:#}"),
					"cannot bind the usual UDP port; using a free one. Addresses given out earlier will not reach this endpoint"
				);
				builder(None)?.bind().await.map_err(|err| failed(&err))
			}
		},
	}
}

/// The addresses to tell `knowd` this endpoint can be dialled at, best first. `outbound` is
/// the address this host sends from by default (see [`outbound_ip`]): it leads, because a
/// host with virtual interfaces has several private addresses and only that one is on the
/// network other machines share. Loopback is offered only when there is nothing else.
pub fn hints(addrs: impl IntoIterator<Item = SocketAddr>, outbound: Option<IpAddr>) -> Vec<SocketAddr> {
	let rank = |addr: &SocketAddr| match addr.ip() {
		ip if Some(ip) == outbound => 0,
		IpAddr::V4(ip) if ip.is_private() => 1,
		IpAddr::V6(ip) if ip.is_unique_local() => 2,
		IpAddr::V4(ip) if ip.is_link_local() => 4,
		ip if ip.is_loopback() => 5,
		_ => 3,
	};
	// A link-local IPv6 address means nothing without the interface it belongs to.
	let dialable = |addr: &SocketAddr| {
		!addr.ip().is_unspecified() && addr.port() != 0 && !matches!(addr.ip(), IpAddr::V6(ip) if ip.is_unicast_link_local())
	};
	let mut hints: Vec<SocketAddr> = addrs.into_iter().filter(dialable).collect();
	hints.sort_by_key(|addr| (rank(addr), *addr));
	hints.dedup();
	if hints.iter().any(|addr| !addr.ip().is_loopback()) {
		hints.retain(|addr| !addr.ip().is_loopback());
	}
	hints.truncate(MAX_HINTS);
	hints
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

	fn ordered(addrs: &[&str], outbound: Option<&str>) -> Vec<String> {
		let outbound = outbound.map(|ip| ip.parse().unwrap());
		hints(addrs.iter().map(|addr| addr.parse().unwrap()), outbound)
			.iter()
			.map(ToString::to_string)
			.collect()
	}

	#[test]
	fn hints_lead_with_the_local_network_and_leave_out_what_cannot_be_dialled() {
		let addrs = [
			"127.0.0.1:4000",
			"203.0.113.7:4000",
			"192.168.1.20:4000",
			"[fd00::2]:4000",
			"[fe80::1]:4000",
			"0.0.0.0:4000",
			"10.0.0.1:0",
		];
		assert_eq!(ordered(&addrs, None), ["192.168.1.20:4000", "[fd00::2]:4000", "203.0.113.7:4000"]);
		assert_eq!(ordered(&["203.0.113.7:4000", "203.0.113.7:4000"], None), ["203.0.113.7:4000"]);
		assert!(ordered(&[], Some("192.168.1.20")).is_empty());
	}

	#[test]
	fn the_outbound_address_leads_among_several_private_ones() {
		let addrs = ["10.37.129.2:4000", "10.211.55.2:4000", "203.0.113.7:4000", "192.168.1.154:4000"];
		assert_eq!(ordered(&addrs, Some("192.168.1.154"))[0], "192.168.1.154:4000");
		assert_eq!(ordered(&addrs, Some("203.0.113.7"))[0], "203.0.113.7:4000");
		// An address the endpoint is not bound to is no hint; the private ones keep a fixed order.
		assert_eq!(
			ordered(&addrs, Some("172.16.0.9")),
			["10.37.129.2:4000", "10.211.55.2:4000", "192.168.1.154:4000", "203.0.113.7:4000"]
		);
	}

	#[test]
	fn loopback_is_a_hint_only_when_it_is_all_there_is() {
		assert_eq!(ordered(&["127.0.0.1:4000"], None), ["127.0.0.1:4000"]);
		assert_eq!(
			ordered(&["127.0.0.1:4000", "[::1]:4000", "192.168.1.20:4000"], None),
			["192.168.1.20:4000"]
		);
	}

	#[test]
	fn no_more_hints_than_knowd_takes() {
		let many: Vec<SocketAddr> = (1..=40).map(|host| SocketAddr::from(([10, 0, 0, host], 4000))).collect();
		assert_eq!(hints(many, None).len(), MAX_HINTS);
	}

	fn local(port: u16) -> NetConfig {
		NetConfig {
			relays: Relays::Disabled,
			lookup: false,
			bind: Bind::Preferred(port),
		}
	}

	fn v4_port(endpoint: &Endpoint) -> u16 {
		endpoint
			.bound_sockets()
			.iter()
			.find(|addr| addr.is_ipv4())
			.expect("an IPv4 socket")
			.port()
	}

	#[tokio::test]
	async fn the_preferred_port_is_bound_when_free_and_given_up_when_taken() {
		// A port that is free now; nothing else in these tests binds it.
		let port = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap().local_addr().unwrap().port();

		let first = bind(SecretKey::generate(), &local(port), Vec::new()).await.unwrap();
		assert_eq!(v4_port(&first), port);

		// A second endpoint on the same host, as when two instances share a machine.
		let second = bind(SecretKey::generate(), &local(port), Vec::new()).await.unwrap();
		assert_ne!(v4_port(&second), port);
		assert_ne!(v4_port(&second), 0);

		let exact = NetConfig {
			bind: Bind::Exactly(vec![SocketAddr::from((Ipv4Addr::UNSPECIFIED, port))]),
			..local(port)
		};
		let err = bind(SecretKey::generate(), &exact, Vec::new()).await.unwrap_err();
		assert!(err.to_string().contains("--bind"), "{err}");

		first.close().await;
		second.close().await;
	}
}
