// Which server address a release build may have built in. build.rs includes this file to refuse the build; the App
// uses it again before it hands a built-in address to the Bridge. tests/server_address.rs takes this file in too, so it
// uses nothing else of the app. Plain comments only: build.rs pulls this in with `include!`, where inner doc comments
// are not allowed.

/// The only hosts plain http may reach: this Mac.
pub const LOOPBACK: &[&str] = &["localhost", "127.0.0.1"];

/// No port, or 1 to 65535 written in digits only.
pub fn port_ok(port: Option<&str>) -> bool {
    port.is_none_or(|port| {
        port.bytes().all(|byte| byte.is_ascii_digit())
            && port.parse::<u16>().is_ok_and(|port| port > 0)
    })
}

/// `https://` to any host, or `http://` only to this Mac (`localhost` or `127.0.0.1`, with or without a port).
pub fn built_in_address_ok(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix("https://") {
        let host = rest.split(['/', ':', '?', '#']).next().unwrap_or_default();
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        // The port follows the last ':' outside an [IPv6] host.
        let port = authority
            .rsplit_once(':')
            .map(|(_, port)| port)
            .filter(|port| !port.contains(']'));
        return !host.is_empty()
            && port_ok(port)
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-._~:/[]%".contains(&byte));
    }
    let Some(rest) = value.strip_prefix("http://") else {
        return false;
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (host, port) = authority
        .split_once(':')
        .map_or((authority, None), |(host, port)| (host, Some(port)));
    LOOPBACK.contains(&host)
        && port_ok(port)
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~/%".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_goes_anywhere() {
        for good in [
            "https://brain.bell-tech.com",
            "https://brain.bell-tech.com/",
            "https://api.example.test:8443",
            "https://localhost:4310",
            "https://[::1]",
            "https://[::1]:8443/",
        ] {
            assert!(built_in_address_ok(good), "{good}");
        }
    }

    #[test]
    fn http_only_reaches_this_mac() {
        for good in [
            "http://localhost:4310",
            "http://127.0.0.1:5173",
            "http://localhost",
            "http://127.0.0.1/",
        ] {
            assert!(built_in_address_ok(good), "{good}");
        }
        for bad in [
            "http://brain.bell-tech.com",
            "http://example.test:4310",
            "http://localhost.example.test",
            "http://127.0.0.1.example.test",
            "http://localhost@example.test",
            "http://localhost:4310@example.test",
            "http://10.0.0.5:4310",
            "http://[::1]:4310",
            "http://localhost:0",
            "http://localhost:99999",
            "http://localhost:",
            "http://localhost:+4310",
            "http://localhost:04310x",
            "http://localhost:4310?x=1",
            "http://",
        ] {
            assert!(!built_in_address_ok(bad), "{bad}");
        }
    }

    #[test]
    fn anything_else_is_refused() {
        for bad in [
            "",
            "https://",
            "https:///path",
            "https://user@example.test",
            "https://example.test?x=1",
            "https://example.test:abc",
            "https://example.test:+443",
            "https://example.test:",
            "https://example.test:0",
            "https://example.test:99999/path",
            "https://[::1]:x",
            "ftp://example.test",
            "ws://localhost:4310",
            "HTTP://localhost:4310",
            "brain.bell-tech.com",
            " https://brain.bell-tech.com",
        ] {
            assert!(!built_in_address_ok(bad), "{bad}");
        }
    }

    #[test]
    fn other_characters_after_the_host_are_refused() {
        for bad in [
            "http://localhost:4310/?x=1",
            "http://127.0.0.1/user@host",
            "http://localhost/a b",
            "https://example.test/?x=1",
            "https://example.test/a b",
        ] {
            assert!(!built_in_address_ok(bad), "{bad}");
        }
    }
}
