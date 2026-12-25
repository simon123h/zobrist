//! Lichess sign-in through the system browser and a loopback callback.

use std::io::{self, Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use sha2::{Digest as _, Sha256};

use super::{Endpoint, LICHESS, REQUEST_TIMEOUT, origin, read_response, request};

const STUDY_SCOPE: &str = "study:read";

/// Instructions for the player when Lichess grant withdrawal fails.
pub const WITHDRAW_MANUALLY: &str =
    "To withdraw the access, open Security in your Lichess account.";

/// The identity and access returned together by Lichess. Rust alone handles the grant.
pub struct LichessGrant {
    /// The stable Lichess account identifier.
    pub id: String,
    /// The name with the player's capitalization.
    pub username: String,
    /// The credential for authenticated lookups and grant withdrawal.
    pub token: String,
    /// Whether the player allowed read-only access to studies.
    pub study_read: bool,
}

/// Sign-in failed or ended before Lichess confirmed the account.
#[derive(Debug)]
pub struct SignInError;

/// What the app should report after a sign-in attempt ends.
#[derive(Debug, PartialEq, Eq)]
pub enum SignInOutcome {
    /// The account and its grant were saved.
    Connected,
    /// Sign-in ended without an outstanding grant.
    NotConnected,
    /// The account could not be read and withdrawal of the grant failed.
    WithdrawManually,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Waiting,
    Finishing,
    Ended,
}

/// Coordinates the browser callback and cancellation of the same attempt.
#[derive(Clone)]
pub struct SignInControl(Arc<Mutex<Phase>>);

impl SignInControl {
    /// Returns true if cancellation reached the attempt before a valid callback.
    #[must_use]
    pub fn cancel(&self) -> bool {
        self.leave_waiting(Phase::Ended)
    }

    fn leave_waiting(&self, next: Phase) -> bool {
        let mut phase = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if *phase != Phase::Waiting {
            return false;
        }
        *phase = next;
        true
    }
}

/// One pending authorization. Dropping it closes the callback port.
pub struct LichessSignIn {
    listener: TcpListener,
    redirect: Url,
    client_id: String,
    state: String,
    verifier: String,
    started: Instant,
    control: SignInControl,
}

impl LichessSignIn {
    /// Bind an unused loopback port and create independent random state and verifier values.
    pub fn listen(client_id: &str) -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let redirect = Url::parse(&format!("http://{}/oauth/callback", listener.local_addr()?))
            .map_err(io::Error::other)?;
        let random = || -> io::Result<String> {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes)
                .map_err(|_| io::Error::other("Could not start sign-in."))?;
            Ok(URL_SAFE_NO_PAD.encode(bytes))
        };
        Ok(Self {
            listener,
            redirect,
            client_id: client_id.to_owned(),
            state: random()?,
            verifier: random()?,
            started: Instant::now(),
            control: SignInControl(Arc::new(Mutex::new(Phase::Waiting))),
        })
    }

    /// The handle used to cancel this attempt while its listener waits on another thread.
    #[must_use]
    pub fn control(&self) -> SignInControl {
        self.control.clone()
    }

    /// The address to hand directly to the system browser.
    pub fn browser_address(&self) -> Result<Url, SignInError> {
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(self.verifier.as_bytes()));
        Url::parse_with_params(
            &format!("{}/oauth", origin(LICHESS).map_err(|_| SignInError)?),
            [
                ("response_type", "code"),
                ("scope", STUDY_SCOPE),
                ("client_id", self.client_id.as_str()),
                ("redirect_uri", self.redirect.as_str()),
                ("state", &self.state),
                ("code_challenge_method", "S256"),
                ("code_challenge", &challenge),
            ],
        )
        .map_err(|_| SignInError)
    }

    /// Confirm the link in the browser after the caller has stored the grant.
    /// A failed write requests withdrawal and returns the storage error.
    pub fn finish(
        self,
        limit: Duration,
        store: impl FnOnce(&LichessGrant) -> io::Result<()>,
    ) -> io::Result<SignInOutcome> {
        let mut connections = Vec::<BrowserConnection>::new();
        while self.started.elapsed() < limit
            && *self
                .control
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                == Phase::Waiting
        {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(true)?;
                    connections.push(BrowserConnection {
                        stream,
                        headers: Vec::new(),
                        opened: Instant::now(),
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Err(error),
            }
            for mut browser in connections.extract_if(.., BrowserConnection::ready) {
                let Some(url) = browser.target(&self.redirect) else {
                    continue;
                };
                let field = |key| {
                    url.query_pairs()
                        .find(|(name, _)| name == key)
                        .map(|(_, value)| value)
                };
                if url.path() != self.redirect.path() {
                    browser.reply("404 Not Found", "Unknown path.");
                } else if field("state").as_deref() != Some(&self.state) {
                    browser.reply("400 Bad Request", "Invalid callback.");
                } else if self.control.leave_waiting(Phase::Finishing) {
                    let outcome = match (field("error"), field("code")) {
                        (None, Some(code)) if !code.is_empty() => self.exchange(&code, store),
                        _ => Ok(SignInOutcome::NotConnected),
                    };
                    let message = if matches!(outcome, Ok(SignInOutcome::Connected)) {
                        "Connected. You can close this tab."
                    } else {
                        "Lichess did not connect the account."
                    };
                    browser.reply("200 OK", message);
                    return outcome;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(SignInOutcome::NotConnected)
    }

    fn exchange(
        &self,
        code: &str,
        store: impl FnOnce(&LichessGrant) -> io::Result<()>,
    ) -> io::Result<SignInOutcome> {
        let fields = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", self.verifier.as_str()),
            ("redirect_uri", self.redirect.as_str()),
            ("client_id", self.client_id.as_str()),
        ];
        let json = |endpoint| {
            let bytes = request(
                endpoint,
                "application/json",
                Some(REQUEST_TIMEOUT),
                read_response,
            )
            .map_err(|_| SignInError)?;
            serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|_| SignInError)
        };
        let Ok((token, study_read)) = json(Endpoint::Exchange(&fields)).and_then(|response| {
            // OAuth may omit the scope when it matches the request.
            let study_read = response.get("scope").is_none_or(|scope| {
                scope.as_str().is_some_and(|scopes| {
                    scopes
                        .split_ascii_whitespace()
                        .any(|scope| scope == STUDY_SCOPE)
                })
            });
            Ok((text_field(&response, "access_token")?, study_read))
        }) else {
            return Ok(SignInOutcome::NotConnected);
        };
        let Ok((id, username)) = json(Endpoint::Account(&token)).and_then(|account| {
            Ok((
                text_field(&account, "id")?,
                text_field(&account, "username")?,
            ))
        }) else {
            return Ok(if revoke_grant(&token).is_ok() {
                SignInOutcome::NotConnected
            } else {
                SignInOutcome::WithdrawManually
            });
        };
        let grant = LichessGrant {
            id,
            username,
            token,
            study_read,
        };
        store(&grant).map_err(|error| {
            if revoke_grant(&grant.token).is_ok() {
                error
            } else {
                io::Error::new(error.kind(), format!("{error} {WITHDRAW_MANUALLY}"))
            }
        })?;
        Ok(SignInOutcome::Connected)
    }
}

impl Drop for LichessSignIn {
    fn drop(&mut self) {
        *self
            .control
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Phase::Ended;
    }
}

fn text_field(value: &serde_json::Value, name: &str) -> Result<String, SignInError> {
    value[name]
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or(SignInError)
}

/// Withdraw a stored grant at its issuing site.
pub fn revoke_grant(token: &str) -> Result<(), SignInError> {
    request(
        Endpoint::Withdraw(token),
        "application/json",
        Some(REQUEST_TIMEOUT),
        |_| Ok::<_, super::FetchError>(()),
    )
    .map_err(|_| SignInError)
}

struct BrowserConnection {
    stream: TcpStream,
    headers: Vec<u8>,
    opened: Instant,
}

impl BrowserConnection {
    const HEADER_LIMIT: usize = 65536;

    // Browsers can open speculative connections. Read each without holding up the others.
    fn ready(&mut self) -> bool {
        if self.opened.elapsed() >= Duration::from_secs(2) {
            self.headers.clear();
            return true;
        }
        let mut buffer = [0; 1024];
        // Takes everything that has arrived. The pause between two calls can last much longer
        // than asked for, so one block per call could run into the limit above.
        while self.headers.len() < Self::HEADER_LIMIT {
            match self.stream.read(&mut buffer) {
                Ok(0) => return true,
                Ok(count) => {
                    self.headers.extend_from_slice(&buffer[..count]);
                    if self.headers.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                        return true;
                    }
                }
                Err(error) => return error.kind() != io::ErrorKind::WouldBlock,
            }
        }
        self.headers.clear();
        true
    }

    fn target(&self, redirect: &Url) -> Option<Url> {
        if self.headers.len() > Self::HEADER_LIMIT || !self.headers.ends_with(b"\r\n\r\n") {
            return None;
        }
        let request = std::str::from_utf8(&self.headers)
            .ok()?
            .split_once("\r\n")?
            .0;
        let path = request.strip_prefix("GET ")?.strip_suffix(" HTTP/1.1")?;
        let url = redirect.join(path).ok()?;
        (path.starts_with('/') && url.origin() == redirect.origin()).then_some(url)
    }

    fn reply(&mut self, status: &str, message: &str) {
        let _sent = write!(
            self.stream,
            "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{message}",
            message.len()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{LichessSignIn, SignInOutcome};
    use std::io::{self, Read as _, Write as _};
    use std::net::SocketAddr;
    use std::net::TcpStream;
    use std::time::Duration;

    fn browser(address: SocketAddr, path: &str) -> io::Result<String> {
        let mut connection = TcpStream::connect(address)?;
        connection.set_read_timeout(Some(Duration::from_secs(2)))?;
        write!(connection, "GET {path} HTTP/1.1\r\nHost: {address}\r\n\r\n")?;
        let mut reply = String::new();
        connection.read_to_string(&mut reply)?;
        Ok(reply)
    }

    #[test]
    fn only_a_matching_callback_can_end_sign_in_even_with_a_silent_browser() -> io::Result<()> {
        let attempt = LichessSignIn::listen("io.github.example.chess")?;
        let address = attempt.listener.local_addr()?;
        let state = attempt.state.clone();
        let _silent = TcpStream::connect(address)?;
        let worker =
            std::thread::spawn(move || attempt.finish(Duration::from_secs(3), |_| unreachable!()));
        let mut oversized = TcpStream::connect(address)?;
        oversized.write_all(&vec![b'x'; 65_537])?;
        assert!(
            browser(address, &format!("/other?code=unused&state={state}"))?
                .starts_with("HTTP/1.1 404")
        );
        assert!(
            browser(address, "/oauth/callback?code=unused&state=wrong")?
                .starts_with("HTTP/1.1 400")
        );
        let reply = browser(
            address,
            &format!("/oauth/callback?state={state}&error=access_denied"),
        )?;
        assert!(reply.contains("Lichess did not connect the account."));
        assert!(!reply.contains(&state));
        assert_eq!(worker.join().unwrap()?, SignInOutcome::NotConnected);
        assert_eq!(
            TcpStream::connect(address).unwrap_err().kind(),
            io::ErrorKind::ConnectionRefused
        );
        Ok(())
    }

    #[test]
    fn callback_accepts_65536_header_bytes_and_rejects_one_more() -> io::Result<()> {
        let attempt = LichessSignIn::listen("io.github.example.chess")?;
        let address = attempt.listener.local_addr()?;
        let head = format!(
            "GET /oauth/callback?state={}&error=access_denied HTTP/1.1\r\nHost: {address}\r\nCookie: local=",
            attempt.state
        );
        let worker =
            std::thread::spawn(move || attempt.finish(Duration::from_secs(8), |_| unreachable!()));
        for size in [65537, 65536] {
            let mut connection = TcpStream::connect(address)?;
            connection.set_read_timeout(Some(Duration::from_secs(4)))?;
            let padding = "a".repeat(size - head.len() - 4);
            write!(connection, "{head}{padding}\r\n\r\n")?;
            let mut reply = String::new();
            match connection.read_to_string(&mut reply) {
                Err(error) if error.kind() == io::ErrorKind::ConnectionReset => {}
                result => {
                    result?;
                }
            }
            if size == 65537 {
                assert_eq!(reply, "");
            } else {
                assert_eq!(reply.split("\r\n").next(), Some("HTTP/1.1 200 OK"));
            }
        }
        assert_eq!(worker.join().unwrap()?, SignInOutcome::NotConnected);
        Ok(())
    }

    #[test]
    fn timeout_and_cancel_release_the_callback_port_with_an_unfinished_request() -> io::Result<()> {
        for cancelled in [false, true] {
            let attempt = LichessSignIn::listen("io.github.example.chess")?;
            let address = attempt.listener.local_addr()?;
            let _silent = TcpStream::connect(address)?;
            if cancelled {
                assert!(attempt.control().cancel());
            }
            assert_eq!(
                attempt.finish(Duration::from_millis(40), |_| unreachable!())?,
                SignInOutcome::NotConnected
            );
            assert_eq!(
                TcpStream::connect(address).unwrap_err().kind(),
                io::ErrorKind::ConnectionRefused
            );
        }
        Ok(())
    }
}
