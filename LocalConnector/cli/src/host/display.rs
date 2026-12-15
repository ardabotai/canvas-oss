//! Native thin-display metrics use the browser display contract (CSS px + DPR).
use crate::Error;
use serde_json::{json, Value};

pub fn metrics(display: &Value) -> Result<Value, Error> {
    let size = |key: &str| -> Result<(u64, u64), Error> {
        let dimension = |axis: &str| {
            display[key][axis]
                .as_u64()
                .filter(|n| (1..=16384).contains(n))
                .ok_or_else(|| Error::message("invalid_display"))
        };
        Ok((dimension("width")?, dimension("height")?))
    };
    let (width, height) = size("container")?;
    let (screen_width, screen_height) = size("screen")?;
    let backing = size("suggestedBackingStore")?;
    let dpr = display["devicePixelRatio"]
        .as_f64()
        .filter(|n| n.is_finite() && (0.25..=8.0).contains(n))
        .ok_or_else(|| Error::message("invalid_display"))?;
    if size("viewport")? != (width, height)
        || backing
            != (
                (width as f64 * dpr).round() as u64,
                (height as f64 * dpr).round() as u64,
            )
        || !display["physicalDpi"].is_null()
    {
        return Err(Error::message("invalid_display"));
    }
    Ok(
        json!({"width":width,"height":height,"screenWidth":screen_width,"screenHeight":screen_height,"deviceScaleFactor":dpr,"mobile":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_density_and_portrait_are_css_metrics() {
        let mut d = json!({"container":{"width":540,"height":936},"viewport":{"width":540,"height":936},"screen":{"width":540,"height":960},"devicePixelRatio":2,"suggestedBackingStore":{"width":1080,"height":1872},"physicalDpi":null});
        let m = metrics(&d).unwrap();
        assert_eq!(m["width"], 540);
        assert_eq!(m["height"], 936);
        assert_eq!(m["deviceScaleFactor"], 2.0);
        d["container"]["height"] = json!(960);
        assert!(metrics(&d).is_err());
        d["container"]["height"] = json!(936);
        d["devicePixelRatio"] = json!(0);
        assert!(metrics(&d).is_err());
    }
}
