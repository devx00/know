//! Invites: tokens that let another instance pair with this one.
//!
//! The token is a random secret carried in a `know://` URL. Only its hash is stored, so the
//! state directory holds nothing that could be presented as an invite.

use std::time::Duration;

use anyhow::{Result, bail};
use data_encoding::{BASE32_NOPAD, HEXLOWER};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use crate::state::{JsonFile, StateDir};

const INVITES_FILE: &str = "invites.json";
const TOKEN_BYTES: usize = 20;
const TOKEN_CHARS: usize = 32;
/// How long a spent or expired invite is remembered, so that presenting it again is told why
/// it fails rather than that it never existed.
const RETENTION: time::Duration = time::Duration::days(30);

/// The secret half of an invite.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
	pub fn generate() -> Self {
		let bytes: [u8; TOKEN_BYTES] = rand::random();
		Self(BASE32_NOPAD.encode(&bytes).to_ascii_lowercase())
	}

	/// `None` unless `text` has the shape of a token.
	pub fn parse(text: &str) -> Option<Self> {
		let lowered = text.to_ascii_lowercase();
		let well_formed = lowered.len() == TOKEN_CHARS && lowered.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'));
		well_formed.then_some(Self(lowered))
	}

	pub fn as_str(&self) -> &str {
		&self.0
	}

	fn hash(&self) -> String {
		HEXLOWER.encode(&Sha256::digest(self.0.as_bytes()))
	}
}

impl std::fmt::Debug for Token {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str("Token(..)")
	}
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Invite {
	/// SHA-256 of the token, hex.
	pub hash: String,
	#[serde(with = "time::serde::rfc3339")]
	pub created_at: OffsetDateTime,
	#[serde(default, skip_serializing_if = "Option::is_none", with = "time::serde::rfc3339::option")]
	pub expires_at: Option<OffsetDateTime>,
	/// How many pairings the invite allows in all.
	pub uses: u32,
	pub used: u32,
	#[serde(default, skip_serializing_if = "Option::is_none", with = "time::serde::rfc3339::option")]
	pub last_used_at: Option<OffsetDateTime>,
}

impl Invite {
	fn is_expired(&self, now: OffsetDateTime) -> bool {
		self.expires_at.is_some_and(|at| at <= now)
	}

	fn is_used_up(&self) -> bool {
		self.used >= self.uses
	}

	/// When the invite stopped being usable, if it has.
	fn dead_since(&self, now: OffsetDateTime) -> Option<OffsetDateTime> {
		let expired = self.expires_at.filter(|at| *at <= now);
		let used_up = if self.is_used_up() {
			self.last_used_at.or(Some(self.created_at))
		} else {
			None
		};
		match (expired, used_up) {
			(Some(a), Some(b)) => Some(a.min(b)),
			(a, b) => a.or(b),
		}
	}
}

/// Why a presented token does not pair.
#[derive(Debug, thiserror::Error)]
pub enum RedeemError {
	#[error("this invite is not recognised")]
	Unknown,
	#[error("this invite has expired")]
	Expired,
	#[error("this invite has already been used")]
	UsedUp,
	#[error("the invite could not be checked: {0:#}")]
	Store(#[from] anyhow::Error),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct InvitesFile {
	invites: Vec<Invite>,
}

impl InvitesFile {
	fn forget_long_dead(&mut self, now: OffsetDateTime) {
		self.invites
			.retain(|invite| invite.dead_since(now).is_none_or(|since| now - since < RETENTION));
	}
}

#[derive(Debug)]
pub struct InviteStore {
	file: JsonFile<InvitesFile>,
}

impl InviteStore {
	pub fn open(state: &StateDir) -> Self {
		Self {
			file: JsonFile::new(state.path(INVITES_FILE)),
		}
	}

