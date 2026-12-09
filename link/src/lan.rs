//! What the endpoint does on the network its machine is on (mDNS): nothing, unless it was
//! started with `--local-discovery` or `knowd` asks for it. It can listen without announcing,
//! and what it does changes while it runs. Other endpoints it hears are reported, unread: an
//! id heard this way is a claim until the instance has been dialled.

use std::{
	borrow::Cow,
	collections::HashMap,
	net::{IpAddr, SocketAddr},
	pin::Pin,
	sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
	time::Duration,
};

use futures_util::{FutureExt, Stream, StreamExt};
use iroh::{
	EndpointId, TransportAddr,
	address_lookup::{AddrFilter, AddressLookup, EndpointData, EndpointInfo, Error, Item, UserData},
};
use iroh_mdns_address_lookup::{DiscoveryEvent, MdnsAddressLookup};
use serde::{Deserialize, Serialize};
use tokio::{sync::mpsc, time::sleep};
use tracing::{debug, info, warn};

use crate::{
	net::is_local,
	proto::{Discovery, Mdns, Seen},
};

/// Instances announce themselves as `<id>._know._udp.local`, apart from other iroh programs.
const SERVICE: &str = "know";
/// How often the network is asked who is there. A peer is looked for in what was heard, so
/// this bounds how stale that is; it also sets how long a peer that is not there is waited for.
const CADENCE: Duration = Duration::from_secs(5);
/// Changing what is done starts mDNS anew, and with it what is heard. Endpoints seen before
/// have this long to be heard again before they count as gone: four rounds of asking.
const HEARD_AGAIN_WITHIN: Duration = Duration::from_secs(20);
/// Anyone on the network can announce any number of ids.
const MAX_SEEN: usize = 256;
/// As many as `knowd` takes for a peer.
const MAX_ADDRS: usize = 16;

/// An endpoint on the local network appeared, changed what it announces, or stopped answering.
#[derive(Debug, Clone, PartialEq)]
pub enum Sighting {
	Seen(Seen),
	Gone(EndpointId),
}

/// Local discovery as `status` reports it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalDiscovery {
	/// What the endpoint does on the local network now.
	pub mdns: Mdns,
	/// Started with `--local-discovery`: it announces whatever `knowd` asks.
	pub flag: bool,
	/// What `knowd` asked for last; nothing before it has.
	pub knowd: Option<Mdns>,
	/// The string announced along with the id and the addresses.
	pub data: Option<String>,
	/// Why it does less than was asked.
	pub unavailable: Option<String>,
	/// How many other endpoints are seen on the network.
	pub seen: usize,
}

#[derive(Debug, thiserror::Error)]
pub enum AskError {
	#[error("`data` is {0} bytes; at most {max} can be announced", max = UserData::MAX_LENGTH)]
	TooLong(usize),
	#[error("local discovery (mDNS) could not start: {0}")]
	Unavailable(String),
}

/// Registered with the endpoint once, as its way of finding an instance by id on the local
/// network. It answers nothing while mDNS is off.
#[derive(Debug, Clone)]
pub struct Lan(Arc<Shared>);

#[derive(Debug)]
struct Shared {
	id: EndpointId,
	flag: bool,
	/// An endpoint bound to loopback alone has nothing to tell the network, and nobody there
	/// could reach it: it stays silent whatever is asked.
	loopback_only: bool,
	state: Mutex<State>,
	sightings: mpsc::UnboundedSender<Sighting>,
}

#[derive(Debug, Default)]
struct State {
	knowd: Option<Mdns>,
	data: Option<UserData>,
	service: Option<Service>,
	unavailable: Option<String>,
	/// What the endpoint last said of itself, for a service started later.
	published: Option<EndpointData>,
	seen: HashMap<EndpointId, Sight>,
	/// Counts the services started, so that what an earlier one heard late is not taken for
	/// the current one's.
	generation: u64,
}

#[derive(Debug)]
struct Service {
	mdns: MdnsAddressLookup,
	announces: bool,
	/// The string it was last given to announce.
	announced: Option<UserData>,
}

