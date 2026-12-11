//! Framing shared by the link protocol and the local control socket.
//!
//! A frame is a 4-byte big-endian length followed by that many bytes of JSON. The JSON has the
//! shapes of the knowd wire protocol, so that later phases can carry its requests and pushes
//! between instances unchanged:
//!
//! ```text
//! { "id": 7, "req": { "op": "link.ping", ... } }        request
//! { "id": 7, "ok": true, "result": ... }                response
//! { "id": 7, "ok": false, "error": "...", "code": "..." }
//! { "push": "<kind>", ... }                             one-way message
//! ```
//!
//! `code` is an addition: a stable word for the kind of failure, for the caller to act on.

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Largest frame accepted from a peer.
pub const MAX_FRAME: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
	Request { id: u64, req: Request },
	Response { id: u64, result: Result<Value, ErrorBody> },
	Push(Push),
}

/// A request body: an object whose `op` names the operation.
#[derive(Debug, Clone, PartialEq)]
pub struct Request(Map<String, Value>);

/// A one-way message: an object whose `push` names its kind.
#[derive(Debug, Clone, PartialEq)]
pub struct Push(Map<String, Value>);

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{message}")]
pub struct ErrorBody {
	pub code: Option<String>,
	pub message: String,
	/// What the refusing party attached to its code, carried through unread: `outdated` sends the
	/// two protocol versions this way. A frame without it has `None`.
	pub detail: Option<Value>,
}

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
	#[error(transparent)]
	Io(#[from] std::io::Error),
	#[error("the stream ended in the middle of a frame")]
	Truncated,
	#[error("a frame of {len} bytes exceeds the limit of {max}")]
	TooLarge { len: usize, max: usize },
	#[error("a frame is not valid JSON: {0}")]
	Json(#[from] serde_json::Error),
	#[error("malformed frame: {0}")]
	Malformed(&'static str),
}

impl Request {
	/// `params` must serialise to an object, or to null for an operation without parameters.
	pub fn new(op: &str, params: impl Serialize) -> Result<Self, FrameError> {
		let mut body = match serde_json::to_value(params)? {
			Value::Object(body) => body,
			Value::Null => Map::new(),
			_ => return Err(FrameError::Malformed("request parameters must be an object")),
		};
		body.insert("op".to_owned(), Value::String(op.to_owned()));
		Ok(Self(body))
	}

	/// A request carried for someone else: any object with an `op`, taken as it is.
	pub fn from_value(value: Value) -> Result<Self, FrameError> {
		match value {
			Value::Object(req) if req.get("op").is_some_and(Value::is_string) => Ok(Self(req)),
			_ => Err(FrameError::Malformed("a request must be an object with an op")),
		}
	}

	pub fn into_value(self) -> Value {
		Value::Object(self.0)
	}

	pub fn op(&self) -> &str {
		self.0.get("op").and_then(Value::as_str).unwrap_or_default()
	}

	/// The request's parameters as `T`; `op` is ignored unless `T` asks for it.
	pub fn params<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
		serde_json::from_value(Value::Object(self.0.clone()))
	}
}

impl Push {
	pub fn new(kind: &str, body: impl Serialize) -> Result<Self, FrameError> {
		let mut body = match serde_json::to_value(body)? {
			Value::Object(body) => body,
			Value::Null => Map::new(),
			_ => return Err(FrameError::Malformed("a push body must be an object")),
		};
		body.insert("push".to_owned(), Value::String(kind.to_owned()));
		Ok(Self(body))
	}

	pub fn kind(&self) -> &str {
		self.0.get("push").and_then(Value::as_str).unwrap_or_default()
	}

	pub fn body<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
		serde_json::from_value(Value::Object(self.0.clone()))
	}

	pub fn into_value(self) -> Value {
		Value::Object(self.0)
	}
}

impl ErrorBody {
	pub fn new(code: &str, message: impl Into<String>) -> Self {
		Self {
			code: Some(code.to_owned()),
			message: message.into(),
			detail: None,
		}
	}

	pub fn is(&self, code: &str) -> bool {
		self.code.as_deref() == Some(code)
	}
}

/// A response without its id: `{ ok: true, result }` or `{ ok: false, error, code?, detail? }`.
pub fn response_value(result: &Result<Value, ErrorBody>) -> Value {
	match result {
		Ok(result) => json!({ "ok": true, "result": result }),
		Err(error) => {
			let mut response = json!({ "ok": false, "error": error.message });
			if let Some(code) = &error.code {
				response["code"] = Value::String(code.clone());
			}
			if let Some(detail) = &error.detail {
				response["detail"] = detail.clone();
			}
			response
		}
	}
}

impl Frame {
	pub fn to_value(&self) -> Value {
		match self {
			Self::Request { id, req } => json!({ "id": id, "req": req.0 }),
			Self::Response { id, result } => {
				let mut frame = response_value(result);
				frame["id"] = Value::from(*id);
				frame
			}
			Self::Push(push) => Value::Object(push.0.clone()),
		}
	}

