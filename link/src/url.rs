//! `know://` URLs: the address of an instance or of a principal on it, optionally with an invite.
//!
//! ```text
//! know://<instance id>/<principal uuid>?name=<handle>&hint=<host:port>&invite=<token>
//! ```

use std::{fmt, str::FromStr};

use iroh::EndpointId;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use url::Url;

const SCHEME: &str = "know";

/// Left readable in a query value: everything a host, a port, a handle or a token is made of.
const QUERY_VALUE: &AsciiSet = &NON_ALPHANUMERIC
	.remove(b'-')
	.remove(b'.')
	.remove(b'_')
	.remove(b'~')
	.remove(b':')
	.remove(b'[')
	.remove(b']')
	.remove(b'/')
	.remove(b'@');

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowUrl {
	pub instance: EndpointId,
	/// The principal addressed, when the URL names one.
	pub principal: Option<String>,
	/// The principal's handle when the URL was made; a label, not an identity.
	pub name: Option<String>,
	/// Addresses (`host:port`) to try before looking the instance up by its id.
	pub hints: Vec<String>,
	pub invite: Option<String>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum UrlError {
	#[error("not a URL: {0}")]
	Syntax(String),
	#[error("expected a know:// URL, got {0}://")]
	Scheme(String),
	#[error("the URL names no instance; expected know://<instance id>")]
	NoInstance,
	#[error("`{0}` is not an instance id")]
	InstanceId(String),
	#[error("`{0}` is not a principal id (a UUID)")]
	Principal(String),
	#[error("the hint `{0}` is not host:port")]
	Hint(String),
}

impl KnowUrl {
	pub fn instance(instance: EndpointId) -> Self {
		Self {
			instance,
			principal: None,
			name: None,
			hints: Vec::new(),
			invite: None,
		}
	}
}

impl FromStr for KnowUrl {
	type Err = UrlError;

	fn from_str(text: &str) -> Result<Self, Self::Err> {
		let url = Url::parse(text.trim()).map_err(|err| UrlError::Syntax(err.to_string()))?;
		if url.scheme() != SCHEME {
			return Err(UrlError::Scheme(url.scheme().to_owned()));
		}
		let host = url.host_str().filter(|host| !host.is_empty()).ok_or(UrlError::NoInstance)?;
		let instance = host.parse::<EndpointId>().map_err(|_| UrlError::InstanceId(host.to_owned()))?;

		let path = url.path().trim_matches('/');
		let principal = match path {
			"" => None,
			id if is_uuid(id) => Some(id.to_ascii_lowercase()),
			other => return Err(UrlError::Principal(other.to_owned())),
		};

		let mut parsed = Self {
			instance,
			principal,
			name: None,
			hints: Vec::new(),
			invite: None,
		};
		// Parameters this version does not know are left to later ones.
		for (key, value) in url.query_pairs() {
			match key.as_ref() {
				"name" => parsed.name = Some(value.into_owned()),
				"invite" => parsed.invite = Some(value.into_owned()),
				"hint" if is_host_port(&value) => parsed.hints.push(value.into_owned()),
				"hint" => return Err(UrlError::Hint(value.into_owned())),
				_ => {}
			}
		}
		Ok(parsed)
	}
}

impl fmt::Display for KnowUrl {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "{SCHEME}://{}", self.instance)?;
		if let Some(principal) = &self.principal {
			write!(f, "/{principal}")?;
		}
		let name = self.name.iter().map(|value| ("name", value));
		let hints = self.hints.iter().map(|value| ("hint", value));
		let invite = self.invite.iter().map(|value| ("invite", value));
		for (index, (key, value)) in name.chain(hints).chain(invite).enumerate() {
			let separator = if index == 0 { '?' } else { '&' };
			write!(f, "{separator}{key}={}", utf8_percent_encode(value, QUERY_VALUE))?;
		}
		Ok(())
	}
}

