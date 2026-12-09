use std::{io::IsTerminal, net::SocketAddr, path::PathBuf, process::ExitCode, time::Duration};

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand, ValueEnum};
use iroh::RelayUrl;
use know_link::{
	control::{self, Client, DaemonStatus},
	daemon, knowd,
	net::{Bind, DEFAULT_PORT, Exposure, NetConfig, RelayUse, Relays},
	node::{PathKind, PathReport, PingReport},
	proto::Mdns,
	state::{HOME_ENV, NameSource, StateDir},
};
use serde_json::Value;
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

const PING_INTERVAL: Duration = Duration::from_millis(500);
/// A second Ctrl-C this long after the first stops waiting for a clean shutdown.
const FORCE_AFTER: Duration = Duration::from_secs(1);

/// Connects this Know instance to other instances.
///
/// An instance is identified by its public key. `know-link run` is the endpoint. It carries what
/// knowd and the knowd of another instance say to each other; who is a peer, invites and what
/// a peer may do are knowd's (see `know`).
///
/// Unless told otherwise the endpoint keeps to the local network and is quiet there: it
/// connects to no relay, announces its id to nobody, and asks nothing of the router. knowd can
/// have it look for other instances on the local network, or announce itself there.
/// `know-link run --help` lists what can be turned on, and `know-link status` says what is.
#[derive(Debug, Parser)]
#[command(name = "know-link", version)]
struct Cli {
	/// State directory: the instance key and the secret shared with knowd [default: ~/.know/link]
	#[arg(long, global = true, env = HOME_ENV, value_name = "DIR")]
	home: Option<PathBuf>,

	/// Log level (error, warn, info, debug, trace) or tracing filter directives
	/// [default: info for `run`, warn otherwise]
	#[arg(long, global = true, env = "KNOW_LINK_LOG", value_name = "LEVEL")]
	log: Option<String>,

	#[arg(long, global = true, env = "KNOW_LINK_LOG_FORMAT", value_enum, default_value_t = LogFormat::Text, value_name = "FORMAT")]
	log_format: LogFormat,