	pub fn from_value(value: Value) -> Result<Self, FrameError> {
		let Value::Object(mut frame) = value else {
			return Err(FrameError::Malformed("a frame must be a JSON object"));
		};
		if frame.get("push").is_some_and(Value::is_string) {
			return Ok(Self::Push(Push(frame)));
		}
		let id = frame
			.get("id")
			.and_then(Value::as_u64)
			.ok_or(FrameError::Malformed("a frame needs a numeric id, or a push kind"))?;
		if let Some(req) = frame.remove("req") {
			return Request::from_value(req).map(|req| Self::Request { id, req });
		}
		match frame.get("ok").and_then(Value::as_bool) {
			Some(true) => Ok(Self::Response {
				id,
				result: Ok(frame.remove("result").unwrap_or(Value::Null)),
			}),
			Some(false) => {
				let message = match frame.remove("error") {
					Some(Value::String(message)) => message,
					_ => return Err(FrameError::Malformed("a failed response needs an error message")),
				};
				let code = frame.get("code").and_then(Value::as_str).map(str::to_owned);
				let detail = frame.remove("detail");
				Ok(Self::Response {
					id,
					result: Err(ErrorBody { code, message, detail }),
				})
			}
			None => Err(FrameError::Malformed("a frame must be a request, a response or a push")),
		}
	}
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &Frame) -> Result<(), FrameError> {
	let body = serde_json::to_vec(&frame.to_value())?;
	let len = u32::try_from(body.len()).map_err(|_| FrameError::TooLarge {
		len: body.len(),
		max: u32::MAX as usize,
	})?;
	let mut bytes = Vec::with_capacity(4 + body.len());
	bytes.extend_from_slice(&len.to_be_bytes());
	bytes.extend_from_slice(&body);
	writer.write_all(&bytes).await?;
	writer.flush().await?;
	Ok(())
}

/// Reads one frame, or `None` when the stream ended cleanly before another began. A frame
/// longer than `max` is refused before any of its body is read.
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R, max: usize) -> Result<Option<Frame>, FrameError> {
	let mut prefix = [0u8; 4];
	let mut filled = 0;
	while filled < prefix.len() {
		match reader.read(&mut prefix[filled..]).await? {
			0 if filled == 0 => return Ok(None),
			0 => return Err(FrameError::Truncated),
			n => filled += n,
		}
	}
	let len = u32::from_be_bytes(prefix) as usize;
	if len > max {
		return Err(FrameError::TooLarge { len, max });
	}
	let mut body = vec![0u8; len];
	reader.read_exact(&mut body).await.map_err(|err| match err.kind() {
		std::io::ErrorKind::UnexpectedEof => FrameError::Truncated,
		_ => FrameError::Io(err),
	})?;
	Frame::from_value(serde_json::from_slice(&body)?).map(Some)
}

#[cfg(test)]
mod tests {
	use serde::Deserialize;

	use super::*;

	async fn round_trip(frame: Frame) -> Frame {
		let mut wire = Vec::new();
		write_frame(&mut wire, &frame).await.unwrap();
		assert_eq!(u32::from_be_bytes(wire[..4].try_into().unwrap()) as usize, wire.len() - 4);
		let mut reader = wire.as_slice();
		let read = read_frame(&mut reader, MAX_FRAME).await.unwrap().unwrap();
		assert!(read_frame(&mut reader, MAX_FRAME).await.unwrap().is_none());
		read
	}

	#[derive(Debug, PartialEq, Serialize, Deserialize)]
	struct Greeting {
		name: String,
	}

	#[tokio::test]
	async fn every_frame_kind_round_trips() {
		let frames = [
			Frame::Request {
				id: 1,
				req: Request::new("link.ping", ()).unwrap(),
			},
			Frame::Request {
				id: u64::from(u32::MAX) + 1,
				req: Request::new("x", json!({ "id": "inner", "n": 1 })).unwrap(),
			},
			Frame::Response {
				id: 2,
				result: Ok(json!({ "name": "laptop" })),
			},
			Frame::Response {
				id: 3,
				result: Ok(Value::Null),
			},
			Frame::Response {
				id: 4,
				result: Err(ErrorBody::new("not_accepted", "no")),
			},
			Frame::Response {
				id: 5,
				result: Err(ErrorBody {
					code: None,
					message: "plain".into(),
					detail: None,
				}),
			},
			Frame::Push(Push::new("message", json!({ "channel": "c", "text": "héllo" })).unwrap()),
		];
		for frame in frames {
			assert_eq!(round_trip(frame.clone()).await, frame);
		}
	}

