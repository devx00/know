use std::{io::IsTerminal, net::SocketAddr, path::PathBuf, process::ExitCode, time::Duration};

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand, ValueEnum};
use iroh::{EndpointId, RelayUrl};
use know_link::{
	control::{self, Client, DaemonStatus},
	daemon,
	invite::parse_duration,
	knowd,
	net::{NetConfig, Relays},
	node::{Link, Mode, PathKind, PathReport, PingReport, pairing_token},
	peers::Peer,
	state::{HOME_ENV, StateDir},
	url::KnowUrl,
};
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

const PING_INTERVAL: Duration = Duration::from_millis(500);
/// A second Ctrl-C this long after the first stops waiting for a clean shutdown.
const FORCE_AFTER: Duration = Duration::from_secs(1);

/// Connects this Know instance to other instances.
///
/// An instance is identified by its public key and reached directly where the network allows
/// it, through a relay where it does not. `know-link run` is the endpoint; the other commands
/// manage who it talks to.
#[derive(Debug, Parser)]
#[command(name = "know-link", version)]
struct Cli {
	/// State directory: the instance key, peers and invites [default: ~/.know/link]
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
	/// Print a know:// URL another instance can pair with
	Invite {
		/// How many instances may pair with it
		#[arg(long, default_value_t = 1, value_name = "N")]
		uses: u32,
		/// How long it stays valid: 30m, 24h, 7d, or `never`
		#[arg(long, default_value = "24h", value_name = "DURATION")]
		expires: String,
	},
	/// Pair with the instance that issued an invite URL
	Pair {
		url: String,
		#[command(flatten)]
		net: NetArgs,
	},
	/// List the instances this one has paired with
	Peers {
		#[arg(long)]
		json: bool,
	},
	/// Remove a peer: it can no longer connect
	Unpair {
		/// Instance id, the start of one, or the peer's name
		peer: String,
	},
	/// Run the link endpoint
	Run {
		/// The local knowd to stay connected to
		#[arg(long, default_value = knowd::DEFAULT_URL, value_name = "URL")]
		knowd: String,
		/// Run without a knowd
		#[arg(long, conflicts_with = "knowd")]
		no_knowd: bool,
		#[command(flatten)]
		net: NetArgs,
	},
	/// Measure the round trip to a peer and show the path taken
	Ping {
		/// Instance id, the start of one, or the peer's name
		peer: String,
		#[arg(short, long, default_value_t = 3, value_name = "N")]
		count: u32,
		#[command(flatten)]
		net: NetArgs,
	},
	/// Show what the running endpoint is connected to
	Status {
		#[arg(long)]
		json: bool,
	},
}

/// Network options. `pair` and `ping` use them only when no endpoint is running: otherwise the
/// running endpoint does the work, with its own.
#[derive(Debug, Args)]
struct NetArgs {
	/// Relay to use instead of the public ones; repeat for several
	#[arg(long, value_name = "URL")]
	relay: Vec<RelayUrl>,
	/// Use no relay: only directly reachable addresses
	#[arg(long, conflicts_with = "relay")]
	no_relay: bool,
	/// Do not publish this instance's relay, or look others up, by instance id
	#[arg(long)]
	no_lookup: bool,
	/// Socket address to bind instead of any free port; one per address family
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
		let relays = if self.no_relay {
			Relays::Disabled
		} else if self.relay.is_empty() {
			Relays::Default
		} else {
			Relays::Custom(self.relay)
		};
		Ok(NetConfig {
			relays,
			lookup: !self.no_lookup,
			bind: self.bind,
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
			println!("{}", state.name()?);
			Ok(())
		}
		Command::Name { name: Some(name) } => {
			println!("{}", state.set_name(&name)?);
			Ok(())
		}
		Command::Invite { uses, expires } => invite(&state, uses, &expires).await,
		Command::Pair { url, net } => pair(&state, &url, net).await,
		Command::Peers { json } => peers(&state, json),
		Command::Unpair { peer } => unpair(&state, &peer).await,
		Command::Run { knowd, no_knowd, net } => run(&state, (!no_knowd).then_some(knowd), net).await,
		Command::Ping { peer, count, net } => ping(&state, &peer, count, net).await,
		Command::Status { json } => status(&state, json).await,
	}
}