	#[command(subcommand)]
	command: Command,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum LogFormat {
	Text,
	Json,
}

#[derive(Debug, Subcommand)]
enum Command {
	/// Print this instance's id
	Id,
	/// Print this instance's display name, or set it
	Name { name: Option<String> },
	/// Run the link endpoint
	///
	/// With no options the endpoint keeps to the local network and announces nothing: peers
	/// reach it at the local addresses they were given for it, and it connects to no server
	/// on the internet. Each way of being found or reached is turned on by name: discovery on
	/// the local network (--local-discovery), a relay (--public-relays or --relay), lookup by
	/// id (--lookup), port mapping (--port-mapping).
	Run {
		/// The local knowd to attach to
		#[arg(long, env = "KNOW_LINK_KNOWD", default_value = knowd::DEFAULT_URL, value_name = "URL")]
		knowd: String,
		#[command(flatten)]
		net: NetArgs,
	},
	/// Measure the round trip to a peer and show the path taken
	Ping {
		/// Instance id, the start of one, or the peer's name
		peer: String,
		#[arg(short, long, default_value_t = 3, value_name = "N")]
		count: u32,
	},
	/// Show what the running endpoint is attached and connected to
	Status {
		#[arg(long)]
		json: bool,
	},
}

#[derive(Debug, Args)]
struct NetArgs {
	/// Stay connected to the public relays of number 0 (n0.computer): whoever has this
	/// instance's id and its relay's address can then dial it from anywhere, and it can reach
	/// peers that are at a relay. The relay's operator sees which instances talk, not what they say
	#[arg(long, env = "KNOW_LINK_PUBLIC_RELAYS", conflicts_with = "relay")]
	public_relays: bool,
	/// As --public-relays, with a relay of your choosing; repeat (or separate with commas) for several
	#[arg(long, env = "KNOW_LINK_RELAY", value_name = "URL", value_delimiter = ',')]
	relay: Vec<RelayUrl>,
	/// Publish the relay this instance is at under its id (at dns.iroh.link, run by number 0),
	/// and find other instances the same way: whoever has the id can then find the instance
	/// and see that it is up. Needs a relay
	#[arg(long, env = "KNOW_LINK_LOOKUP")]
	lookup: bool,
	/// Ask the router (UPnP, PCP, NAT-PMP) to forward a UDP port from the internet to this
	/// machine, and give out the public address it answers with
	#[arg(long, env = "KNOW_LINK_PORT_MAPPING")]
	port_mapping: bool,
	/// Announce this instance's id and local addresses to the network the machine is on, and
	/// find peers there the same way (mDNS): anyone on that network can then see that a Know
	/// instance is there, and peers find it without being given an address. Without this the
	/// endpoint does on the local network what knowd asks of it, which is nothing until it does
	#[arg(long, env = "KNOW_LINK_LOCAL_DISCOVERY")]
	local_discovery: bool,
	/// Socket address to bind, one per address family [default: UDP port 7576 on every
	/// interface, or a free port when that one is taken]
	#[arg(long, value_name = "ADDR")]
	bind: Vec<SocketAddr>,
}

impl NetArgs {
	fn into_config(self) -> Result<NetConfig> {
		for is_v4 in [true, false] {
			if self.bind.iter().filter(|addr| addr.is_ipv4() == is_v4).count() > 1 {
				bail!("--bind takes one IPv4 and one IPv6 address at most");
			}
		}
		let relays = match (self.public_relays, self.relay.is_empty()) {
			(true, _) => Relays::Public,
			(false, false) => Relays::Custom(self.relay),
			(false, true) => Relays::Disabled,
		};
		if self.lookup && relays == Relays::Disabled {
			bail!(
				"--lookup needs a relay (--public-relays or --relay <url>): what is published and looked up under an instance id is the relay it is reached through"
			);
		}
		let bind = if self.bind.is_empty() {
			Bind::Preferred(DEFAULT_PORT)
		} else {
			Bind::Exactly(self.bind)
		};
		Ok(NetConfig {
			relays,
			lookup: self.lookup,
			port_mapping: self.port_mapping,
			local_discovery: self.local_discovery,
			bind,
		})
	}
}

#[tokio::main]
async fn main() -> ExitCode {
	let cli = Cli::parse();
	match execute(cli).await {
		Ok(()) => ExitCode::SUCCESS,
		Err(err) => {
			eprintln!("know-link: {err:#}");
			ExitCode::FAILURE
		}
	}
}

async fn execute(cli: Cli) -> Result<()> {
	init_logging(&cli)?;
	let root = match cli.home {
		Some(home) => home,
		None => StateDir::default_root()?,
	};
	let state = StateDir::open(root)?;

	match cli.command {
		Command::Id => {
			println!("{}", state.secret_key()?.public());
			Ok(())
		}
		Command::Name { name: None } => {
			println!("{}", state.name()?.name);
			Ok(())
		}
		Command::Name { name: Some(name) } => rename(&state, &name).await,
		Command::Run { knowd, net } => run(&state, knowd, net).await,
		Command::Ping { peer, count } => ping(&state, &peer, count).await,
		Command::Status { json } => status(&state, json).await,
	}
}

fn init_logging(cli: &Cli) -> Result<()> {
	let directives = match cli.log.as_deref() {
		Some(spec) if spec.contains(['=', ',']) => spec.to_owned(),
		// A bare level is about this program; its dependencies stay at warnings.
		Some(level) => format!("warn,know_link={level}"),
		None if matches!(cli.command, Command::Run { .. }) => "warn,know_link=info".to_owned(),
		None => "off,know_link=warn".to_owned(),
	};
	let filter = EnvFilter::try_new(&directives)
		.with_context(|| format!("`{}` is not a log level or filter", cli.log.as_deref().unwrap_or_default()))?;
	let logger = tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr);
	match cli.log_format {
		LogFormat::Text => logger.with_ansi(std::io::stderr().is_terminal()).init(),
		LogFormat::Json => logger.json().init(),
	}
	Ok(())
}

