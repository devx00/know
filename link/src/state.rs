//! The state directory: the instance key, its display name, and the JSON files the stores keep.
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

use crate::{invite::InviteStore, peers::PeerStore};

/// Overrides the default state directory.
pub const HOME_ENV: &str = "KNOW_LINK_HOME";

const SECRET_KEY_FILE: &str = "secret.key";
const INSTANCE_FILE: &str = "instance.json";
const MAX_NAME_CHARS: usize = 100;

#[derive(Debug, Clone)]
pub struct StateDir {
	root: PathBuf,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Instance {
	name: String,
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

	pub fn peers(&self) -> PeerStore {
		PeerStore::open(self)
	}

	pub fn invites(&self) -> InviteStore {
		InviteStore::open(self)
	}

	/// The instance's secret key, created on first use.
	pub fn secret_key(&self) -> Result<SecretKey> {
		let path = self.path(SECRET_KEY_FILE);
		if let Some(key) = read_secret_key(&path)? {
			return Ok(key);
		}
		let key = SecretKey::generate();
		let tmp = self.path(&format!(".{SECRET_KEY_FILE}.{}", std::process::id()));
		let written = write_new_private(&tmp, hex(&key.to_bytes()).as_bytes());
		// A hard link fails if the key exists, so two first runs cannot each keep their own key.
		let linked = written.and_then(|()| fs::hard_link(&tmp, &path));
		let _ = fs::remove_file(&tmp);
		match linked {
			Ok(()) => Ok(key),
			Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
				read_secret_key(&path)?.with_context(|| format!("{} disappeared while it was being read", path.display()))
			}
			Err(err) => Err(err).with_context(|| format!("cannot create the instance key {}", path.display())),
		}
	}

	/// The instance's display name: what was set with [`StateDir::set_name`], else the host name.
	pub fn name(&self) -> Result<String> {
		let stored = self.instance().read()?.name;
		if !stored.is_empty() {
			return Ok(stored);
		}
		let host = gethostname::gethostname().to_string_lossy().into_owned();
		let host = host.strip_suffix(".local").unwrap_or(&host);
		Ok(clean_name(host).unwrap_or_else(|| "know".to_owned()))
	}

	pub fn set_name(&self, name: &str) -> Result<String> {
		let name = clean_name(name).context("a display name needs at least one visible character")?;
		self.instance().update(|instance| {
			instance.name.clone_from(&name);
			Ok(())
		})?;
		Ok(name)
	}

	fn instance(&self) -> JsonFile<Instance> {
		JsonFile::new(self.path(INSTANCE_FILE))
	}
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

fn read_secret_key(path: &Path) -> Result<Option<SecretKey>> {
	let mut file = match fs::File::open(path) {
		Ok(file) => file,
		Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err).with_context(|| format!("cannot read the instance key {}", path.display())),
	};
	let mode = file.metadata()?.permissions().mode() & 0o777;
	if mode & 0o077 != 0 {
		bail!(
			"the instance key {} can be read by other users (mode {mode:o}); run `chmod 600 {}`",
			path.display(),
			path.display()
		);
	}
	let mut text = String::new();
	file.read_to_string(&mut text)
		.with_context(|| format!("cannot read the instance key {}", path.display()))?;
	let key = text.trim().parse::<SecretKey>().map_err(|err| {
		anyhow::anyhow!(
			"the instance key {} is not a valid key ({err}); restore it from a backup, or remove it to give this instance a new identity (its peers will have to pair again)",
			path.display()
		)
	})?;
	Ok(Some(key))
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
	fn widely_open_directory_is_restricted() {
		let dir = tempfile::tempdir().unwrap();
		fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
		StateDir::open(dir.path()).unwrap();
		assert_eq!(fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o700);
	}

	#[test]
	fn name_defaults_to_host_and_can_be_set() {
		let dir = tempfile::tempdir().unwrap();
		let state = StateDir::open(dir.path()).unwrap();
		assert!(!state.name().unwrap().is_empty());
		assert_eq!(state.set_name("  work\tstation\n").unwrap(), "workstation");
		assert_eq!(state.name().unwrap(), "workstation");
		assert!(state.set_name(" \n ").is_err());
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
