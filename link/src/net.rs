//! How the iroh endpoint is set up: what it binds, and which of the ways to be found or reached
//! from beyond the local network are turned on. None is, unless asked for.

use std::{
	borrow::Cow,
	net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket},
	time::Duration,
};

use anyhow::{Context, Result};
use iroh::{
	Endpoint, RelayMode, RelayUrl, SecretKey, TransportAddr,
	address_lookup::{AddrFilter, DnsAddressLookup, PkarrPublisher, PkarrResolver},
	endpoint::{BindOpts, Builder, PortmapperConfig, QuicTransportConfig, VarInt, presets},
};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use serde::{Deserialize, Serialize};
use tracing::warn;

/// The UDP port the endpoint binds unless told otherwise: one above `knowd`'s. A port that
/// stays the same keeps the hints in issued URLs good across restarts, and can be forwarded.
pub const DEFAULT_PORT: u16 = 7576;

/// As many as `knowd` takes.
const MAX_HINTS: usize = 16;

/// Instances announce themselves as `<id>._know._udp.local`, apart from other iroh programs.
const MDNS_SERVICE: &str = "know";
/// How often the network is asked who is there. A peer is looked for in what was heard, so
/// this bounds how stale that is; it also sets how long a peer that is not there is waited for.
const MDNS_CADENCE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default, PartialEq)]
pub enum Relays {
	/// No relay: peers are reached only at addresses they can be dialled at directly.
	#[default]
	Disabled,
	/// The public relays run by number 0 (n0.computer).
	Public,
	Custom(Vec<RelayUrl>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
	/// This port on every interface, or any free port when it is taken.
	Preferred(u16),
	/// Exactly these socket addresses, at most one per address family.
	Exactly(Vec<SocketAddr>),
}

/// The default keeps the instance to the networks its machine is on: it connects to no
/// server, publishes nothing, and asks nothing of the router.
#[derive(Debug, Clone, PartialEq)]
pub struct NetConfig {
	/// Stay connected to a relay, through which whoever has the instance id (and the relay's
	/// address) can dial this instance from anywhere, and it them.
	pub relays: Relays,
	/// Publish the relay this instance is at under its id, and find other instances' by
	/// theirs, through number 0's DNS service. It is the relay that is published and found, so
	/// without one this does nothing.
	pub lookup: bool,
	/// Ask the router (UPnP, PCP, NAT-PMP) to forward a port from the internet.
	pub port_mapping: bool,
	/// Announce the instance id and its local addresses by mDNS, and find peers the same way.
	/// Multicast to the link the machine is on; nothing a router passes on.
	pub local_discovery: bool,
	pub bind: Bind,
}

impl Default for NetConfig {
	fn default() -> Self {
		Self {
			relays: Relays::Disabled,
			lookup: false,
			port_mapping: false,
			local_discovery: true,
			bind: Bind::Preferred(DEFAULT_PORT),
		}
	}
}

impl NetConfig {
	/// Nothing leaves the machine: for tests and for two instances on one host.
	pub fn loopback() -> Self {
		Self {
			local_discovery: false,
			bind: Bind::Exactly(vec![SocketAddr::from(([127, 0, 0, 1], 0))]),
			..Self::default()
		}
	}

	/// Whether the instance is made reachable from beyond the networks its machine is on.
	/// Only then are public addresses given out as hints.
	pub fn reaches_out(&self) -> bool {
		self.relays != Relays::Disabled || self.port_mapping
	}
}

/// Which ways to be found or reached are on, as `status` reports them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Exposure {
	pub relay: RelayUse,
	pub lookup: bool,
	pub port_mapping: bool,
	pub local_discovery: LocalDiscovery,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "use", rename_all = "lowercase")]