async fn run(state: &StateDir, knowd: String, net: NetArgs) -> Result<()> {
	let options = daemon::Options {
		net: net.into_config()?,
		knowd,
	};
	let shutdown = CancellationToken::new();
	let mut terminate = signal(SignalKind::terminate())?;
	let mut interrupt = signal(SignalKind::interrupt())?;
	let mut hangup = signal(SignalKind::hangup())?;
	tokio::spawn({
		let shutdown = shutdown.clone();
		async move {
			tokio::select! {
				_ = terminate.recv() => info!("received SIGTERM"),
				_ = interrupt.recv() => info!("received SIGINT"),
				_ = hangup.recv() => info!("received SIGHUP"),
			}
			shutdown.cancel();
			// A supervisor and its shell may each signal once, so only a deliberate second
			// Ctrl-C cuts the shutdown short. The handlers stay installed: anything else
			// arriving meanwhile is absorbed rather than killing the process mid-close.
			let first = tokio::time::Instant::now();
			while interrupt.recv().await.is_some() {
				if first.elapsed() >= FORCE_AFTER {
					warn!("interrupted again; exiting without waiting for connections to close");
					std::process::exit(1);
				}
			}
		}
	});
	daemon::run(state, options, shutdown).await
}

/// The endpoint `know-link run` keeps for this state directory.
async fn running(state: &StateDir) -> Result<Client> {
	match Client::connect(state).await? {
		Some(client) => Ok(client),
		None => bail!(
			"know-link is not running for {}; start it with `know-link run`",
			state.root().display()
		),
	}
}

async fn rename(state: &StateDir, name: &str) -> Result<()> {
	let name = state.set_name(name)?;
	// The running endpoint tells knowd, which gives the name to peers and puts it in URLs.
	if let Some(mut client) = Client::connect(state).await? {
		client.call::<Value>(control::op::INSTANCE_CHANGED, ()).await?;
	}
	println!("{name}");
	Ok(())
}

async fn ping(state: &StateDir, peer: &str, count: u32) -> Result<()> {
	let mut client = running(state).await?;
	let mut reports: Vec<PingReport> = Vec::new();
	let mut failure = None;
	for seq in 1..=count.max(1) {
		if seq > 1 {
			tokio::time::sleep(PING_INTERVAL).await;
		}
		let params = control::PingParams { peer: peer.to_owned() };
		match client.call::<PingReport>(control::op::PING, params).await {
			Ok(report) => {
				if seq == 1 {
					println!("PING {} ({})", report.name, report.id);
				}
				let path = report.selected_path().map_or_else(|| "unknown".to_owned(), describe_path);
				let connected = report
					.connect_us
					.map(|us| format!("  (connected in {})", millis(us)))
					.unwrap_or_default();
				println!("seq={seq} time={} path={path}{connected}", millis(report.rtt_us));
				reports.push(report);
			}
			Err(err) => {
				failure = Some(err);
				break;
			}
		}
	}

	if let Some(last) = reports.last() {
		let times = reports.iter().map(|report| report.rtt_us);
		let (min, max) = (times.clone().min().unwrap_or(0), times.clone().max().unwrap_or(0));
		let avg = times.sum::<u64>() / reports.len() as u64;
		let [min, avg, max] = [min, avg, max].map(|micros| format!("{:.1}", micros as f64 / 1000.0));
		println!("--- {}: {} answered, min/avg/max {min}/{avg}/{max} ms", last.name, reports.len());
		for path in &last.paths {
			let role = if path.selected { "path:     " } else { "also open:" };
			println!("{role} {}, transport rtt {}", describe_path(path), millis(path.rtt_us));
		}
	}
	match failure {
		Some(err) => Err(err),
		None => Ok(()),
	}
}

fn describe_path(path: &PathReport) -> String {
	let kind = match path.kind {
		PathKind::Direct => "direct",
		PathKind::Relay => "relay",
		PathKind::Other => "other",
	};
	format!("{kind} {}", path.addr)
}

fn millis(micros: u64) -> String {
	format!("{:.1} ms", micros as f64 / 1000.0)
}

