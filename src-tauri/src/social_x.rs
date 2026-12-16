//! X's public-client OAuth flow and user-authorized image posts.

use serde::{de::DeserializeOwned, Deserialize};
use serde_json::json;
use std::io::Read;
use std::time::Duration;

pub(crate) const AUTHORIZE_URL: &str = "https://x.com/i/oauth2/authorize";
pub(crate) const SCOPES: &str = "tweet.read tweet.write users.read media offline.access";

const ORIGIN: &str = "https://api.x.com";
const MAX_RESPONSE_BYTES: u64 = 64 * 1024;
const NO_CONFIRMATION: &str =
    "X didn’t confirm the post. Check your X profile before trying again.";

pub(crate) struct Tokens {
    pub(crate) access_token: String,
    pub(crate) refresh_token: String,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
pub(crate) struct Profile {
    pub(crate) id: String,
    pub(crate) username: String,
}

#[derive(Deserialize)]
struct Data<T> {
    data: T,
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
struct Deleted {
    deleted: bool,
}

pub(crate) struct Client {
    http: ureq::Agent,
    origin: String,
}

impl Client {
    pub(crate) fn new() -> Self {
        Self::at(ORIGIN)
    }

    fn at(origin: &str) -> Self {
        Self {
            http: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(15))
                .redirects(0)
                .build(),
            origin: origin.to_owned(),
        }
    }

    pub(crate) fn exchange(
        &self,
        client_id: &str,
        code: &str,
        verifier: &str,
        redirect: &str,
    ) -> Result<Tokens, String> {
        self.token(
            &[
                ("grant_type", "authorization_code"),
                ("client_id", client_id),
                ("code", code),
                ("code_verifier", verifier),
                ("redirect_uri", redirect),
            ],
            None,
            "X couldn’t finish connecting. Try connecting again in Settings.",
        )
    }

    pub(crate) fn refresh(&self, client_id: &str, refresh_token: &str) -> Result<Tokens, String> {
        self.token(
            &[
                ("grant_type", "refresh_token"),
                ("client_id", client_id),
                ("refresh_token", refresh_token),
            ],
            Some(refresh_token),
            "X couldn’t renew the connection. Reconnect X in Settings.",
        )
    }

    fn token(
        &self,
        fields: &[(&str, &str)],
        previous_refresh: Option<&str>,
        failure: &str,
    ) -> Result<Tokens, String> {
        let response = self
            .http
            .post(&format!("{}/2/oauth2/token", self.origin))
            .send_form(fields);
        let token: TokenResponse = read_json(response, failure)?;
        let refresh_token = token
            .refresh_token
            .or_else(|| previous_refresh.map(str::to_owned))
            .filter(|token| !token.is_empty())
            .ok_or(failure)?;
        if token.access_token.is_empty() || token.expires_in == 0 {
            return Err(failure.into());
        }
        Ok(Tokens {
            access_token: token.access_token,
            refresh_token,
        })
    }

    pub(crate) fn revoke(&self, client_id: &str, refresh_token: &str) -> Result<(), String> {
        let response = self
            .http
            .post(&format!("{}/2/oauth2/revoke", self.origin))
            .send_form(&[("client_id", client_id), ("token", refresh_token)]);
        checked_response(response, "X couldn’t confirm that access was revoked.")?;
        Ok(())
    }

    pub(crate) fn profile(&self, access: &str) -> Result<Profile, String> {
        let failure = "X couldn’t confirm which account connected. Try connecting again.";
        let profile =
            read_json::<Data<Profile>>(self.request("GET", "/2/users/me", access).call(), failure)?
                .data;
        if !valid_id(&profile.id)
            || profile.username.is_empty()
            || !profile
                .username
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(failure.into());
        }
        Ok(profile)
    }

    pub(crate) fn upload(&self, access: &str, base64_png: &str) -> Result<String, String> {
        let response = self
            .request("POST", "/2/media/upload", access)
            .send_json(json!({ "media": base64_png, "media_category": "tweet_image" }));
        read_id(response, "X couldn’t upload this image.")
    }

