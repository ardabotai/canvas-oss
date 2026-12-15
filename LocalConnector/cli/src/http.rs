use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde_json::Value;

use crate::error::Error;

pub trait HttpClient {
    fn post_json(&self, url: &str, body: Value, bearer: Option<&str>) -> Result<Value, Error>;
}

pub struct ReqwestHttp {
    client: Client,
}

impl ReqwestHttp {
    pub fn new() -> Result<Self, Error> {
        let client = Client::builder()
            .timeout(Duration::from_secs(35))
            .redirect(Policy::none())
            .use_rustls_tls()
            .build()
            .map_err(|err| Error::message(err.to_string()))?;
        Ok(Self { client })
    }
}

impl HttpClient for ReqwestHttp {
    fn post_json(&self, url: &str, body: Value, bearer: Option<&str>) -> Result<Value, Error> {
        let mut request = self
            .client
            .post(url)
            .header("content-type", "application/json")
            .json(&body);
        if let Some(token) = bearer {
            request = request.bearer_auth(token);
        }
        let response = request
            .send()
            .map_err(|err| Error::message(err.to_string()))?;
        let status = response.status();
        match response.json::<Value>() {
            Ok(value) if value.get("ok").and_then(Value::as_bool).is_some() => Ok(value),
            Ok(value) if status.is_success() => Ok(value),
            _ if !status.is_success() => Err(Error::message(format!(
                "Canvas request failed (HTTP {status}); inspect status before retrying mutations."
            ))),
            _ => Err(Error::message("Invalid Canvas response.")),
        }
    }
}