	#[test]
	fn wire_shapes_match_the_knowd_protocol() {
		let request = Frame::Request {
			id: 7,
			req: Request::new("link.ping", json!({ "n": 1 })).unwrap(),
		};
		assert_eq!(request.to_value(), json!({ "id": 7, "req": { "op": "link.ping", "n": 1 } }));
		let ok = Frame::Response {
			id: 7,
			result: Ok(json!([1])),
		};
		assert_eq!(ok.to_value(), json!({ "id": 7, "ok": true, "result": [1] }));
		let failed = Frame::Response {
			id: 7,
			result: Err(ErrorBody {
				code: None,
				message: "send hello first".into(),
				detail: None,
			}),
		};
		assert_eq!(failed.to_value(), json!({ "id": 7, "ok": false, "error": "send hello first" }));
		// A refusal that carries detail keeps it, so that `outdated` reaches the other instance whole.
		let outdated = Frame::Response {
			id: 8,
			result: Err(ErrorBody {
				code: Some("outdated".into()),
				message: "update Know on desk".into(),
				detail: Some(json!({ "protocol": 3, "min": 2, "saw": 1 })),
			}),
		};
		assert_eq!(
			outdated.to_value(),
			json!({ "id": 8, "ok": false, "error": "update Know on desk", "code": "outdated", "detail": { "protocol": 3, "min": 2, "saw": 1 } })
		);
		assert_eq!(Frame::from_value(outdated.to_value()).unwrap(), outdated);
		let push = Frame::Push(Push::new("event", json!({ "sub": "s" })).unwrap());
		assert_eq!(push.to_value(), json!({ "push": "event", "sub": "s" }));
	}

	#[test]
	fn a_request_keeps_its_own_id_field_apart_from_the_frame_id() {
		let frame = Frame::from_value(json!({ "id": 9, "req": { "op": "sub.delete", "id": "s1" } })).unwrap();
		let Frame::Request { id, req } = frame else {
			panic!("not a request")
		};
		assert_eq!(id, 9);
		assert_eq!(req.op(), "sub.delete");
		assert_eq!(req.params::<Value>().unwrap()["id"], "s1");
	}

	#[test]
	fn typed_parameters_and_bodies() {
		let req = Request::new("link.pair", Greeting { name: "laptop".into() }).unwrap();
		assert_eq!(req.op(), "link.pair");
		assert_eq!(req.params::<Greeting>().unwrap(), Greeting { name: "laptop".into() });
		assert!(Request::new("x", 5).is_err());

		let push = Push::new("note", Greeting { name: "n".into() }).unwrap();
		assert_eq!(push.kind(), "note");
		assert_eq!(push.body::<Greeting>().unwrap().name, "n");
		assert!(Push::new("x", [1]).is_err());
	}

	#[test]
	fn malformed_frames_are_refused() {
		for bad in [
			json!([1]),
			json!({}),
			json!({ "id": 1 }),
			json!({ "id": "1", "req": { "op": "x" } }),
			json!({ "id": -1, "req": { "op": "x" } }),
			json!({ "id": 1, "req": { "noop": true } }),
			json!({ "id": 1, "req": "x" }),
			json!({ "id": 1, "ok": false }),
			json!({ "id": 1, "ok": "yes" }),
			json!({ "push": 5 }),
		] {
			assert!(matches!(Frame::from_value(bad.clone()), Err(FrameError::Malformed(_))), "{bad}");
		}
	}

	#[tokio::test]
	async fn oversized_frame_is_refused_before_its_body_is_read() {
		let mut wire = Vec::new();
		wire.extend_from_slice(&1_000_000u32.to_be_bytes());
		let mut reader = wire.as_slice();
		assert!(matches!(
			read_frame(&mut reader, 1024).await,
			Err(FrameError::TooLarge { len: 1_000_000, max: 1024 })
		));
	}

	#[tokio::test]
	async fn truncated_and_invalid_input() {
		let mut wire = Vec::new();
		write_frame(
			&mut wire,
			&Frame::Response {
				id: 1,
				result: Ok(json!("x")),
			},
		)
		.await
		.unwrap();

		for cut in [2, 4, wire.len() - 1] {
			let mut reader = &wire[..cut];
			assert!(
				matches!(read_frame(&mut reader, MAX_FRAME).await, Err(FrameError::Truncated)),
				"cut at {cut}"
			);
		}

		let mut garbage = 3u32.to_be_bytes().to_vec();
		garbage.extend_from_slice(b"{{{");
		assert!(matches!(
			read_frame(&mut garbage.as_slice(), MAX_FRAME).await,
			Err(FrameError::Json(_))
		));
	}

	#[tokio::test]
	async fn frames_split_across_reads_are_reassembled() {
		let frame = Frame::Request {
			id: 1,
			req: Request::new("link.ping", ()).unwrap(),
		};
		let (mut near, mut far) = tokio::io::duplex(8);
		let writer = {
			let frame = frame.clone();
			tokio::spawn(async move {
				for _ in 0..3 {
					write_frame(&mut near, &frame).await.unwrap();
				}
			})
		};
		for _ in 0..3 {
			assert_eq!(read_frame(&mut far, MAX_FRAME).await.unwrap().unwrap(), frame);
		}
		writer.await.unwrap();
		assert!(read_frame(&mut far, MAX_FRAME).await.unwrap().is_none());
	}
}