    pub(crate) fn publish(
        &self,
        access: &str,
        media_id: &str,
        text: &str,
    ) -> Result<String, String> {
        let response = self
            .request("POST", "/2/tweets", access)
            .send_json(json!({ "text": text, "media": { "media_ids": [media_id] } }));
        let failure = if matches!(response, Err(ureq::Error::Status(400 | 413 | 422, _))) {
            "X rejected this post. Check the text and image before trying again."
        } else {
            NO_CONFIRMATION
        };
        read_id(response, failure)
    }

    pub(crate) fn delete(&self, access: &str, post_id: &str) -> Result<(), String> {
        if !valid_id(post_id) {
            return Err("This X post couldn’t be identified.".into());
        }
        let failure = "X couldn’t confirm that the post was deleted.";
        let response = self
            .request("DELETE", &format!("/2/tweets/{post_id}"), access)
            .call();
        // A post already removed on X needs no further action on retry.
        if matches!(response, Err(ureq::Error::Status(404, _))) {
            return Ok(());
        }
        if read_json::<Data<Deleted>>(response, failure)?.data.deleted {
            Ok(())
        } else {
            Err(failure.into())
        }
    }

    fn request(&self, method: &str, path: &str, access: &str) -> ureq::Request {
        self.http
            .request(method, &format!("{}{path}", self.origin))
            .set("Authorization", &format!("Bearer {access}"))
    }
}

