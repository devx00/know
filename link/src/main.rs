use std::{io::IsTerminal, net::SocketAddr, path::PathBuf, process::ExitCode, time::Duration};

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand, ValueEnum};
use iroh::RelayUrl;
use know_link::{
	control::{self, Client, DaemonStatus},
	daemon, knowd,
	net::{Bind, DEFAULT_PORT, NetConfig, Relays},
	node::{PathKind, PathReport, PingReport},
	state::{HOME_ENV, StateDir},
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
/// An instance is identified by its public key and reached directly where the network allows
/// it, through a relay where it does not. `know-link run` is the endpoint. It carries what
/// knowd and the knowd of another instance say to each other; who is a peer, invites and what
/// a peer may do are knowd's (see `know`).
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
	/// Relay to use instead of the public ones; repeat for several
	#[arg(long, value_name = "URL")]
	relay: Vec<RelayUrl>,
	/// Use no relay: only directly reachable addresses
	#[arg(long, conflicts_with = "relay")]
	no_relay: bool,
	/// Do not publish this instance's relay, or look others up, by instance id
	#[arg(long)]
	no_lookup: bool,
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
		let relays = if self.no_relay {
			Relays::Disabled
		} else if self.relay.is_empty() {
			Relays::Default
		} else {
			Relays::Custom(self.relay)
		};
		let bind = if self.bind.is_empty() {
			Bind::Preferred(DEFAULT_PORT)
		} else {
			Bind::Exactly(self.bind)
		};
		Ok(NetConfig {
			relays,
			lookup: !self.no_lookup,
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
			println!("{}", state.name()?);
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
	println!("id:     {}", link.id);
	println!("name:   {}", link.name);
	println!("pid:    {}", status.pid);
	println!("relay:  {}", list(&link.relays));
	println!("hints:  {}", list(&link.hints));
	println!("knowd:  {} {}", status.knowd.url, status.knowd.state);
	let connected = link.peers.iter().filter(|peer| peer.connected).count();
	println!("peers:  {} listed by knowd, {connected} connected", link.peers.len());
	for peer in &link.peers {
		let connected = if peer.connected { "  connected" } else { "" };
		println!("        {} ({}){connected}", peer.name, peer.id.fmt_short());
	}
	Ok(())
}