#[derive(Debug)]
struct Sight {
	addrs: Vec<SocketAddr>,
	data: Option<String>,
	generation: u64,
}

/// Addresses worth telling the local network, and worth hearing from it: never a public one,
/// nor loopback, which means another machine to whoever hears it, nor link-local IPv6, which
/// means nothing without the interface it belongs to.
fn on_the_network(addr: &SocketAddr) -> bool {
	let ip = addr.ip();
	is_local(ip)
		&& !ip.is_loopback()
		&& !ip.is_unspecified()
		&& addr.port() != 0
		&& !matches!(ip, IpAddr::V6(ip) if ip.is_unicast_link_local())
}

impl Lan {
	/// Nothing runs until [`Lan::start`].
	pub fn new(id: EndpointId, flag: bool, loopback_only: bool) -> (Self, mpsc::UnboundedReceiver<Sighting>) {
		let (sightings, receiver) = mpsc::unbounded_channel();
		let lan = Self(Arc::new(Shared {
			id,
			flag,
			loopback_only,
			state: Mutex::default(),
			sightings,
		}));
		(lan, receiver)
	}

	/// Does what the endpoint was started to do, before `knowd` has said anything.
	pub fn start(&self) {
		// The endpoint is no worse off than with discovery turned off.
		if let Err(err) = self.apply(&mut self.state()) {
			warn!(%err, "peers on this network are reached at the addresses known for them");
		}
	}

	/// `knowd` says what to do from now on. The flag the endpoint was started with is a floor:
	/// with it, it announces whatever is asked here.
	pub fn ask(&self, asked: Discovery) -> Result<(), AskError> {
		let data = match asked.data {
			None => None,
			Some(data) => {
				let len = data.len();
				Some(UserData::try_from(data).map_err(|_| AskError::TooLong(len))?)
			}
		};
		let mut state = self.state();
		if state.knowd != Some(asked.mdns) {
			info!(mdns = ?asked.mdns, "knowd changed what this endpoint does on the local network");
		}
		state.knowd = Some(asked.mdns);
		state.data = data;
		self.apply(&mut state)
	}

	/// Stops announcing and listening, for good.
	pub fn stop(&self) {
		let mut state = self.state();
		state.service = None;
		state.generation += 1;
	}

	/// Whether an instance can be found by its id on the local network right now.
	pub fn finds(&self) -> bool {
		self.state().service.is_some()
	}

	pub fn status(&self) -> LocalDiscovery {
		let state = self.state();
		LocalDiscovery {
			mdns: running(&state),
			flag: self.0.flag,
			knowd: state.knowd,
			data: state
				.service
				.as_ref()
				.and_then(|service| service.announced.as_ref())
				.map(ToString::to_string),
			unavailable: state.unavailable.clone(),
			seen: state.seen.len(),
		}
	}

	/// Every endpoint seen on the network now.
	pub fn seen(&self) -> Vec<Seen> {
		let state = self.state();
		let mut seen: Vec<Seen> = state.seen.iter().map(|(id, sight)| sight.report(*id)).collect();
		seen.sort_by_key(|seen| seen.id);
		seen
	}

