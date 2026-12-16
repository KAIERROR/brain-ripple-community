
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

/// The runtime folder inside the app's data folder.
pub fn runtime_dir(app_data: &Path) -> PathBuf {
    app_data.join("runtime")
}

/// SHA-256 of a file, lower-case hex.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn refused(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, why.to_string())
}

/// Creates `dir` (0700) or accepts it when it is a real folder of this user with no access for anyone else.
pub(crate) fn private_dir(dir: &Path) -> io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if !meta.file_type().is_dir() {
                return Err(refused("runtime: not a folder (symlink or file)"));
            }
            // SAFETY: geteuid has no preconditions.
            if meta.uid() != unsafe { libc::geteuid() } {
                return Err(refused("runtime: folder belongs to another user"));
            }
            if meta.mode() & 0o077 != 0 {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new().mode(0o700).create(dir)?;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
        }
        Err(error) => Err(error),
    }
}

/// Copies `source` to `runtime/<name>-<sha256>/<name>` unless an identical copy is already there, and returns the
/// copy's path. The caller runs the copy, never `source`.
pub fn install(source: &Path, name: &str, runtime: &Path) -> io::Result<PathBuf> {
    if name.is_empty() || name.contains('/') || name.starts_with('.') {
        return Err(refused("runtime: bad program name"));
    }
    let hash = sha256_file(source)?;
    if let Some(parent) = runtime.parent() {
        fs::create_dir_all(parent)?;
    }
    private_dir(runtime)?;
    let folder = runtime.join(format!("{name}-{hash}"));
    private_dir(&folder)?;
    let target = folder.join(name);
    let reusable = match fs::symlink_metadata(&target) {
        Ok(meta) => meta.file_type().is_file() && sha256_file(&target)? == hash,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    if !reusable {
        let _ = fs::remove_file(&target);
        let partial = folder.join(format!(".{name}.partial"));
        let _ = fs::remove_file(&partial);
        {
            // create_new: a planted file or symlink at this name makes the copy fail instead of writing through it.
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o700)
                .open(&partial)?;
            let mut input = File::open(source)?;
            io::copy(&mut input, &mut out)?;
            out.flush()?;
            out.sync_all()?;
        }
        fs::set_permissions(&partial, fs::Permissions::from_mode(0o500))?;
        fs::rename(&partial, &target)?;
        if sha256_file(&target)? != hash {
            let _ = fs::remove_file(&target);
            return Err(refused("runtime: the copy does not match the bundled file"));
        }
    }
    remove_old(runtime, name, &hash);
    Ok(target)
}

/// Removes `<name>-<other hash>` folders left by earlier app versions.
fn remove_old(runtime: &Path, name: &str, keep: &str) {
    let Ok(entries) = fs::read_dir(runtime) else {
        return;
    };
    let prefix = format!("{name}-");
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let Some(hash) = file_name.strip_prefix(&prefix) else {
            continue;
        };
        let is_hash = hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit());
        if is_hash && hash != keep {
            if let Ok(meta) = fs::symlink_metadata(entry.path()) {
                if meta.file_type().is_dir() {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{install, runtime_dir, sha256_file};
    use std::{
        fs,
        os::unix::fs::{symlink, MetadataExt, PermissionsExt},
        path::PathBuf,
    };

    fn scratch(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "br-runtime-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn mode(path: &std::path::Path) -> u32 {
        fs::symlink_metadata(path).unwrap().mode() & 0o777
    }

    #[test]
    fn the_bridge_node_runs_from_a_private_copy_outside_the_app() {
        let root = scratch("copy");
        let source = root.join("Brain Ripple.app/Contents/Resources/node/node");
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, b"fake node v1").unwrap();
        let runtime = runtime_dir(&root.join("data"));

        let copy = install(&source, "node", &runtime).unwrap();
        let hash = sha256_file(&source).unwrap();
        assert_eq!(copy, runtime.join(format!("node-{hash}/node")));
        assert!(!copy.starts_with(root.join("Brain Ripple.app")));
        assert_eq!(fs::read(&copy).unwrap(), b"fake node v1");
        assert_eq!(mode(&runtime), 0o700);
        assert_eq!(mode(copy.parent().unwrap()), 0o700);
        assert_eq!(mode(&copy), 0o500);

        // Same file again: the copy is reused.
        let before = fs::metadata(&copy).unwrap().ino();
        assert_eq!(install(&source, "node", &runtime).unwrap(), copy);
        assert_eq!(fs::metadata(&copy).unwrap().ino(), before);

        // A changed copy is replaced, not run.
        fs::set_permissions(&copy, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(&copy, b"swapped").unwrap();
        assert_eq!(install(&source, "node", &runtime).unwrap(), copy);
        assert_eq!(fs::read(&copy).unwrap(), b"fake node v1");

        // A new app version gets a new folder; the old one is removed.
        fs::write(&source, b"fake node v2").unwrap();
        let newer = install(&source, "node", &runtime).unwrap();
        assert_ne!(newer.parent(), copy.parent());
        assert!(!copy.parent().unwrap().exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_planted_runtime_folder_is_refused() {
        let root = scratch("planted");
        let source = root.join("node");
        fs::write(&source, b"fake node").unwrap();
        let elsewhere = root.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        // runtime/ is a symlink to a folder the attacker controls.
        symlink(&elsewhere, runtime_dir(&data)).unwrap();
        assert!(install(&source, "node", &runtime_dir(&data)).is_err());
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);

        // The program folder is a symlink.
        let runtime = root.join("runtime2");
        fs::create_dir_all(&runtime).unwrap();
        let hash = sha256_file(&source).unwrap();
        symlink(&elsewhere, runtime.join(format!("node-{hash}"))).unwrap();
        assert!(install(&source, "node", &runtime).is_err());
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);

        // A loose runtime folder is tightened to 0700.
        let loose = root.join("runtime3");
        fs::create_dir_all(&loose).unwrap();
        fs::set_permissions(&loose, fs::Permissions::from_mode(0o755)).unwrap();
        install(&source, "node", &loose).unwrap();
        assert_eq!(mode(&loose), 0o700);

        assert!(install(&source, "../node", &loose).is_err());
        fs::remove_dir_all(&root).unwrap();
    }
}
