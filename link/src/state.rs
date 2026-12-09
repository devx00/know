//! The state directory: the instance key, the secret shared with `knowd`, the display name, and
//! the JSON files kept beside them.
//!
//! Several `know-link` processes may use one directory at once (the running endpoint and
//! one-shot commands), so every file is replaced atomically and every read-modify-write holds
//! an advisory lock.

use std::{
	fs,
	io::{self, Read, Write},
	os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
	path::{Path, PathBuf},
	sync::{Mutex, PoisonError},
	time::SystemTime,
};

use anyhow::{Context, Result, bail};
use iroh::SecretKey;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::reached::Reached;

/// Overrides the default state directory.
pub const HOME_ENV: &str = "KNOW_LINK_HOME";

const SECRET_KEY_FILE: &str = "secret.key";
/// What `knowd` is pointed at with `KNOW_LINK_SECRET_FILE`.
pub const KNOWD_SECRET_FILE: &str = "knowd.secret";
const INSTANCE_FILE: &str = "instance.json";
const MAX_NAME_CHARS: usize = 100;

#[derive(Debug, Clone)]
pub struct StateDir {
	root: PathBuf,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Instance {
	name: String,
	/// Where `name` came from. Missing in state written before the derived name was kept: a
	/// name there can only have been chosen, as nothing else wrote one.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	name_source: Option<NameSource>,
}

/// How the instance came by its display name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NameSource {
	/// Set with `know-link name <name>`.
	Chosen,
	/// Taken from the host name at first run, and kept since.
	Derived,
}

/// The instance's display name and where it came from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstanceName {
	pub name: String,
	pub source: NameSource,
}

impl StateDir {
	/// `~/.know/link`.
	pub fn default_root() -> Result<PathBuf> {
		let home = std::env::home_dir().context("cannot find your home directory; pass --home or set KNOW_LINK_HOME")?;
		Ok(home.join(".know").join("link"))
	}

	/// Opens the directory, creating it for the owner only.
	pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
		let root = root.into();
		fs::DirBuilder::new()
			.recursive(true)
			.mode(0o700)
			.create(&root)
			.with_context(|| format!("cannot create the state directory {}", root.display()))?;
		let meta = fs::metadata(&root).with_context(|| format!("cannot read the state directory {}", root.display()))?;
		if meta.permissions().mode() & 0o077 != 0 {
			fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).with_context(|| {
				format!(
					"the state directory {} is open to other users and cannot be restricted; run `chmod 700 {}`",
					root.display(),
					root.display()
				)
			})?;
		}
		Ok(Self { root })
	}

	pub fn root(&self) -> &Path {
		&self.root
	}

	pub fn path(&self, name: &str) -> PathBuf {
		self.root.join(name)
	}

	pub fn reached(&self) -> Reached {
		Reached::open(self)
	}

	/// The instance's secret key, created on first use.
	pub fn secret_key(&self) -> Result<SecretKey> {
		let path = self.path(SECRET_KEY_FILE);
		let text = private_text(&path, "the instance key", || hex(&SecretKey::generate().to_bytes()))?;
		text.parse::<SecretKey>().map_err(|err| {
			anyhow::anyhow!(
				"the instance key {} is not a valid key ({err}); restore it from a backup, or remove it to give this instance a new identity (its peers will have to pair again)",
				path.display()
			)
		})
	}

	/// The secret this endpoint proves itself to `knowd` with, created on first use: `knowd`
	/// reads the same file.
	pub fn knowd_secret(&self) -> Result<String> {
		let path = self.path(KNOWD_SECRET_FILE);
		let secret = private_text(&path, "the knowd secret", || hex(&rand::random::<[u8; 32]>()))?;
		if secret.is_empty() {
			bail!(
				"the knowd secret {} is empty; remove it and a new one is made, then restart knowd",
				path.display()
			);
		}
		Ok(secret)
	}

	/// The instance's display name. It is settled once: the first run takes it from the host
	/// name and stores it, and from then on only [`StateDir::set_name`] changes it. Other
	/// instances address this one by this name, so it must not follow the host name as that
	/// changes (a Mac is `mbp.example.com` on one network and `mbp.local` on the next).
	pub fn name(&self) -> Result<InstanceName> {
		self.settle_name(&gethostname::gethostname().to_string_lossy())
	}

	fn settle_name(&self, host: &str) -> Result<InstanceName> {
		let instance = self.instance();
		let stored = instance.read()?;
		if let (false, Some(source)) = (stored.name.is_empty(), stored.name_source) {
			return Ok(InstanceName { name: stored.name, source });
		}
		let derived = from_host(host);
		instance.update(|instance| {
			if instance.name.is_empty() {
				instance.name.clone_from(&derived);
				instance.name_source = Some(NameSource::Derived);
			} else if instance.name_source.is_none() {
				instance.name_source = Some(NameSource::Chosen);
			}
			Ok(InstanceName {
				name: instance.name.clone(),
				source: instance.name_source.unwrap_or(NameSource::Derived),
			})
		})
	}

	pub fn set_name(&self, name: &str) -> Result<String> {
		let name = clean_name(name).context("a display name needs at least one visible character")?;
		self.instance().update(|instance| {
			instance.name.clone_from(&name);
			instance.name_source = Some(NameSource::Chosen);
			Ok(())
		})?;
		Ok(name)
	}

	fn instance(&self) -> JsonFile<Instance> {
		JsonFile::new(self.path(INSTANCE_FILE))
	}
}