fn init_logging(cli: &Cli) -> Result<()> {
	let directives = match cli.log.as_deref() {
		Some(spec) if spec.contains(['=', ',']) => spec.to_owned(),
		// A bare level is about this program; its dependencies stay at warnings.
		Some(level) => format!("warn,know_link={level}"),
		None if matches!(cli.command, Command::Run { .. }) => "warn,know_link=info".to_owned(),
		// A one-shot command reports through its own error. Its endpoint lives for a moment,
		// and what the transport says about being torn down is noise next to that.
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

async fn run(state: &StateDir, knowd: Option<String>, net: NetArgs) -> Result<()> {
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

/// Where a command that needs the network gets it: the running endpoint, or one of its own
/// for the length of the command.
enum Via {
	Running(Client),
	Own(Link),
}

impl Via {
	async fn open(state: &StateDir, net: NetArgs) -> Result<Self> {
		match Client::connect(state).await? {
			Some(client) => Ok(Self::Running(client)),
			None => Ok(Self::Own(Link::start(state, net.into_config()?, Mode::Dial).await?)),
		}
	}

	async fn pair(&mut self, url: &KnowUrl) -> Result<Peer> {
		match self {
			Self::Running(client) => client.call(control::op::PAIR, control::PairParams { url: url.to_string() }).await,
			Self::Own(link) => Ok(link.pair(url).await?),
		}
	}

	async fn ping(&mut self, peer: EndpointId) -> Result<PingReport> {
		match self {
			Self::Running(client) => client.call(control::op::PING, control::PingParams { peer }).await,
			Self::Own(link) => Ok(link.ping(peer).await?),
		}
	}

	async fn close(self) {
		if let Self::Own(link) = self {
			link.shutdown().await;
		}
	}
}

async fn invite(state: &StateDir, uses: u32, expires: &str) -> Result<()> {
	let ttl = match expires {
		"never" => None,
		text => Some(parse_duration(text)?),
	};
	if ttl.is_some_and(|ttl| ttl.is_zero()) {
		bail!("an invite that expires at once cannot be used; give it some time, like 30m");
	}
	let instance = state.secret_key()?.public();
	let (token, invite) = state
		.invites()
		.create(uses, ttl, OffsetDateTime::now_utc().replace_nanosecond(0)?)?;
	let mut url = KnowUrl {
		invite: Some(token.as_str().to_owned()),
		..KnowUrl::instance(instance)
	};

	match Client::connect(state).await? {
		Some(mut client) => {
			let status: DaemonStatus = client.call(control::op::STATUS, ()).await?;
			url.hints.extend(status.link.hint().map(|hint| hint.to_string()));
		}
		None => eprintln!("note: know-link is not running here; start `know-link run` before the invite is used"),
	}
	println!("{url}");

	let uses = if invite.uses == 1 {
		"one use".to_owned()
	} else {
		format!("{} uses", invite.uses)
	};
	match invite.expires_at {
		Some(at) => eprintln!("valid for {uses}, until {}", at.format(&Rfc3339)?),
		None => eprintln!("valid for {uses}, with no expiry"),
	}
	Ok(())
}

async fn pair(state: &StateDir, url: &str, net: NetArgs) -> Result<()> {
	let url: KnowUrl = url.parse()?;
	pairing_token(&url, state.secret_key()?.public())?;
	let mut via = Via::open(state, net).await?;
	let paired = via.pair(&url).await;
	via.close().await;
	let peer = paired?;
	println!("paired with {} ({})", peer.name, peer.id);
	Ok(())
}

fn peers(state: &StateDir, json: bool) -> Result<()> {
	let peers = state.peers().list()?;
	if json {
		println!("{}", serde_json::to_string_pretty(&peers)?);
		return Ok(());
	}
	if peers.is_empty() {
		eprintln!("no peers yet; `know-link invite` here and `know-link pair <url>` on the other instance");
		return Ok(());
	}
	let width = peers.iter().map(|peer| peer.name.chars().count()).max().unwrap_or(0).max(4);
	println!("{:<64}  {:<width$}  ACCEPTED", "ID", "NAME");
	for peer in peers {
		println!("{:<64}  {:<width$}  {}", peer.id, peer.name, peer.accepted_at.format(&Rfc3339)?);
	}
	Ok(())
}

async fn unpair(state: &StateDir, needle: &str) -> Result<()> {
	let store = state.peers();
	let peer = store.find(needle)?;
	store.remove(peer.id)?;
	if let Some(mut client) = Client::connect(state).await? {
		client.call::<Value>(control::op::PEERS_CHANGED, ()).await?;
	}
	println!("removed {} ({})", peer.name, peer.id);
	Ok(())
}

async fn ping(state: &StateDir, needle: &str, count: u32, net: NetArgs) -> Result<()> {
	let peer = state.peers().find(needle)?;
	let mut via = Via::open(state, net).await?;
	println!("PING {} ({})", peer.name, peer.id);

	let mut reports: Vec<PingReport> = Vec::new();
	let mut failure = None;
	for seq in 1..=count.max(1) {
		if seq > 1 {
			tokio::time::sleep(PING_INTERVAL).await;
		}
		match via.ping(peer.id).await {
			Ok(report) => {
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
	via.close().await;

	if let Some(last) = reports.last() {
		let times = reports.iter().map(|report| report.rtt_us);
		let (min, max) = (times.clone().min().unwrap_or(0), times.clone().max().unwrap_or(0));
		let avg = times.sum::<u64>() / reports.len() as u64;
		let name = if last.name.is_empty() { &peer.name } else { &last.name };
		let [min, avg, max] = [min, avg, max].map(|micros| format!("{:.1}", micros as f64 / 1000.0));
		println!("--- {name}: {} answered, min/avg/max {min}/{avg}/{max} ms", reports.len());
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
	let Some(mut client) = Client::connect(state).await? else {
		bail!(
			"know-link is not running for {}; start it with `know-link run`",
			state.root().display()
		);
	};
	let status: DaemonStatus = client.call(control::op::STATUS, ()).await?;
	if json {
		println!("{}", serde_json::to_string_pretty(&status)?);
		return Ok(());
	}
	let peers = state.peers().list()?;
	let addrs: Vec<String> = status.link.addrs.iter().map(ToString::to_string).collect();
	println!("id:     {}", status.link.id);
	println!("name:   {}", status.link.name);
	println!("pid:    {}", status.pid);
	println!("relay:  {}", status.link.relay.as_deref().unwrap_or("none"));
	println!("addrs:  {}", if addrs.is_empty() { "none".to_owned() } else { addrs.join(", ") });
	match &status.knowd {
		Some(knowd) => println!("knowd:  {} {}", knowd.url, knowd.state),
		None => println!("knowd:  not used"),
	}
	println!("peers:  {} accepted, {} connected", peers.len(), status.link.connected.len());
	for peer in peers.iter().filter(|peer| status.link.connected.contains(&peer.id)) {
		println!("        {} ({})", peer.name, peer.id.fmt_short());
	}
	Ok(())
}
