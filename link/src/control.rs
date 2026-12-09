//! The control socket: how one-shot commands reach the running endpoint.
//!
//! An instance has one key, and two endpoints with one key would take each other's place at the
//! relay. So while `know-link run` is up, `pair`, `ping` and `status` are carried out by it,
//! asked over a Unix socket in the state directory with the same frames the link uses.

use std::io;

use anyhow::{Context, Result};
use iroh::EndpointId;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::net::UnixStream;

use crate::{
	frame::{Frame, Request, read_frame, write_frame},
	knowd::KnowdState,
	node::Status,
	state::StateDir,
};

pub const SOCKET_FILE: &str = "control.sock";
/// Control frames are small; the socket is local but still not trusted with more.
pub const MAX_CONTROL_FRAME: usize = 1024 * 1024;

pub mod op {
	pub const STATUS: &str = "status";
	pub const PAIR: &str = "pair";
	pub const PING: &str = "ping";
	/// The peer records were changed by another process.
	pub const PEERS_CHANGED: &str = "peers.changed";
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonStatus {
	pub pid: u32,
	#[serde(flatten)]
	pub link: Status,
	/// Absent when the endpoint runs without `knowd`.
	pub knowd: Option<KnowdStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowdStatus {
	pub url: String,
	#[serde(flatten)]
	pub state: KnowdState,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PairParams {
	pub url: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PingParams {
	pub peer: EndpointId,
}

#[derive(Debug)]
pub struct Client {
	stream: UnixStream,
	next_id: u64,
}

impl Client {
	/// Connects to the endpoint running for `state`; `None` when there is none.
	pub async fn connect(state: &StateDir) -> Result<Option<Self>> {
		let path = state.path(SOCKET_FILE);
		match UnixStream::connect(&path).await {
			Ok(stream) => Ok(Some(Self { stream, next_id: 1 })),
			// A socket file nobody listens on is what a killed endpoint leaves behind.
			Err(err) if matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => Ok(None),
			Err(err) => Err(err).with_context(|| format!("cannot connect to the running know-link at {}", path.display())),
		}
	}

	/// Asks the running endpoint to do `op`. A refusal comes back as the
	/// [`ErrorBody`](crate::frame::ErrorBody) it answered with.
	pub async fn call<T: DeserializeOwned>(&mut self, op: &str, params: impl Serialize) -> Result<T> {
		let id = self.next_id;
		self.next_id += 1;
		let frame = Frame::Request {
			id,
			req: Request::new(op, params)?,
		};
		write_frame(&mut self.stream, &frame)
			.await
			.context("the running know-link stopped listening")?;
		let answer = read_frame(&mut self.stream, MAX_CONTROL_FRAME)
			.await
			.context("the running know-link did not answer")?
			.context("the running know-link closed the connection; it may be shutting down")?;
		match answer {
			Frame::Response { id: answered, result } if answered == id => {
				serde_json::from_value(result?).context("the running know-link sent an answer this version cannot read")
			}
			_ => anyhow::bail!("the running know-link sent something other than the answer"),
		}
	}
}