/// The display name an instance starts with: the host name, without the suffix a machine
/// carries on a local network.
fn from_host(host: &str) -> String {
	let host = host.strip_suffix(".local").unwrap_or(host);
	clean_name(host).unwrap_or_else(|| "know".to_owned())
}

/// A display name as it is stored and shown: one line, no control characters, bounded.
/// `None` when nothing visible is left.
pub fn clean_name(raw: &str) -> Option<String> {
	let cleaned: String = raw.chars().filter(|c| !c.is_control()).take(MAX_NAME_CHARS).collect();
	let cleaned = cleaned.trim();
	(!cleaned.is_empty()).then(|| cleaned.to_owned())
}

fn hex(bytes: &[u8]) -> String {
	data_encoding::HEXLOWER.encode(bytes)
}

/// The trimmed content of a file only its owner may read, made with `generate` if it is not
/// there yet.
fn private_text(path: &Path, what: &str, generate: impl FnOnce() -> String) -> Result<String> {
	if let Some(text) = read_private(path, what)? {
		return Ok(text);
	}
	let text = generate();
	let tmp = path.with_added_extension(format!("{}.tmp", std::process::id()));
	let written = write_new_private(&tmp, text.as_bytes());
	// A hard link fails if the file exists, so two first runs cannot each keep their own secret.
	let linked = written.and_then(|()| fs::hard_link(&tmp, path));
	let _ = fs::remove_file(&tmp);
	match linked {
		Ok(()) => Ok(text),
		Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
			read_private(path, what)?.with_context(|| format!("{} disappeared while it was being read", path.display()))
		}
		Err(err) => Err(err).with_context(|| format!("cannot create {what} {}", path.display())),
	}
}

fn read_private(path: &Path, what: &str) -> Result<Option<String>> {
	let mut file = match fs::File::open(path) {
		Ok(file) => file,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err).with_context(|| format!("cannot read {what} {}", path.display())),
	};
	let meta = file.metadata()?;
	if meta.is_dir() {
		// What a container runtime leaves when told to mount a file that is not there yet.
		bail!(
			"{what} {} is a directory, not a file; remove it (stop any container that mounts it first)",
			path.display()
		);
	}
	let mode = meta.permissions().mode() & 0o777;
	if mode & 0o077 != 0 {
		bail!(
			"{what} {} can be read by other users (mode {mode:o}); run `chmod 600 {}`",
			path.display(),
			path.display()
		);
	}
	let mut text = String::new();
	file.read_to_string(&mut text)
		.with_context(|| format!("cannot read {what} {}", path.display()))?;
	Ok(Some(text.trim().to_owned()))
}

fn write_new_private(path: &Path, contents: &[u8]) -> io::Result<()> {
	let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
	file.write_all(contents)?;
	file.write_all(b"\n")?;
	file.sync_all()
}

/// Identifies one version of a file: a replaced file has another inode.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Stamp {
	ino: u64,
	len: u64,
	modified: SystemTime,
}

impl Stamp {
	fn of(meta: &fs::Metadata) -> io::Result<Self> {
		Ok(Self {
			ino: meta.ino(),
			len: meta.len(),
			modified: meta.modified()?,
		})
	}
}

/// A JSON document shared between processes. A missing file reads as `T::default()`.
#[derive(Debug)]
pub struct JsonFile<T> {
	path: PathBuf,
	cache: Mutex<Option<(Stamp, T)>>,
}

impl<T: Default + Clone + PartialEq + Serialize + DeserializeOwned> JsonFile<T> {
	pub fn new(path: PathBuf) -> Self {
		Self {
			path,
			cache: Mutex::new(None),
		}
	}