	/// Issues an invite good for `uses` pairings, for `ttl` from `now` or without limit.
	pub fn create(&self, uses: u32, ttl: Option<Duration>, now: OffsetDateTime) -> Result<(Token, Invite)> {
		if uses == 0 {
			bail!("an invite needs at least one use");
		}
		let expires_at = match ttl {
			Some(ttl) => Some(
				time::Duration::try_from(ttl)
					.ok()
					.and_then(|ttl| now.checked_add(ttl))
					.ok_or_else(|| anyhow::anyhow!("that expiry is too far away; use `never`"))?,
			),
			None => None,
		};
		let token = Token::generate();
		let invite = Invite {
			hash: token.hash(),
			created_at: now,
			expires_at,
			uses,
			used: 0,
			last_used_at: None,
		};
		self.file.update(|file| {
			file.forget_long_dead(now);
			file.invites.push(invite.clone());
			Ok(())
		})?;
		Ok((token, invite))
	}

	/// Spends one use of the invite `token` names.
	pub fn redeem(&self, token: &str, now: OffsetDateTime) -> Result<Invite, RedeemError> {
		let Some(token) = Token::parse(token) else {
			return Err(RedeemError::Unknown);
		};
		let hash = token.hash();
		self.file.update(|file| {
			file.forget_long_dead(now);
			let Some(invite) = file.invites.iter_mut().find(|invite| invite.hash == hash) else {
				return Ok(Err(RedeemError::Unknown));
			};
			if invite.is_expired(now) {
				return Ok(Err(RedeemError::Expired));
			}
			if invite.is_used_up() {
				return Ok(Err(RedeemError::UsedUp));
			}
			invite.used += 1;
			invite.last_used_at = Some(now);
			Ok(Ok(invite.clone()))
		})?
	}

	pub fn list(&self) -> Result<Vec<Invite>> {
		Ok(self.file.read()?.invites)
	}
}

/// Parses `90s`, `15m`, `24h`, `7d`, `2w`, or several in a row (`1h30m`).
pub fn parse_duration(text: &str) -> Result<Duration> {
	let invalid = || anyhow::anyhow!("`{text}` is not a duration; write a number and a unit, like 30m, 24h or 7d");
	let mut total = Duration::ZERO;
	let mut rest = text.trim();
	if rest.is_empty() {
		return Err(invalid());
	}
	while !rest.is_empty() {
		let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
		let mut after = rest[digits..].chars();
		let unit = match after.next().ok_or_else(invalid)? {
			's' => 1,
			'm' => 60,
			'h' => 3600,
			'd' => 86_400,
			'w' => 604_800,
			_ => return Err(invalid()),
		};
		let count: u64 = rest[..digits].parse().map_err(|_| invalid())?;
		let seconds = count.checked_mul(unit).ok_or_else(invalid)?;
		total = total.checked_add(Duration::from_secs(seconds)).ok_or_else(invalid)?;
		rest = after.as_str();
	}
	Ok(total)
}

#[cfg(test)]
mod tests {
	use super::*;

	const HOUR: Duration = Duration::from_secs(3600);

	fn store() -> (tempfile::TempDir, InviteStore) {
		let dir = tempfile::tempdir().unwrap();
		let store = StateDir::open(dir.path()).unwrap().invites();
		(dir, store)
	}

	fn at(seconds: i64) -> OffsetDateTime {
		OffsetDateTime::from_unix_timestamp(1_800_000_000 + seconds).unwrap()
	}

