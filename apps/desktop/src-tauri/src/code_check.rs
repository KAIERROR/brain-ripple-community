#[cfg(target_os = "macos")]
use std::io;
use std::{path::Path, process::Command};

/// The `CDHash=` line of `codesign -d -vvv` (printed on stderr), lower-case hex.
pub fn parse_cdhash(codesign_stderr: &str) -> Option<String> {
    codesign_stderr
        .lines()
        .find_map(|line| line.strip_prefix("CDHash="))
        .map(str::trim)
        .filter(|hash| {
            (40..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit())
        })
        .map(str::to_ascii_lowercase)
}

/// The cdhash of a signed file, from `codesign` (an Apple program that only reads the file).
pub fn cdhash_of_file(path: &Path) -> Option<String> {
    let output = Command::new("/usr/bin/codesign")
        .args(["-d", "-vvv", "--"])
        .arg(path)
        .env_clear()
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_cdhash(&String::from_utf8_lossy(&output.stderr))
}

/// The code requirement "exactly this code": `cdhash H"<hex>"`. None for anything that is not a hash. Only the Mac
/// checks code signatures; elsewhere it is built for its tests alone.
#[cfg(any(target_os = "macos", test))]
pub fn cdhash_requirement(cdhash: &str) -> Option<String> {
    ((40..=64).contains(&cdhash.len()) && cdhash.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| format!("cdhash H\"{}\"", cdhash.to_ascii_lowercase()))
}

#[cfg(target_os = "macos")]
mod mach {
    pub type Port = u32;
    pub const TASK_AUDIT_TOKEN: u32 = 15;
    extern "C" {
        pub static mach_task_self_: Port;
        pub fn task_name_for_pid(target: Port, pid: libc::c_int, name: *mut Port) -> libc::c_int;
        pub fn task_info(task: Port, flavor: u32, out: *mut u32, count: *mut u32) -> libc::c_int;
        pub fn mach_port_deallocate(task: Port, name: Port) -> libc::c_int;
    }
}

/// The audit token of a running process (8 words; word 5 is its pid).
#[cfg(target_os = "macos")]
pub fn audit_token(pid: u32) -> io::Result<[u32; 8]> {
    let refused = || io::Error::new(io::ErrorKind::PermissionDenied, "no audit token");
    let mut name: mach::Port = 0;
    // SAFETY: task_name_for_pid writes one port name; it is released below.
    let found =
        unsafe { mach::task_name_for_pid(mach::mach_task_self_, pid as libc::c_int, &mut name) };
    if found != 0 {
        return Err(refused());
    }
    let mut token = [0u32; 8];
    let mut count = 8u32;
    // SAFETY: TASK_AUDIT_TOKEN fills 8 words; count says so.
    let read =
        unsafe { mach::task_info(name, mach::TASK_AUDIT_TOKEN, token.as_mut_ptr(), &mut count) };
    // SAFETY: the name came from task_name_for_pid above.
    unsafe { mach::mach_port_deallocate(mach::mach_task_self_, name) };
    if read != 0 || count != 8 || token[5] != pid {
        return Err(refused());
    }
    Ok(token)
}

/// Ok when the process with this audit token runs code with exactly this cdhash (and a valid signature).
#[cfg(target_os = "macos")]
pub fn running_has_cdhash(token: &[u32; 8], cdhash: &str) -> Result<(), &'static str> {
    use core_foundation::{base::TCFType, data::CFData};
    use security_framework::os::macos::code_signing::{
        Flags, GuestAttributes, SecCode, SecRequirement,
    };
    let requirement: SecRequirement = cdhash_requirement(cdhash)
        .ok_or("no pinned cdhash")?
        .parse()
        .map_err(|_| "bad cdhash requirement")?;
    // SAFETY: the audit token is plain data of 32 bytes.
    let bytes = unsafe { std::slice::from_raw_parts(token.as_ptr() as *const u8, 32) };
    let data = CFData::from_buffer(bytes);
    let mut attributes = GuestAttributes::new();
    attributes.set_audit_token(data.as_concrete_TypeRef());
    let code = SecCode::copy_guest_with_attribues(None, &attributes, Flags::NONE)
        .map_err(|_| "process not found")?;
    code.check_validity(Flags::NONE, &requirement)
        .map_err(|_| "the running program is not the pinned one")
}

#[cfg(test)]
mod tests {
    use super::{cdhash_requirement, parse_cdhash};

    #[test]
    fn the_pin_is_read_from_codesign_and_only_a_hash_becomes_a_requirement() {
        let stderr = "Executable=/x/node\nIdentifier=node\nCodeDirectory v=20500 size=1 flags=0x10000(runtime)\nCDHash=0A1B2C3D4E5F60718293A4B5C6D7E8F901234567\nSignature size=9000\n";
        assert_eq!(
            parse_cdhash(stderr).as_deref(),
            Some("0a1b2c3d4e5f60718293a4b5c6d7e8f901234567")
        );
        assert_eq!(parse_cdhash("Executable=/x\nSignature=adhoc\n"), None);
        assert_eq!(parse_cdhash("CDHash=not-hex\n"), None);
        assert_eq!(
            cdhash_requirement("0A1B2C3D4E5F60718293A4B5C6D7E8F901234567").as_deref(),
            Some("cdhash H\"0a1b2c3d4e5f60718293a4b5c6d7e8f901234567\"")
        );
        // A crafted pin cannot widen the requirement.
        assert_eq!(cdhash_requirement("0a\" or anchor apple"), None);
        assert_eq!(cdhash_requirement(""), None);
    }

    #[test]
    fn a_pin_of_the_right_length_still_has_to_be_all_hex() {
        let crafted = format!("{:0<40}", "0a\" or anchor apple or cdhash H\"");
        assert_eq!(crafted.len(), 40);
        assert_eq!(cdhash_requirement(&crafted), None);
        assert_eq!(parse_cdhash(&format!("CDHash={crafted}\n")), None);
        for length in [39, 65] {
            let hash = "a".repeat(length);
            assert_eq!(cdhash_requirement(&hash), None);
            assert_eq!(parse_cdhash(&format!("CDHash={hash}\n")), None);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_running_program_matches_only_its_own_cdhash() {
        use super::{audit_token, cdhash_of_file, running_has_cdhash};
        use std::path::Path;
        let sleep = Path::new("/bin/sleep");
        let pinned = cdhash_of_file(sleep).expect("codesign reads /bin/sleep");
        let other = cdhash_of_file(Path::new("/bin/cat")).expect("codesign reads /bin/cat");
        let mut child = std::process::Command::new(sleep).arg("5").spawn().unwrap();
        let token = audit_token(child.id()).expect("audit token of our own child");
        assert_eq!(token[5], child.id());
        assert_eq!(running_has_cdhash(&token, &pinned), Ok(()));
        assert!(running_has_cdhash(&token, &other).is_err());
        child.kill().unwrap();
        child.wait().unwrap();
        // After it ended, its token names nothing.
        assert!(running_has_cdhash(&token, &pinned).is_err());
    }
}
