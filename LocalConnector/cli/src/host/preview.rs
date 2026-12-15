//! Private preview capture via an isolated owned browser, never the live source.
use super::{cdp, chrome};
use crate::Error;
use serde_json::json;
use std::{path::Path, time::Duration};
pub fn capture(executable: &Path, url: &str, width: u64, height: u64) -> Result<Vec<u8>, Error> {
    let u = url::Url::parse(url).map_err(|_| Error::message("invalid_private_preview"))?;
    if u.origin().ascii_serialization() != "https://nova.ardabot.ai"
        || u.path() != "/preview"
        || u.fragment().is_none()
        || width == 0
        || height == 0
        || width > 4096
        || height > 2160
    {
        return Err(Error::message("invalid_private_preview"));
    }
    let mut browser = chrome::ChromeProcess::spawn(
        executable,
        chrome::temp_profile()?,
        chrome::extract_extension()?,
        false,
        "about:blank",
    )?;
    let result = (|| {
        let pipe = cdp::adopt_pipe(browser.read.take().unwrap(), browser.write.take().unwrap())?;
        let (_, page) = cdp::CdpSession::create_target(&pipe, "about:blank")?;
        pipe.send(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":width,"height":height+72,"deviceScaleFactor":1,"mobile":false}),
            page.session().as_deref(),
        )?;
        pipe.send(
            "Page.navigate",
            json!({"url":url}),
            page.session().as_deref(),
        )?;
        page.wait_function(
            "() => document.body?.innerText?.includes('Ready for review')",
            Duration::from_secs(25),
        )?;
        std::thread::sleep(Duration::from_millis(600));
        page.screenshot_jpeg(&json!({"x":0,"y":72,"width":width,"height":height}))
    })();
    browser.close();
    result
}