	fn state(&self) -> MutexGuard<'_, State> {
		self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
	}

	/// Brings what runs in line with what is asked.
	fn apply(&self, state: &mut State) -> Result<(), AskError> {
		let asked = match self.0.flag {
			true => Mdns::Announce,
			false => state.knowd.unwrap_or_default(),
		};
		let wanted = match self.0.loopback_only {
			true => Mdns::Off,
			false => asked,
		};
		state.unavailable = (wanted != asked).then(|| "the endpoint is bound to loopback alone".to_owned());
		if wanted == running(state) {
			let data = state.data.clone();
			let changed = |service: &&mut Service| service.announces && service.announced != data;
			let Some(service) = state.service.as_mut().filter(changed) else {
				return Ok(());
			};
			// mDNS keeps a text it was given until it is stopped: taking one back starts it anew.
			if data.is_some() {
				service.announced = data;
				announce(service, state.published.as_ref());
				return Ok(());
			}
		}

		state.service = None;
		state.generation += 1;
		let generation = state.generation;
		if wanted == Mdns::Off {
			self.forget(state, |_| true);
			return Ok(());
		}
		let announces = wanted == Mdns::Announce;
		let mdns = match self.service(announces, generation) {
			Ok(mdns) => mdns,
			Err(reason) => {
				self.forget(state, |_| true);
				state.unavailable = Some(reason.clone());
				return Err(AskError::Unavailable(reason));
			}
		};
		let service = Service {
			mdns,
			announces,
			announced: announces.then(|| state.data.clone()).flatten(),
		};
		if announces {
			announce(&service, state.published.as_ref());
		}
		state.service = Some(service);
		if !state.seen.is_empty() {
			let shared = Arc::downgrade(&self.0);
			tokio::spawn(async move {
				sleep(HEARD_AGAIN_WITHIN).await;
				if let Some(shared) = shared.upgrade() {
					let lan = Lan(shared);
					let mut state = lan.state();
					if state.generation == generation {
						lan.forget(&mut state, |sight| sight.generation != generation);
					}
				}
			});
		}
		Ok(())
	}

	/// Starts mDNS and reads what it hears until it is stopped.
	fn service(&self, announces: bool, generation: u64) -> Result<MdnsAddressLookup, String> {
		let filter = AddrFilter::new(|addrs| {
			let kept = |addr: &&TransportAddr| matches!(addr, TransportAddr::Ip(addr) if on_the_network(addr));
			Cow::Owned(addrs.iter().filter(kept).cloned().collect())
		});
		let mdns = MdnsAddressLookup::builder()
			.advertise(announces)
			.service_name(SERVICE)
			.discovery_cadence(CADENCE)
			.addr_filter(filter)
			.build(self.0.id)
			.map_err(|err| format!("{err:#}"))?;
		// Asked for before anything can have been heard: what mDNS heard already it does not
		// say again. Nothing else is queued on a service this new, so this does not wait.
		let mut heard = mdns
			.subscribe()
			.now_or_never()
			.ok_or_else(|| "it did not take a listener".to_owned())?;
		let shared = Arc::downgrade(&self.0);
		tokio::spawn(async move {
			while let Some(event) = heard.next().await {
				let Some(shared) = shared.upgrade() else { return };
				let lan = Lan(shared);
				match event {
					DiscoveryEvent::Discovered { endpoint_info, .. } => lan.saw(generation, &endpoint_info),
					DiscoveryEvent::Expired { endpoint_id } => lan.lost(generation, endpoint_id),
					_ => {}
				}
			}
		});
		Ok(mdns)
	}

	fn saw(&self, generation: u64, info: &EndpointInfo) {
		let id = info.endpoint_id;
		let mut state = self.state();
		if generation != state.generation || id == self.0.id {
			return;
		}
		let mut addrs: Vec<SocketAddr> = info.ip_addrs().copied().filter(on_the_network).collect();
		addrs.sort();
		addrs.dedup();
		addrs.truncate(MAX_ADDRS);
		let data = info.user_data().map(ToString::to_string);
		let known = state.seen.len();
		match state.seen.get_mut(&id) {
			Some(sight) => {
				sight.generation = generation;
				if sight.addrs == addrs && sight.data == data {
					return;
				}
				(sight.addrs, sight.data) = (addrs, data);
			}
			None if known >= MAX_SEEN => return debug!(id = %id.fmt_short(), "more endpoints announce themselves than are kept track of"),
			None => drop(state.seen.insert(id, Sight { addrs, data, generation })),
		}
		if let Some(sight) = state.seen.get(&id) {
			let _ = self.0.sightings.send(Sighting::Seen(sight.report(id)));
		}
	}

	fn lost(&self, generation: u64, id: EndpointId) {
		let mut state = self.state();
		if generation == state.generation && state.seen.remove(&id).is_some() {
			let _ = self.0.sightings.send(Sighting::Gone(id));
		}
	}

	fn forget(&self, state: &mut State, gone: impl Fn(&Sight) -> bool) {
		state.seen.retain(|id, sight| {
			let gone = gone(sight);
			if gone {
				let _ = self.0.sightings.send(Sighting::Gone(*id));
			}
			!gone
		});
	}
}