fn valid_id(id: &str) -> bool {
    (1..=19).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

fn read_id(response: Result<ureq::Response, ureq::Error>, failure: &str) -> Result<String, String> {
    let id = read_json::<Data<Id>>(response, failure)?.data.id;
    if valid_id(&id) {
        Ok(id)
    } else {
        Err(failure.into())
    }
}

fn read_json<T: DeserializeOwned>(
    response: Result<ureq::Response, ureq::Error>,
    failure: &str,
) -> Result<T, String> {
    let response = checked_response(response, failure)?;
    serde_json::from_reader(response.into_reader().take(MAX_RESPONSE_BYTES))
        .map_err(|_| failure.into())
}

fn checked_response(
    response: Result<ureq::Response, ureq::Error>,
    failure: &str,
) -> Result<ureq::Response, String> {
    let message = match response {
        Ok(response) if (200..300).contains(&response.status()) => return Ok(response),
        Err(ureq::Error::Status(401, _)) => {
            "X no longer accepts this connection. Reconnect X in Settings."
        }
        Err(ureq::Error::Status(402, _)) => "The X developer app has no API credits.",
        Err(ureq::Error::Status(403, _)) => {
            "X didn’t allow this action. Check the account and X app permissions."
        }
        Err(ureq::Error::Status(429, _)) => "X is limiting requests. Try again later.",
        _ => failure,
    };
    Err(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    fn serve(replies: Vec<(&str, String)>) -> (Client, mpsc::Receiver<String>) {
        let replies: Vec<_> = replies
            .into_iter()
            .map(|(status, body)| {
                format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            })
            .collect();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = Client::at(&format!("http://{}", listener.local_addr().unwrap()));
        let (sent, received) = mpsc::channel();
        // one-shot: the fake provider answers its finite sequence of requests.
        std::thread::spawn(move || {
            for reply in replies {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(&mut socket);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut headers).unwrap() > 0);
                }
                let length: usize = headers
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("Content-Length"))
                    .map_or(0, |(_, value)| value.trim().parse().unwrap());
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                sent.send(headers + std::str::from_utf8(&body).unwrap())
                    .unwrap();
                socket.write_all(reply.as_bytes()).unwrap();
            }
        });
        (client, received)
    }

    fn next(requests: &mpsc::Receiver<String>) -> String {
        requests.recv_timeout(Duration::from_secs(5)).unwrap()
    }

    #[test]
    fn public_client_exchanges_and_rotates_a_refresh_token() {
        let (client, requests) = serve(vec![
            (
                "200 OK",
                json!({"access_token":"first", "refresh_token":"old", "expires_in":7200})
                    .to_string(),
            ),
            (
                "200 OK",
                json!({"access_token":"second", "refresh_token":"new", "expires_in":7200})
                    .to_string(),
            ),
            ("200 OK", String::new()),
        ]);
        let tokens = client
            .exchange(
                "public",
                "a+b",
                "verifier",
                "http://127.0.0.1:5000/callback",
            )
            .unwrap();
        assert_eq!(tokens.access_token, "first");
        assert_eq!(tokens.refresh_token, "old");
        let request = next(&requests);
        assert!(request.starts_with("POST /2/oauth2/token HTTP/1.1\r\n"));
        assert!(request.ends_with("grant_type=authorization_code&client_id=public&code=a%2Bb&code_verifier=verifier&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback"));
        let tokens = client.refresh("public", &tokens.refresh_token).unwrap();
        assert_eq!(tokens.access_token, "second");
        assert_eq!(tokens.refresh_token, "new");
        assert!(next(&requests)
            .ends_with("grant_type=refresh_token&client_id=public&refresh_token=old"));
        client.revoke("public", &tokens.refresh_token).unwrap();
        let request = next(&requests);
        assert!(request.starts_with("POST /2/oauth2/revoke HTTP/1.1\r\n"));
        assert!(request.ends_with("client_id=public&token=new"));
    }

    #[test]
    fn publishes_the_uploaded_image_and_plain_text_as_one_post() {
        let (client, requests) = serve(vec![
            (
                "200 OK",
                json!({"data":{"id":"1","username":"example"}}).to_string(),
            ),
            ("200 OK", json!({"data":{"id":"2"}}).to_string()),
            ("201 Created", json!({"data":{"id":"3"}}).to_string()),
            ("200 OK", json!({"data":{"deleted":true}}).to_string()),
            ("404 Not Found", String::new()),
        ]);
        let profile = client.profile("token").unwrap();
        assert_eq!(profile.id, "1");
        assert_eq!(profile.username, "example");
        assert!(next(&requests).starts_with("GET /2/users/me HTTP/1.1\r\n"));
        let media = client.upload("token", "AA==").unwrap();
        let request = next(&requests);
        assert!(request.starts_with("POST /2/media/upload HTTP/1.1\r\n"));
        assert!(request.contains("Authorization: Bearer token\r\n"));
        let body: serde_json::Value =
            serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body, json!({"media":"AA==","media_category":"tweet_image"}));
        let post = client.publish("token", &media, "Hello\n*world*").unwrap();
        let request = next(&requests);
        assert!(request.starts_with("POST /2/tweets HTTP/1.1\r\n"));
        let body: serde_json::Value =
            serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            body,
            json!({"media":{"media_ids":["2"]},"text":"Hello\n*world*"})
        );
        client.delete("token", &post).unwrap();
        client.delete("token", &post).unwrap();
        for _ in 0..2 {
            assert!(next(&requests).starts_with("DELETE /2/tweets/3 HTTP/1.1\r\n"));
        }
    }

    #[test]
    fn reports_confirmed_rejections_and_ambiguous_failures_without_provider_data() {
        for (status, message) in [
            (
                "422 Unprocessable Entity",
                "X rejected this post. Check the text and image before trying again.",
            ),
            ("503 Service Unavailable", NO_CONFIRMATION),
        ] {
            let (client, requests) = serve(vec![(
                status,
                json!({"detail":"private request data"}).to_string(),
            )]);
            assert_eq!(
                client.publish("token", "1", "caption").unwrap_err(),
                message
            );
            assert!(next(&requests).starts_with("POST /2/tweets HTTP/1.1\r\n"));
        }
    }
}