async fn status(state: &StateDir, json: bool) -> Result<()> {
	let status: DaemonStatus = running(state).await?.call(control::op::STATUS, ()).await?;
	if json {
		println!("{}", serde_json::to_string_pretty(&status)?);
		return Ok(());
	}
	let list = |items: &[String]| if items.is_empty() { "none".to_owned() } else { items.join(", ") };
	let link = &status.link;
	println!("id:      {}", link.id);
	let chosen = match link.name_source {
		NameSource::Chosen => "chosen",
		NameSource::Derived => "from the host name at first run; `know-link name <name>` changes it",
	};
	println!("name:    {} ({chosen})", link.name);
	println!("pid:     {}", status.pid);
	println!("knowd:   {} {}", status.knowd.url, status.knowd.state);
	println!("listen:  UDP {}", list(&link.bound));
	println!("reach:   {}", link.exposure.summary());
	for (what, meaning) in explain(&link.exposure, &link.relays) {
		println!("         {what:<16} {meaning}");
	}
	if link.exposure.local_only() && !link.public_addrs.is_empty() {
		println!(
			"         note: this machine has public addresses ({}). The endpoint listens on them too, and gives them out to nobody; whether they can be reached from the internet is the firewall's to say. --bind keeps the endpoint to one address",
			list(&link.public_addrs)
		);
	}
	println!("hints:   {}", list(&link.hints));
	let connected = link.peers.iter().filter(|peer| peer.connected).count();
	println!("peers:   {} listed by knowd, {connected} connected", link.peers.len());
	for peer in &link.peers {
		let connected = if peer.connected { "  connected" } else { "" };
		println!("         {} ({}){connected}", peer.name, peer.id.fmt_short());
	}
	Ok(())
}

/// Each way of being found or reached: whether it is on, and what that means for who can
/// find or reach this instance. `at` is the relays it is connected to now.
fn explain(exposure: &Exposure, at: &[String]) -> [(&'static str, String); 4] {
	let relayed = |whose: String| {
		let connected = if at.is_empty() {
			"not connected to one yet".to_owned()
		} else {
			format!("at {}", at.join(", "))
		};
		format!(
			"on, {whose} ({connected}): whoever has this instance's id and its relay's address can dial it from anywhere; only peers get further than asking to pair. The relay's operator sees which instances talk and how much, not what they say"
		)
	};
	let relay = match &exposure.relay {
		RelayUse::Off => {
			"off: connects to no relay. This instance is reached only at its own addresses, and reaches peers only at theirs".to_owned()
		}
		RelayUse::Public => relayed("the public relays of number 0 (n0.computer)".to_owned()),
		RelayUse::Custom { urls } => relayed(urls.join(", ")),
	};
	let lookup = match exposure.lookup {
		false => "off: its id is published nowhere beyond the local network",
		true => {
			"on: the relay it is at is published under its id at dns.iroh.link (number 0). Whoever has the id can find this instance and see that it is up"
		}
	};
	let port_mapping = match exposure.port_mapping {
		false => "off: the router is not asked to open a port",
		true => {
			"on: the router is asked (UPnP, PCP, NAT-PMP) to forward a UDP port from the internet to this machine, and the public address it gives is among the hints"
		}
	};
	let local = &exposure.local_discovery;
	let asked_by = match (local.flag, local.knowd.is_some_and(|asked| asked != Mdns::Off)) {
		(true, true) => "--local-discovery and knowd",
		(true, false) => "--local-discovery",
		(false, _) => "knowd",
	};
	let local_discovery = match (local.mdns, &local.unavailable) {
		(Mdns::Announce, _) => {
			let what = match &local.data {
				Some(data) => format!("its id, its local addresses and a line about it (\"{data}\")"),
				None => "its id and its local addresses".to_owned(),
			};
			format!(
				"announce: {what} are announced to the network it is on (mDNS), and it looks for others there: {} seen. Anyone on that network can see that this instance is there, and peers find it without an address. Nothing a router passes on. Asked for by {asked_by}",
				local.seen
			)
		}
		(Mdns::Listen, _) => format!(
			"listen: looks for other instances on the network it is on (mDNS) and announces nothing of itself: {} seen. That it is looking can be seen on that network; its id cannot. Asked for by {asked_by}",
			local.seen
		),
		(Mdns::Off, Some(reason)) => format!("unavailable: asked for by {asked_by}, and not done: {reason}. As if off"),
		(Mdns::Off, None) => {
			"off: announces nothing and looks for nobody. Peers need an address for this instance, and it needs one for them".to_owned()
		}
	};
	[
		("relay", relay),
		("lookup by id", lookup.to_owned()),
		("port mapping", port_mapping.to_owned()),
		("local discovery", local_discovery),
	]
}