pub enum RelayUse {
	Off,
	Public,
	Custom { urls: Vec<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalDiscovery {
	On,
	Off,
	/// Asked for, but the network would not have it.
	Unavailable,
}

impl Exposure {
	/// Whether the instance keeps to the networks its machine is on.
	pub fn local_only(&self) -> bool {
		self.relay == RelayUse::Off && !self.lookup && !self.port_mapping
	}

	/// In a few words, for the log and the head of `status`.
	pub fn summary(&self) -> String {
		let on: Vec<&str> = [
			(self.relay != RelayUse::Off, "relay"),
			(self.lookup, "lookup by id"),
			(self.port_mapping, "port mapping"),
		]
		.into_iter()
		.filter_map(|(on, what)| on.then_some(what))
		.collect();
		match on.is_empty() {
			true => "local network only".to_owned(),
			false => format!("beyond the local network ({})", on.join(", ")),
		}
	}
}

/// The endpoint, and what of the configuration took.
#[derive(Debug)]
pub struct Bound {
	pub endpoint: Endpoint,
	pub exposure: Exposure,
}

pub async fn bind(secret_key: SecretKey, config: &NetConfig, alpns: Vec<Vec<u8>>) -> Result<Bound> {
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
				Relays::Disabled => RelayMode::Disabled,
				Relays::Public => RelayMode::Default,
				Relays::Custom(urls) => RelayMode::custom(urls.iter().cloned()),
			})
			// iroh maps a port unless told not to. Its default is the enabled configuration.
			.portmapper_config(match config.port_mapping {
				true => PortmapperConfig::default(),
				false => PortmapperConfig::Disabled,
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
	let endpoint = match &config.bind {
		Bind::Exactly(_) => builder(None)?
			.bind()
			.await
			.map_err(|err| anyhow::anyhow!("{}; if the address is taken, choose another with --bind", failed(&err)))?,
		Bind::Preferred(port) => match builder(Some(*port))?.bind().await {
			Ok(endpoint) => endpoint,
			Err(err) => {
				warn!(
					port,
					err = %format!("{err:#}"),
					"cannot bind the usual UDP port; using a free one. Addresses given out earlier will not reach this endpoint"
				);
				builder(None)?.bind().await.map_err(|err| failed(&err))?
			}
		},
	};

	// An endpoint bound to loopback alone has nothing to tell the network and nobody there
	// could reach it, so it stays silent.
	let loopback_only = endpoint.bound_sockets().iter().all(|addr| addr.ip().is_loopback());
	let local_discovery = match config.local_discovery && !loopback_only {
		false => LocalDiscovery::Off,
		true => match discover_locally(&endpoint) {
			Ok(()) => LocalDiscovery::On,
			// The endpoint is no worse off than with discovery turned off.
			Err(err) => {
				warn!(err = %format!("{err:#}"), "local discovery (mDNS) could not start; peers on this network are reached at the addresses known for them");
				LocalDiscovery::Unavailable
			}
		},
	};
	let exposure = Exposure {
		relay: match &config.relays {
			Relays::Disabled => RelayUse::Off,
			Relays::Public => RelayUse::Public,
			Relays::Custom(urls) => RelayUse::Custom {
				urls: urls.iter().map(ToString::to_string).collect(),
			},
		},
		lookup: config.lookup,
		port_mapping: config.port_mapping,
		local_discovery,
	};
	Ok(Bound { endpoint, exposure })
}

/// Announces the endpoint on the local network and finds others there (mDNS). Whatever else
/// the endpoint knows of itself, only addresses of the local network are announced: never a
/// relay, never a public address, nor loopback, which means another machine to whoever hears it.
fn discover_locally(endpoint: &Endpoint) -> Result<()> {
	let local_only = AddrFilter::new(|addrs| {
		let local = |addr: &&TransportAddr| matches!(addr, TransportAddr::Ip(addr) if is_local(addr.ip()) && !addr.ip().is_loopback());
		Cow::Owned(addrs.iter().filter(local).cloned().collect())
	});
	let mdns = MdnsAddressLookup::builder()
		.service_name(MDNS_SERVICE)
		.discovery_cadence(MDNS_CADENCE)
		.addr_filter(local_only)
		.build(endpoint.id())?;
	endpoint.address_lookup()?.add(mdns);
	Ok(())
}

/// Whether an address belongs to a network the machine is on, not to the internet at large:
/// private, loopback and link-local ranges, and 100.64.0.0/10, which is never routed publicly
/// (carrier NAT, and the overlay networks that borrow it).
pub fn is_local(ip: IpAddr) -> bool {
	match ip {
		IpAddr::V4(ip) => {
			let shared = ip.octets()[0] == 100 && ip.octets()[1] & 0xc0 == 64;
			ip.is_private() || ip.is_loopback() || ip.is_link_local() || shared
		}
		IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
			Some(mapped) => is_local(IpAddr::V4(mapped)),
			None => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
		},
	}
}

/// The addresses to tell `knowd` this endpoint can be dialled at, best first. `outbound` is
/// the address this host sends from by default (see [`outbound_ip`]): it leads, because a
/// host with virtual interfaces has several private addresses and only that one is on the
/// network other machines share. Loopback is offered only when there is nothing else, and a
/// public address only with `public`.
pub fn hints(addrs: impl IntoIterator<Item = SocketAddr>, outbound: Option<IpAddr>, public: bool) -> Vec<SocketAddr> {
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
	let mut hints: Vec<SocketAddr> = addrs
		.into_iter()
		.filter(|addr| dialable(addr) && (public || is_local(addr.ip())))
		.collect();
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

	fn ordered(addrs: &[&str], outbound: Option<&str>, public: bool) -> Vec<String> {
		let outbound = outbound.map(|ip| ip.parse().unwrap());
		hints(addrs.iter().map(|addr| addr.parse().unwrap()), outbound, public)
			.iter()
			.map(ToString::to_string)
			.collect()
	}

	#[test]
	fn the_default_keeps_to_the_local_network() {
		let config = NetConfig::default();
		assert_eq!(config.relays, Relays::Disabled);
		assert!(!config.lookup && !config.port_mapping && config.local_discovery);
		assert!(!config.reaches_out());
		assert!(
			NetConfig {
				port_mapping: true,
				..NetConfig::default()
			}
			.reaches_out()
		);
		assert!(
			NetConfig {
				relays: Relays::Public,
				..NetConfig::default()
			}
			.reaches_out()
		);
		assert!(!NetConfig::loopback().local_discovery, "tests announce nothing");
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
		assert_eq!(
			ordered(&addrs, None, true),
			["192.168.1.20:4000", "[fd00::2]:4000", "203.0.113.7:4000"]
		);
		assert_eq!(ordered(&["203.0.113.7:4000", "203.0.113.7:4000"], None, true), ["203.0.113.7:4000"]);
		assert!(ordered(&[], Some("192.168.1.20"), true).is_empty());
	}

	#[test]
	fn public_addresses_are_hints_only_when_the_instance_reaches_out() {
		let addrs = [
			"192.168.1.20:4000",
			"70.21.34.90:4000",
			"[2001:db8::7]:4000",
			"[fd00::2]:4000",
			"100.101.102.103:4000",
			"169.254.3.4:4000",
		];
		assert_eq!(
			ordered(&addrs, None, false),
			["192.168.1.20:4000", "[fd00::2]:4000", "100.101.102.103:4000", "169.254.3.4:4000"]
		);
		assert_eq!(ordered(&addrs, None, true).len(), 6);
		// The address the machine sends from is no exception when it is a public one.
		assert_eq!(ordered(&["70.21.34.90:4000"], Some("70.21.34.90"), false), [] as [&str; 0]);
		assert_eq!(ordered(&["70.21.34.90:4000", "127.0.0.1:4000"], None, false), ["127.0.0.1:4000"]);
	}

	#[test]
	fn local_addresses() {
		for local in [
			"10.1.2.3",
			"172.16.0.1",
			"192.168.1.1",
			"127.0.0.1",
			"169.254.1.1",
			"100.64.0.1",
			"100.127.255.254",
			"::1",
			"fd12::1",
			"fe80::1",
			"::ffff:192.168.1.1",
		] {
			assert!(is_local(local.parse().unwrap()), "{local}");
		}
		for public in [
			"70.21.34.90",
			"100.63.255.255",
			"100.128.0.1",
			"172.32.0.1",
			"8.8.8.8",
			"2001:db8::1",
			"2606:4700::1111",
			"::ffff:8.8.8.8",
		] {
			assert!(!is_local(public.parse().unwrap()), "{public}");
		}
	}

	#[test]
	fn the_outbound_address_leads_among_several_private_ones() {
		let addrs = ["10.37.129.2:4000", "10.211.55.2:4000", "203.0.113.7:4000", "192.168.1.154:4000"];
		assert_eq!(ordered(&addrs, Some("192.168.1.154"), true)[0], "192.168.1.154:4000");
		assert_eq!(ordered(&addrs, Some("203.0.113.7"), true)[0], "203.0.113.7:4000");
		// An address the endpoint is not bound to is no hint; the private ones keep a fixed order.
		assert_eq!(
			ordered(&addrs, Some("172.16.0.9"), true),
			["10.37.129.2:4000", "10.211.55.2:4000", "192.168.1.154:4000", "203.0.113.7:4000"]
		);
	}

	#[test]
	fn loopback_is_a_hint_only_when_it_is_all_there_is() {
		assert_eq!(ordered(&["127.0.0.1:4000"], None, false), ["127.0.0.1:4000"]);
		assert_eq!(
			ordered(&["127.0.0.1:4000", "[::1]:4000", "192.168.1.20:4000"], None, false),
			["192.168.1.20:4000"]
		);
	}

	#[test]
	fn no_more_hints_than_knowd_takes() {
		let many: Vec<SocketAddr> = (1..=40).map(|host| SocketAddr::from(([10, 0, 0, host], 4000))).collect();
		assert_eq!(hints(many, None, false).len(), MAX_HINTS);
	}

	fn local(port: u16) -> NetConfig {
		NetConfig {
			local_discovery: false,
			bind: Bind::Preferred(port),
			..NetConfig::default()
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
		assert_eq!(v4_port(&first.endpoint), port);
		let off = Exposure {
			relay: RelayUse::Off,
			lookup: false,
			port_mapping: false,
			local_discovery: LocalDiscovery::Off,
		};
		assert_eq!(first.exposure, off);

		// A second endpoint on the same host, as when two instances share a machine.
		let second = bind(SecretKey::generate(), &local(port), Vec::new()).await.unwrap();
		assert_ne!(v4_port(&second.endpoint), port);
		assert_ne!(v4_port(&second.endpoint), 0);

		let exact = NetConfig {
			bind: Bind::Exactly(vec![SocketAddr::from((Ipv4Addr::UNSPECIFIED, port))]),
			..local(port)
		};
		let err = bind(SecretKey::generate(), &exact, Vec::new()).await.unwrap_err();
		assert!(err.to_string().contains("--bind"), "{err}");

		first.endpoint.close().await;
		second.endpoint.close().await;
	}

	#[tokio::test]
	async fn an_endpoint_on_loopback_alone_announces_nothing() {
		let config = NetConfig {
			local_discovery: true,
			..NetConfig::loopback()
		};
		let bound = bind(SecretKey::generate(), &config, Vec::new()).await.unwrap();
		assert_eq!(bound.exposure.local_discovery, LocalDiscovery::Off);
		assert!(bound.exposure.local_only());
		bound.endpoint.close().await;
	}
}