	/// The current contents. Costs one `stat` while the file is unchanged, so it can be asked
	/// on every request and still see what another process wrote.
	pub fn read(&self) -> Result<T> {
		let on_disk = match fs::metadata(&self.path) {
			Ok(meta) => Some(Stamp::of(&meta)?),
			Err(err) if err.kind() == io::ErrorKind::NotFound => None,
			Err(err) => return Err(err).with_context(|| format!("cannot read {}", self.path.display())),
		};
		let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
		if let (Some(stamp), Some((cached, value))) = (on_disk, cache.as_ref())
			&& *cached == stamp
		{
			return Ok(value.clone());
		}
		let loaded = self.load()?;
		let value = loaded.as_ref().map(|(_, value)| value.clone()).unwrap_or_default();
		*cache = loaded;
		Ok(value)
	}

	/// Reads, changes and writes back under a lock that other processes honour. The file is
	/// left alone when `change` fails or changes nothing.
	pub fn update<R>(&self, change: impl FnOnce(&mut T) -> Result<R>) -> Result<R> {
		let lock_path = self.path.with_added_extension("lock");
		let lock = fs::OpenOptions::new()
			.write(true)
			.create(true)
			.truncate(false)
			.mode(0o600)
			.open(&lock_path)
			.with_context(|| format!("cannot open {}", lock_path.display()))?;
		lock.lock().with_context(|| format!("cannot lock {}", lock_path.display()))?;

		let before = self.load()?.map(|(_, value)| value).unwrap_or_default();
		let mut after = before.clone();
		let result = change(&mut after)?;
		if after != before {
			self.replace(&after)?;
			*self.cache.lock().unwrap_or_else(PoisonError::into_inner) = None;
		}
		Ok(result)
	}

	fn load(&self) -> Result<Option<(Stamp, T)>> {
		let mut file = match fs::File::open(&self.path) {
			Ok(file) => file,
			Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
			Err(err) => return Err(err).with_context(|| format!("cannot read {}", self.path.display())),
		};
		// Stamped from the open handle, so the stamp describes exactly the bytes read.
		let stamp = Stamp::of(&file.metadata()?)?;
		let mut bytes = Vec::new();
		file.read_to_end(&mut bytes)
			.with_context(|| format!("cannot read {}", self.path.display()))?;
		let value = serde_json::from_slice(&bytes)
			.with_context(|| format!("{} is not valid; fix it or move it out of the way", self.path.display()))?;
		Ok(Some((stamp, value)))
	}

	fn replace(&self, value: &T) -> Result<()> {
		let mut bytes = serde_json::to_vec_pretty(value)?;
		bytes.push(b'\n');
		let tmp = self.path.with_added_extension(format!("{}.tmp", std::process::id()));
		let written = (|| {
			let mut file = fs::OpenOptions::new()
				.write(true)
				.create(true)
				.truncate(true)
				.mode(0o600)
				.open(&tmp)?;
			file.write_all(&bytes)?;
			file.sync_all()?;
			fs::rename(&tmp, &self.path)
		})();
		if written.is_err() {
			let _ = fs::remove_file(&tmp);
		}
		written.with_context(|| format!("cannot write {}", self.path.display()))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn key_is_created_once_and_private() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path().join("link")).unwrap();
		let first = state.secret_key().unwrap();
		let second = state.secret_key().unwrap();
		assert_eq!(first.public(), second.public());

