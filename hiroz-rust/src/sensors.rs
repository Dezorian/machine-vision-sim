// Standard machine-vision sensor list scraped from the Kowa lens calculator.
// The viewer is a static page and cannot fetch kowa.com directly (CORS), so the
// bridge downloads the calculator page, extracts the sensor model dropdown, and
// serves the result as JSON. Pixel counts are derived from the sensor mm
// dimensions divided by the pixel size, exactly like the calculator does.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const KOWA_LENS_CALCULATOR_URL: &str =
    "https://www.kowa-lenses.com/Industrial-Lenses/Industrial-Lenses/Lens-calculator/";

const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct SensorCache {
    json: Option<String>,
    fetched_unix_sec: u64,
    fetched_age: Option<std::time::Instant>,
}

fn now_unix_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn extract_attr<'a>(tag: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=\"");
    let start = tag.find(&needle)? + needle.len();
    let rest = &tag[start..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn parse_num(value: Option<&str>) -> Option<f64> {
    value?.trim().replace(',', ".").parse().ok()
}

// html unescape for the few entities Kowa uses in attribute values.
fn unescape(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
}

fn parse_sensors(html: &str) -> Vec<serde_json::Value> {
    let block_start = match html.find("name=\"sensor_model\"") {
        Some(index) => index,
        None => return Vec::new(),
    };
    let block_end = html[block_start..]
        .find("</select>")
        .map(|offset| block_start + offset)
        .unwrap_or(html.len());
    let block = &html[block_start..block_end];

    let mut sensors = Vec::new();
    let mut rest = block;
    while let Some(pos) = rest.find("<option") {
        rest = &rest[pos..];
        let tag_end = match rest.find('>') {
            Some(index) => index,
            None => break,
        };
        let tag = &rest[..tag_end];
        rest = &rest[tag_end..];

        let Some(value) = extract_attr(tag, "value") else { continue };
        if value == "default" {
            continue;
        }
        let name = value.split(" (Pixel").next().unwrap_or(value).trim();
        let Some((horizontal, vertical)) = parse_num(extract_attr(tag, "data-horizontal"))
            .zip(parse_num(extract_attr(tag, "data-vertical")))
        else {
            continue;
        };
        let Some(pixel_size) = parse_num(extract_attr(tag, "data-pixel-size")) else {
            continue;
        };
        if pixel_size <= 0.0 || horizontal <= 0.0 || vertical <= 0.0 {
            continue;
        }
        let image_circle = parse_num(extract_attr(tag, "data-image-circle")).unwrap_or(0.0);

        sensors.push(serde_json::json!({
            "name": unescape(name),
            "manufacturer": unescape(extract_attr(tag, "data-manu-name").unwrap_or("")),
            "pxX": (horizontal * 1000.0 / pixel_size).round() as u64,
            "pxY": (vertical * 1000.0 / pixel_size).round() as u64,
            "pixelSizeUm": pixel_size,
            "sensorMmX": horizontal,
            "sensorMmY": vertical,
            "imageCircleMm": image_circle,
        }));
    }

    sensors.sort_by(|a, b| {
        let (a, b) = (a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or(""));
        a.to_lowercase().cmp(&b.to_lowercase())
    });
    sensors
}

async fn fetch_kowa_sensors() -> Result<String, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (compatible; machine-vision-sim)")
        .timeout(FETCH_TIMEOUT)
        .build()
        .map_err(|err| format!("client build failed: {err}"))?;
    let response = client
        .get(KOWA_LENS_CALCULATOR_URL)
        .send()
        .await
        .map_err(|err| format!("kowa fetch failed: {err}"))?;
    let response = response
        .error_for_status()
        .map_err(|err| format!("kowa fetch failed: {err}"))?;
    let html = response
        .text()
        .await
        .map_err(|err| format!("kowa fetch failed: {err}"))?;

    let sensors = parse_sensors(&html);
    if sensors.len() < 10 {
        return Err(format!(
            "kowa page did not contain the sensor list (found {} entries)",
            sensors.len()
        ));
    }

    Ok(serde_json::json!({
        "source": "kowa-lens-calculator",
        "url": KOWA_LENS_CALCULATOR_URL,
        "fetched_unix_sec": now_unix_sec(),
        "count": sensors.len(),
        "sensors": sensors,
    })
    .to_string())
}

// Serve the cached list; refresh from Kowa when stale or when forced. A failed
// refresh falls back to the last good copy so the viewer keeps working.
pub async fn sensors_json(cache: &mut SensorCache, force_refresh: bool) -> Result<(String, bool), String> {
    let fresh = cache
        .fetched_age
        .is_some_and(|at| at.elapsed() < CACHE_TTL);
    if !force_refresh && fresh {
        return Ok((cache.json.clone().unwrap_or_default(), false));
    }

    match fetch_kowa_sensors().await {
        Ok(json) => {
            cache.json = Some(json.clone());
            cache.fetched_age = Some(std::time::Instant::now());
            cache.fetched_unix_sec = now_unix_sec();
            Ok((json, true))
        }
        Err(err) => {
            if let Some(json) = &cache.json {
                eprintln!("[bridge] sensor refresh failed ({err}); serving cached list");
                Ok((json.clone(), false))
            } else {
                Err(err)
            }
        }
    }
}