	#[test]
	fn tokens_are_url_safe_distinct_and_case_insensitive() {
		let (a, b) = (Token::generate(), Token::generate());
		assert_ne!(a, b);
		assert_eq!(a.as_str().len(), TOKEN_CHARS);
		assert!(a.as_str().bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
		assert_eq!(Token::parse(&a.as_str().to_uppercase()), Some(a.clone()));
		assert_eq!(Token::parse(&a.as_str()[1..]), None);
		assert_eq!(Token::parse(&format!("{}!", &a.as_str()[1..])), None);
		assert_eq!(format!("{a:?}"), "Token(..)");
	}

	#[test]
	fn the_stored_record_does_not_contain_the_token() {
		let (dir, store) = store();
		let (token, invite) = store.create(1, Some(HOUR), at(0)).unwrap();
		let on_disk = std::fs::read_to_string(dir.path().join(INVITES_FILE)).unwrap();
		assert!(!on_disk.contains(token.as_str()));
		assert!(on_disk.contains(&invite.hash));
		assert_eq!(invite.expires_at, Some(at(3600)));
	}

	#[test]
	fn single_use_invite_pairs_once() {
		let (_dir, store) = store();
		let (token, _) = store.create(1, Some(HOUR), at(0)).unwrap();
		assert_eq!(store.redeem(token.as_str(), at(10)).unwrap().used, 1);
		assert!(matches!(store.redeem(token.as_str(), at(20)), Err(RedeemError::UsedUp)));
	}

	#[test]
	fn multi_use_invite_counts_down() {
		let (_dir, store) = store();
		let (token, _) = store.create(3, None, at(0)).unwrap();
		for used in 1..=3 {
			assert_eq!(store.redeem(token.as_str(), at(60)).unwrap().used, used);
		}
		assert!(matches!(store.redeem(token.as_str(), at(60)), Err(RedeemError::UsedUp)));
	}

	#[test]
	fn invite_expires_at_its_deadline() {
		let (_dir, store) = store();
		let (token, _) = store.create(5, Some(HOUR), at(0)).unwrap();
		assert!(store.redeem(token.as_str(), at(3599)).is_ok());
		assert!(matches!(store.redeem(token.as_str(), at(3600)), Err(RedeemError::Expired)));
		assert_eq!(store.list().unwrap()[0].used, 1, "a refused attempt spends nothing");
	}

	#[test]
	fn invite_without_expiry_stays_valid() {
		let (_dir, store) = store();
		let (token, invite) = store.create(1, None, at(0)).unwrap();
		assert_eq!(invite.expires_at, None);
		assert!(store.redeem(token.as_str(), at(10 * 365 * 86_400)).is_ok());
	}

	#[test]
	fn unknown_and_malformed_tokens_are_not_recognised() {
		let (_dir, store) = store();
		store.create(1, None, at(0)).unwrap();
		assert!(matches!(store.redeem(Token::generate().as_str(), at(1)), Err(RedeemError::Unknown)));
		assert!(matches!(store.redeem("", at(1)), Err(RedeemError::Unknown)));
		assert!(matches!(store.redeem("../../etc/passwd", at(1)), Err(RedeemError::Unknown)));
	}

	#[test]
	fn zero_uses_is_refused() {
		let (_dir, store) = store();
		assert!(store.create(0, None, at(0)).is_err());
		assert!(store.list().unwrap().is_empty());
	}

	#[test]
	fn dead_invites_are_forgotten_after_the_retention_period() {
		let (_dir, store) = store();
		let (spent, _) = store.create(1, None, at(0)).unwrap();
		let (expired, _) = store.create(1, Some(HOUR), at(0)).unwrap();
		let (open, _) = store.create(1, None, at(0)).unwrap();
		store.redeem(spent.as_str(), at(100)).unwrap();

		let later = at(100) + RETENTION - time::Duration::seconds(1);
		assert!(matches!(store.redeem(spent.as_str(), later), Err(RedeemError::UsedUp)));
		assert!(matches!(store.redeem(expired.as_str(), later), Err(RedeemError::Expired)));

		let much_later = at(3600) + RETENTION;
		assert!(matches!(store.redeem(spent.as_str(), much_later), Err(RedeemError::Unknown)));
		assert!(matches!(store.redeem(expired.as_str(), much_later), Err(RedeemError::Unknown)));
		assert!(store.redeem(open.as_str(), much_later).is_ok());
	}

	#[test]
	fn durations() {
		assert_eq!(parse_duration("90s").unwrap(), Duration::from_secs(90));
		assert_eq!(parse_duration("15m").unwrap(), Duration::from_secs(900));
		assert_eq!(parse_duration("24h").unwrap(), Duration::from_secs(86_400));
		assert_eq!(parse_duration("7d").unwrap(), Duration::from_secs(604_800));
		assert_eq!(parse_duration("2w").unwrap(), Duration::from_secs(1_209_600));
		assert_eq!(parse_duration("1h30m").unwrap(), Duration::from_secs(5400));
		for bad in [
			"",
			"h",
			"10",
			"10x",
			"-5m",
			"1.5h",
			"5 m",
			"99999999999999999999d",
			"18446744073709551615w",
		] {
			assert!(parse_duration(bad).is_err(), "{bad}");
		}
	}
}