fn running(state: &State) -> Mdns {
	match &state.service {
		None => Mdns::Off,
		Some(service) if service.announces => Mdns::Announce,
		Some(_) => Mdns::Listen,
	}
}

/// The string goes to the local network only: set on the endpoint itself, it would go to
/// every lookup service the endpoint publishes to.
fn announce(service: &Service, published: Option<&EndpointData>) {
	if let Some(published) = published {
		let mut data = published.clone();
		data.set_user_data(service.announced.clone());
		service.mdns.publish(&data);
	}
}

impl Sight {
	fn report(&self, id: EndpointId) -> Seen {
		Seen {
			id,
			addrs: self.addrs.iter().map(ToString::to_string).collect(),
			data: self.data.clone(),
		}
	}
}

impl AddressLookup for Lan {
	fn publish(&self, data: &EndpointData) {
		let mut state = self.state();
		state.published = Some(data.clone());
		if let Some(service) = state.service.as_ref().filter(|service| service.announces) {
			announce(service, state.published.as_ref());
		}
	}

	fn resolve(&self, id: EndpointId) -> Option<Pin<Box<dyn Stream<Item = Result<Item, Error>> + Send + 'static>>> {
		let (found, generation) = {
			let state = self.state();
			(state.service.as_ref()?.mdns.resolve(id)?, state.generation)
		};
		// mDNS tells whoever asked for an id and nobody else, so what a dial finds would
		// otherwise never be reported as seen.
		let shared: Weak<Shared> = Arc::downgrade(&self.0);
		Some(Box::pin(found.inspect(move |item| {
			if let (Ok(item), Some(shared)) = (item, shared.upgrade()) {
				Lan(shared).saw(generation, item.endpoint_info());
			}
		})))
	}
}

#[cfg(test)]
mod tests {
	use iroh::SecretKey;

	use super::*;

	fn id(seed: u8) -> EndpointId {
		SecretKey::from_bytes(&[seed; 32]).public()
	}

	fn info(seed: u8, addrs: &[&str], data: Option<&str>) -> EndpointInfo {
		let addrs = addrs.iter().map(|addr| TransportAddr::Ip(addr.parse().unwrap()));
		let mut announced = EndpointData::from_iter(addrs);
		announced.set_user_data(data.map(|data| data.parse().unwrap()));
		EndpointInfo::from_parts(id(seed), announced)
	}

	fn seen(seed: u8, addrs: &[&str], data: Option<&str>) -> Sighting {
		Sighting::Seen(Seen {
			id: id(seed),
			addrs: addrs.iter().map(ToString::to_string).collect(),
			data: data.map(str::to_owned),
		})
	}

	fn drain(sightings: &mut mpsc::UnboundedReceiver<Sighting>) -> Vec<Sighting> {
		std::iter::from_fn(|| sightings.try_recv().ok()).collect()
	}

