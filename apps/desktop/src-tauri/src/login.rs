
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tauri::Url;

/// How long a started sign-in waits for the browser (the server's own limit is 10 minutes too).
pub const LIFETIME: Duration = Duration::from_secs(600);
pub const SCHEME: &str = "brainripple";

pub struct Pending {
    state: String,
    verifier: String,
    started: Instant,
}

impl Pending {
    /// Fresh random state and verifier (32 bytes each, base64url: 43 characters).
    pub fn new() -> Result<Self, &'static str> {
        Ok(Self {
            state: random()?,
            verifier: random()?,
            started: Instant::now(),
        })
    }

    #[cfg(test)]
    fn with(state: &str, verifier: &str, started: Instant) -> Self {
        Self {
            state: state.to_string(),
            verifier: verifier.to_string(),
            started,
        }
    }

    /// Where the system browser goes: only the state and the challenge leave the app.
    pub fn start_url(&self, server: &str) -> Option<Url> {
        let mut url = Url::parse(server)
            .ok()?
            .join("/api/auth/desktop/start")
            .ok()?;
        url.query_pairs_mut()
            .append_pair("state", &self.state)
            .append_pair("code_challenge", &challenge(&self.verifier))
            .append_pair("code_challenge_method", "S256");
        Some(url)
    }
}

fn random() -> Result<String, &'static str> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "無法產生登入用的亂數，請再試一次。")?;
    Ok(base64url(&bytes))
}

/// Base64url without padding (RFC 4648 §5), as PKCE uses it.
pub fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, byte)| n | (u32::from(*byte) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(char::from(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize]));
        }
    }
    out
}

/// The S256 challenge of a verifier.
pub fn challenge(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

fn token(value: &str) -> bool {
    (43..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `brainripple://auth/callback?code=…&state=…` and nothing else: another path, host, a missing or repeated
/// parameter, or an extra one, is not a sign-in.
pub fn callback(url: &Url) -> Option<(String, String)> {
    if url.scheme() != SCHEME
        || url.host_str() != Some("auth")
        || url.path() != "/callback"
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.port().is_some()
    {
        return None;
    }
    let (mut code, mut state) = (None, None);
    for (name, value) in url.query_pairs() {
        let slot = match name.as_ref() {
            "code" => &mut code,
            "state" => &mut state,
            _ => return None,
        };
        if slot.is_some() || !token(&value) {
            return None;
        }
        *slot = Some(value.into_owned());
    }
    Some((code?, state?))
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// The verifier for a callback whose state is the one this app started, used once. A callback with another state is
/// dropped and the started sign-in keeps waiting (an app or page cannot cancel it by sending a wrong one); a sign-in
/// older than LIFETIME is forgotten.
pub fn take(pending: &mut Option<Pending>, state: &str, now: Instant) -> Option<String> {
    if pending
        .as_ref()
        .is_some_and(|p| now.saturating_duration_since(p.started) > LIFETIME)
    {
        *pending = None;
    }
    if !pending.as_ref().is_some_and(|p| same(&p.state, state)) {
        return None;
    }
    pending.take().map(|p| p.verifier)
}

/// Where the main window goes with the code and the verifier (built here; a page cannot ask for it).
pub fn redeem_url(server: &str, code: &str, verifier: &str) -> Option<Url> {
    let mut url = Url::parse(server)
        .ok()?
        .join("/api/auth/desktop/redeem")
        .ok()?;
    url.query_pairs_mut()
        .append_pair("code", code)
        .append_pair("verifier", verifier);
    Some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_challenge_is_rfc_7636s_s256() {
        // RFC 7636 appendix B.
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn a_new_sign_in_has_its_own_random_secrets_and_the_browser_gets_only_the_challenge() {
        let one = Pending::new().unwrap();
        let two = Pending::new().unwrap();
        assert!(token(&one.state) && token(&one.verifier) && one.state.len() == 43);
        assert_ne!(one.state, two.state);
        assert_ne!(one.verifier, two.verifier);
        let url = one.start_url("https://brain.bell-tech.com").unwrap();
        assert_eq!(url.path(), "/api/auth/desktop/start");
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        assert_eq!(
            pairs,
            vec![
                ("state".into(), one.state.clone()),
                ("code_challenge".into(), challenge(&one.verifier)),
                ("code_challenge_method".into(), "S256".into()),
            ]
        );
        assert!(!url.as_str().contains(&one.verifier));
    }

    #[test]
    fn only_the_exact_callback_is_a_sign_in() {
        let code = "c".repeat(43);
        let state = "s".repeat(43);
        let ok = format!("brainripple://auth/callback?code={code}&state={state}");
        assert_eq!(
            callback(&Url::parse(&ok).unwrap()),
            Some((code.clone(), state.clone()))
        );
        let swapped = format!("brainripple://auth/callback?state={state}&code={code}");
        assert!(callback(&Url::parse(&swapped).unwrap()).is_some());
        for bad in [
            format!("brainripple://auth/other?code={code}&state={state}"),
            format!("brainripple://evil/callback?code={code}&state={state}"),
            format!("otherapp://auth/callback?code={code}&state={state}"),
            format!("brainripple://auth/callback?code={code}"),
            format!("brainripple://auth/callback?state={state}"),
            format!("brainripple://auth/callback?code={code}&state={state}&next=x"),
            format!("brainripple://auth/callback?code={code}&code={code}&state={state}"),
            format!("brainripple://auth/callback?code=short&state={state}"),
            format!("brainripple://auth/callback?code={code}%20x&state={state}"),
            format!("brainripple://auth/callback?code={code}&state={state}#x"),
            format!("brainripple://user@auth/callback?code={code}&state={state}"),
            format!("brainripple://auth:1/callback?code={code}&state={state}"),
        ] {
            assert_eq!(callback(&Url::parse(&bad).unwrap()), None, "{bad}");
        }
    }

    #[test]
    fn a_callback_with_another_state_is_dropped_and_the_right_one_works_once() {
        let now = Instant::now();
        let state = "a".repeat(43);
        let mut pending = Some(Pending::with(&state, &"v".repeat(43), now));
        assert_eq!(take(&mut pending, &"b".repeat(43), now), None);
        assert!(
            pending.is_some(),
            "a wrong state does not cancel the sign-in"
        );
        assert_eq!(take(&mut pending, &state, now), Some("v".repeat(43)));
        assert_eq!(take(&mut pending, &state, now), None, "used once");
        assert_eq!(take(&mut None, &state, now), None, "nothing started");
    }

    #[test]
    fn a_sign_in_left_too_long_is_forgotten() {
        let now = Instant::now();
        let state = "a".repeat(43);
        let started = now.checked_sub(LIFETIME + Duration::from_secs(1)).unwrap();
        let mut pending = Some(Pending::with(&state, &"v".repeat(43), started));
        assert_eq!(take(&mut pending, &state, now), None);
        assert!(pending.is_none());
    }

    #[test]
    fn the_window_goes_to_the_servers_redeem_page_with_code_and_verifier() {
        let url = redeem_url("https://brain.bell-tech.com", "c0de", "v3r").unwrap();
        assert_eq!(
            url.as_str(),
            "https://brain.bell-tech.com/api/auth/desktop/redeem?code=c0de&verifier=v3r"
        );
    }
}