fn is_uuid(text: &str) -> bool {
	let groups: Vec<&str> = text.split('-').collect();
	groups.len() == 5
		&& groups
			.iter()
			.zip([8, 4, 4, 4, 12])
			.all(|(group, len)| group.len() == len && group.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn is_host_port(text: &str) -> bool {
	let Some((host, port)) = text.rsplit_once(':') else {
		return false;
	};
	let bracketed = host.starts_with('[') && host.ends_with(']') && host.len() > 2;
	let plain = !host.is_empty() && !host.contains([':', '[', ']', '/', ' ']);
	(bracketed || plain) && port.parse::<u16>().is_ok_and(|port| port != 0)
}

#[cfg(test)]
mod tests {
	use iroh::SecretKey;

	use super::*;

	const PRINCIPAL: &str = "0b7c9a52-3f1e-4c7a-9d2b-5e6f7a8b9c0d";

	fn id() -> EndpointId {
		SecretKey::generate().public()
	}

	#[test]
	fn pairing_url_round_trips() {
		let url = KnowUrl {
			invite: Some("mfrggzdfmztwq2lknnwg23tpobyxe43u".into()),
			..KnowUrl::instance(id())
		};
		let text = url.to_string();
		assert_eq!(text, format!("know://{}?invite=mfrggzdfmztwq2lknnwg23tpobyxe43u", url.instance));
		assert_eq!(text.parse::<KnowUrl>().unwrap(), url);
	}

	#[test]
	fn hints_stay_readable_and_round_trip() {
		let url = KnowUrl {
			hints: vec!["192.168.1.20:51820".into(), "[fd00::2]:51820".into(), "studio.local:51820".into()],
			invite: Some("t".into()),
			..KnowUrl::instance(id())
		};
		let text = url.to_string();
		assert!(
			text.contains("?hint=192.168.1.20:51820&hint=[fd00::2]:51820&hint=studio.local:51820&invite=t"),
			"{text}"
		);
		assert_eq!(text.parse::<KnowUrl>().unwrap(), url);
	}

	#[test]
	fn principal_url_round_trips_with_an_awkward_name() {
		let url = KnowUrl {
			principal: Some(PRINCIPAL.into()),
			name: Some("know/main & co=1#x é".into()),
			..KnowUrl::instance(id())
		};
		let text = url.to_string();
		assert!(
			text.starts_with(&format!("know://{}/{PRINCIPAL}?name=know/main%20%26%20co%3D1%23x%20", url.instance)),
			"{text}"
		);
		assert_eq!(text.parse::<KnowUrl>().unwrap(), url);
	}

	#[test]
	fn bare_address_and_unknown_parameters() {
		let instance = id();
		assert_eq!(
			format!("know://{instance}").parse::<KnowUrl>().unwrap(),
			KnowUrl::instance(instance)
		);
		assert_eq!(
			format!("  know://{instance}/?later=1\n").parse::<KnowUrl>().unwrap(),
			KnowUrl::instance(instance)
		);
	}

	#[test]
	fn malformed_urls_say_what_is_wrong() {
		let instance = id();
		assert!(matches!("https://example.org".parse::<KnowUrl>(), Err(UrlError::Scheme(_))));
		assert!(matches!("know".parse::<KnowUrl>(), Err(UrlError::Syntax(_))));
		assert!(matches!("know://abcdef?invite=t".parse::<KnowUrl>(), Err(UrlError::InstanceId(_))));
		assert!(matches!("know:///?invite=t".parse::<KnowUrl>(), Err(UrlError::NoInstance)));
		assert!(matches!(
			format!("know://{instance}/main").parse::<KnowUrl>(),
			Err(UrlError::Principal(_))
		));
		for hint in ["192.168.1.20", "host:0", "host:99999", ":4000", "fd00::2:4000", "a b:1"] {
			let text = format!("know://{instance}?hint={hint}");
			assert!(matches!(text.parse::<KnowUrl>(), Err(UrlError::Hint(_))), "{hint}");
		}
	}
}