	#[test]
	fn only_changes_are_reported_and_only_addresses_of_the_local_network() {
		let (lan, mut sightings) = Lan::new(id(1), false, false);
		lan.saw(
			0,
			&info(
				2,
				&[
					"192.168.1.8:7576",
					"8.8.8.8:7576",
					"127.0.0.1:7576",
					"[fe80::1]:7576",
					"[fd00::8]:7576",
				],
				None,
			),
		);
		assert_eq!(drain(&mut sightings), [seen(2, &["192.168.1.8:7576", "[fd00::8]:7576"], None)]);

		// Heard again, as it is every few seconds.
		lan.saw(0, &info(2, &["192.168.1.8:7576", "[fd00::8]:7576"], None));
		assert_eq!(drain(&mut sightings), []);

		lan.saw(0, &info(2, &["192.168.1.8:7576", "[fd00::8]:7576"], Some("know1;n=laptop")));
		lan.saw(0, &info(2, &["192.168.1.9:7576"], Some("know1;n=laptop")));
		assert_eq!(
			drain(&mut sightings),
			[
				seen(2, &["192.168.1.8:7576", "[fd00::8]:7576"], Some("know1;n=laptop")),
				seen(2, &["192.168.1.9:7576"], Some("know1;n=laptop")),
			]
		);
		assert_eq!(
			lan.seen(),
			[Seen {
				id: id(2),
				addrs: vec!["192.168.1.9:7576".to_owned()],
				data: Some("know1;n=laptop".to_owned()),
			}]
		);

		lan.lost(0, id(2));
		lan.lost(0, id(2));
		assert_eq!(drain(&mut sightings), [Sighting::Gone(id(2))]);
		assert_eq!(lan.status().seen, 0);
	}

	#[test]
	fn its_own_announcement_and_what_an_earlier_service_heard_are_not_sightings() {
		let (lan, mut sightings) = Lan::new(id(1), false, false);
		lan.saw(0, &info(1, &["192.168.1.8:7576"], None));
		lan.saw(7, &info(2, &["192.168.1.8:7576"], None));
		lan.lost(7, id(2));
		assert_eq!(drain(&mut sightings), []);
	}

	#[test]
	fn no_more_are_kept_track_of_than_a_network_plausibly_has() {
		let (lan, mut sightings) = Lan::new(id(0), false, false);
		for n in 0..=MAX_SEEN {
			let mut key = [1; 32];
			key[..8].copy_from_slice(&(n as u64).to_be_bytes());
			let announced = EndpointData::from_iter([TransportAddr::Ip("10.0.0.1:7576".parse().unwrap())]);
			lan.saw(0, &EndpointInfo::from_parts(SecretKey::from_bytes(&key).public(), announced));
		}
		assert_eq!(drain(&mut sightings).len(), MAX_SEEN);
		assert_eq!(lan.status().seen, MAX_SEEN);
	}

	#[test]
	fn an_endpoint_on_loopback_alone_does_nothing_whatever_is_asked() {
		for flag in [false, true] {
			let (lan, mut sightings) = Lan::new(id(1), flag, true);
			lan.start();
			let asked = Discovery {
				mdns: Mdns::Announce,
				data: Some("know1;n=laptop".to_owned()),
			};
			lan.ask(asked).unwrap();
			let status = lan.status();
			assert_eq!((status.mdns, status.knowd, status.flag), (Mdns::Off, Some(Mdns::Announce), flag));
			assert_eq!(status.unavailable.as_deref(), Some("the endpoint is bound to loopback alone"));
			assert_eq!(status.data, None);
			assert!(!lan.finds());
			assert!(lan.resolve(id(2)).is_none());
			assert_eq!(drain(&mut sightings), []);

			lan.ask(Discovery {
				mdns: Mdns::Off,
				data: None,
			})
			.unwrap();
			assert_eq!(lan.status().unavailable.is_some(), flag);
		}
	}

	#[test]
	fn a_string_too_long_to_announce_is_refused_and_changes_nothing() {
		let (lan, _sightings) = Lan::new(id(1), false, true);
		let asked = |data: String| Discovery {
			mdns: Mdns::Listen,
			data: Some(data),
		};
		lan.ask(asked("é".repeat(122))).unwrap();
		let refused = lan.ask(asked("é".repeat(123))).unwrap_err();
		assert_eq!(refused.to_string(), "`data` is 246 bytes; at most 245 can be announced");
		lan.ask(Discovery {
			mdns: Mdns::Off,
			data: None,
		})
		.unwrap();
		assert_eq!(lan.status().knowd, Some(Mdns::Off));
		let refused = lan.ask(Discovery {
			mdns: Mdns::Announce,
			data: Some("x".repeat(300)),
		});
		assert!(matches!(refused, Err(AskError::TooLong(300))));
		assert_eq!(lan.status().knowd, Some(Mdns::Off));
	}
}