		let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
		assert_eq!(mode(&state.path(SECRET_KEY_FILE)), 0o600);
		assert_eq!(mode(state.root()), 0o700);
		assert_eq!(fs::read_dir(state.root()).unwrap().count(), 1, "no temporary file is left behind");
	}

	#[test]
	fn key_readable_by_others_is_refused() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		state.secret_key().unwrap();
		let path = state.path(SECRET_KEY_FILE);
		fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
		let err = state.secret_key().unwrap_err().to_string();
		assert!(err.contains("chmod 600"), "{err}");
	}

	#[test]
	fn damaged_key_is_reported_not_replaced() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		let path = state.path(SECRET_KEY_FILE);
		write_new_private(&path, b"not a key").unwrap();
		assert!(state.secret_key().is_err());
		assert_eq!(fs::read_to_string(&path).unwrap(), "not a key\n");
	}

	#[test]
	fn knowd_secret_is_created_once_private_and_unlike_the_key() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		let secret = state.knowd_secret().unwrap();
		assert_eq!(secret.len(), 64);
		assert!(secret.bytes().all(|b| b.is_ascii_hexdigit()));
		assert_eq!(state.knowd_secret().unwrap(), secret);
		assert_ne!(secret, hex(&state.secret_key().unwrap().to_bytes()));

		let path = state.path(KNOWD_SECRET_FILE);
		assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
		assert_eq!(fs::read_to_string(&path).unwrap().trim(), secret, "knowd reads the same file");

		fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
		assert!(state.knowd_secret().unwrap_err().to_string().contains("chmod 600"));
		fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
		fs::write(&path, "\n").unwrap();
		assert!(state.knowd_secret().unwrap_err().to_string().contains("empty"));

		// A container started with the file mounted before it existed leaves a directory there.
		fs::remove_file(&path).unwrap();
		fs::create_dir(&path).unwrap();
		assert!(state.knowd_secret().unwrap_err().to_string().contains("is a directory"));
	}

	#[test]
	fn widely_open_directory_is_restricted() {
		let dir = tempfile::tempdir().unwrap();
		fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
		StateDir::open(dir.path()).unwrap();
		assert_eq!(fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o700);
	}

	#[test]
	fn the_name_is_settled_once_and_the_host_name_may_then_change() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		let derived = InstanceName {
			name: "mbp".to_owned(),
			source: NameSource::Derived,
		};
		assert_eq!(state.settle_name("mbp.example.com").unwrap(), {
			let mut first = derived.clone();
			first.name = "mbp.example.com".to_owned();
			first
		});
		// The machine moves to another network and the host name follows; the instance's does not.
		assert_eq!(state.settle_name("mbp.local").unwrap().name, "mbp.example.com");
		assert_eq!(state.name().unwrap().name, "mbp.example.com");

		// Only a chosen name replaces it, and that one is kept as chosen.
		assert_eq!(state.set_name("  work\tstation\n").unwrap(), "workstation");
		assert_eq!(
			state.settle_name("mbp.local").unwrap(),
			InstanceName {
				name: "workstation".to_owned(),
				source: NameSource::Chosen,
			}
		);
		assert!(state.set_name(" \n ").is_err());
		assert_eq!(state.name().unwrap().name, "workstation");

		// A fresh instance on a machine that calls itself `<host>.local` drops that suffix.
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		assert_eq!(state.settle_name("mbp.local").unwrap(), derived);
		assert_eq!(state.settle_name("").unwrap().name, "mbp");
	}

	#[test]
	fn state_from_before_the_name_was_kept_settles_on_what_it_has() {
		let dir = tempfile::tempdir().unwrap();
		// Written by an earlier version: a chosen name, or none and the host name derived anew.
		fs::write(dir.path().join(INSTANCE_FILE), br#"{"name":"desk"}"#).unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		assert_eq!(
			state.settle_name("mbp.local").unwrap(),
			InstanceName {
				name: "desk".to_owned(),
				source: NameSource::Chosen,
			}
		);

		let dir = tempfile::tempdir().unwrap();
		fs::write(dir.path().join(INSTANCE_FILE), br#"{"name":""}"#).unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		assert_eq!(
			state.settle_name("mbp.example.com").unwrap(),
			InstanceName {
				name: "mbp.example.com".to_owned(),
				source: NameSource::Derived,
			}
		);
		assert_eq!(state.settle_name("mbp.local").unwrap().name, "mbp.example.com");
	}

	#[test]
	fn json_file_sees_writes_from_another_handle() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("list.json");
		let a: JsonFile<Vec<u32>> = JsonFile::new(path.clone());
		let b: JsonFile<Vec<u32>> = JsonFile::new(path.clone());
		assert_eq!(a.read().unwrap(), Vec::<u32>::new());

		a.update(|list| {
			list.push(1);
			Ok(())
		})
		.unwrap();
		assert_eq!(b.read().unwrap(), vec![1]);
		b.update(|list| {
			list.push(2);
			Ok(())
		})
		.unwrap();
		assert_eq!(a.read().unwrap(), vec![1, 2]);
		assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
	}

	#[test]
	fn json_file_is_untouched_when_the_change_fails_or_changes_nothing() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("list.json");
		let file: JsonFile<Vec<u32>> = JsonFile::new(path.clone());
		assert!(
			file.update(|list| -> Result<()> {
				list.push(1);
				bail!("no")
			})
			.is_err()
		);
		file.update(|_| Ok(())).unwrap();
		assert!(!path.exists());
	}

	#[test]
	fn invalid_json_names_the_file() {
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("list.json");
		fs::write(&path, "{").unwrap();
		let file: JsonFile<Vec<u32>> = JsonFile::new(path.clone());
		let err = file.read().unwrap_err().to_string();
		assert!(err.contains("list.json"), "{err}");
	}
}
