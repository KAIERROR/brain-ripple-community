//! The app's token code (src/bridge.rs) with the real `/usr/bin/security`, in a keychain file that this test makes and
//! deletes. The other tests use a script in its place, so only this one shows that macOS answers the way they assume, such
//! as exit code 44 for "no such item". The login keychain is never read or written.
//!
//! It runs on macOS in CI only (the variable CI is set) and says so when it does not run. It brings its own main function
//! and prints "✓ name" or "✖ name" for each check, also to the file WINDOW_TEST_REPORT names (scripts/mutation-check.mjs
//! reads that one). When the keychain file could not be made, or macOS does not answer, it fails without that file.

#[cfg(not(all(target_os = "macos", debug_assertions)))]
fn main() {
    println!("real_keychain: NOT RUN, it needs macOS and a debug build");
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn main() {
    if std::env::var_os("CI").is_none_or(|value| value.is_empty()) {
        println!("real_keychain: NOT RUN, it uses a real keychain file and runs in CI only");
        return;
    }
    real::run();
}

#[cfg(all(target_os = "macos", debug_assertions))]
mod real {
    use brain_ripple_desktop_lib::keychain_for_tests::{
        delete_token, read_token, save_token, Keychain,
    };
    use std::{
        path::{Path, PathBuf},
        process::{exit, Command, Stdio},
        thread,
        time::Duration,
    };

    /// `security` waits for a person when macOS shows a window. A runner has nobody to answer it.
    const LONGEST: Duration = Duration::from_secs(60);
    /// Of the throwaway file only.
    const PASSWORD: &str = "throwaway-keychain-only";

    fn security(args: &[&str], keychain: &Path) -> bool {
        Command::new("/usr/bin/security")
            .args(args)
            .arg(keychain)
            .stdin(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    /// Deletes the keychain file, and takes it off the list of keychains macOS searches.
    fn clean_up(dir: &Path, keychain: &Path) -> bool {
        let deleted = security(&["delete-keychain"], keychain);
        std::fs::remove_dir_all(dir).is_ok() && deleted
    }

    fn stop(why: &str, dir: &Path, keychain: &Path) -> ! {
        println!("real_keychain: stopped, {why}");
        clean_up(dir, keychain);
        exit(1);
    }

    pub fn run() {
        let dir: PathBuf =
            std::env::temp_dir().join(format!("br-real-keychain-{}", std::process::id()));
        let keychain = dir.join("check.keychain-db");
        std::fs::create_dir_all(&dir).expect("a folder for the keychain file");
        let (late_dir, late_keychain) = (dir.clone(), keychain.clone());
        thread::spawn(move || {
            thread::sleep(LONGEST);
            stop(
                &format!("no answer after {LONGEST:?}"),
                &late_dir,
                &late_keychain,
            );
        });
        if !security(&["create-keychain", "-p", PASSWORD], &keychain)
            || !security(&["unlock-keychain", "-p", PASSWORD], &keychain)
        {
            stop("the keychain file could not be made", &dir, &keychain);
        }

        let store = Keychain::in_file(keychain.clone());
        let token = "m".repeat(43);
        let before = read_token(&store);
        let saved = save_token(&store, &token);
        let read = read_token(&store);
        let deleted = delete_token(&store);
        let after = read_token(&store);
        let cleaned = clean_up(&dir, &keychain);

        let checks = [
            (
                "a real keychain without a token says there is none",
                before == Ok(None),
            ),
            (
                "a token saved in a real keychain reads back",
                saved == Ok(()) && read == Ok(Some(token)),
            ),
            (
                "a token deleted from a real keychain is gone",
                deleted && after == Ok(None),
            ),
            ("the keychain file is deleted afterwards", cleaned),
        ];
        let report: String = checks
            .iter()
            .map(|(name, passed)| format!("{} {name}\n", if *passed { "✓" } else { "✖" }))
            .collect();
        print!("{report}");
        if let Some(file) = std::env::var_os("WINDOW_TEST_REPORT") {
            std::fs::write(file, &report).expect("the report");
        }
        exit(i32::from(checks.iter().any(|(_, passed)| !passed)));
    }
}
