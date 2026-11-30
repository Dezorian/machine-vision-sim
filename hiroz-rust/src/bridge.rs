use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use crate::messages::{LabelImage, ParcelResult, SceneConfig, SceneSnapshot};
use crate::sensors::SensorCache;
use hiroz::{Builder, Result, context::ZContextBuilder};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream, tcp::{OwnedReadHalf, OwnedWriteHalf}},
    sync::{broadcast, mpsc, Mutex as AsyncMutex},
};

pub struct BridgeOptions {
    pub router: String,
    pub scene_topic: String,
    pub config_topic: String,
    pub addr: String,
    pub label_topic: String,
    pub parcel_topic: String,
}

const CORS: &str = concat!(
    "Access-Control-Allow-Origin: *\r\n",
    "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n",
    "Access-Control-Allow-Headers: content-type\r\n",
);

type HttpResult = Result<()>;

pub async fn run_bridge(opts: BridgeOptions) -> Result<()> {
    let ctx = ZContextBuilder::default()
        .with_mode("client")
        .with_connect_endpoints([opts.router.as_str()])
        .build()?;
    let node = ctx.create_node("conveyor_bridge").build()?;
    let zsub_scene = node.create_sub::<SceneSnapshot>(&opts.scene_topic).build()?;
    let zpub_config = node.create_pub::<SceneConfig>(&opts.config_topic).build()?;
    let zpub_label = node.create_pub::<LabelImage>(&opts.label_topic).build()?;
    let zpub_parcel = node.create_pub::<ParcelResult>(&opts.parcel_topic).build()?;

    let (scene_tx, _) = broadcast::channel::<Arc<SceneSnapshot>>(16);
    let (config_tx, mut config_rx) = mpsc::channel::<SceneConfig>(32);
    let (label_tx, mut label_rx) = mpsc::channel::<Arc<LabelImage>>(8);
    let (parcel_tx, mut parcel_rx) = mpsc::channel::<Arc<ParcelResult>>(8);
    let label_cache: Arc<Mutex<Option<Arc<LabelImage>>>> = Arc::new(Mutex::new(None));
    // Latest parcel result overall plus one per camera, so the viewer can
    // show the recognition of the camera it is looking at.
    let parcel_cache: Arc<Mutex<Option<Arc<ParcelResult>>>> = Arc::new(Mutex::new(None));
    let parcel_cameras: Arc<Mutex<HashMap<u64, Arc<ParcelResult>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let sensor_cache = Arc::new(AsyncMutex::new(SensorCache::default()));

    let scene_forwarder = scene_tx.clone();
    tokio::spawn(async move {
        loop {
            match zsub_scene.async_recv().await {
                Ok(snapshot) => {
                    let _ = scene_forwarder.send(Arc::new(snapshot));
                }
                Err(err) => {
                    eprintln!("[bridge] scene receive failed: {err}");
                    break;
                }
            }
        }
    });

    tokio::spawn(async move {
        while let Some(config) = config_rx.recv().await {
            if let Err(err) = zpub_config.async_publish(&config).await {
                eprintln!("[bridge] config publish failed: {err}");
            }
        }
    });

    tokio::spawn(async move {
        while let Some(label) = label_rx.recv().await {
            if let Err(err) = zpub_label.async_publish(label.as_ref()).await {
                eprintln!("[bridge] label image publish failed: {err}");
            }
        }
    });

    tokio::spawn(async move {
        while let Some(parcel) = parcel_rx.recv().await {
            if let Err(err) = zpub_parcel.async_publish(parcel.as_ref()).await {
                eprintln!("[bridge] parcel result publish failed: {err}");
            }
        }
    });

    let listener = TcpListener::bind(opts.addr.as_str()).await?;
    println!(
        "Bridge on http://{}: SSE /scene, POST /config, POST /label_image, GET /label_image/latest, GET /sensors, POST /parcel, GET /parcel/latest",
        opts.addr
    );

    loop {
        let (stream, peer) = listener.accept().await?;
        let scene_tx = scene_tx.clone();
        let config_tx = config_tx.clone();
        let label_tx = label_tx.clone();
        let label_cache = label_cache.clone();
        let parcel_tx = parcel_tx.clone();
        let parcel_cache = parcel_cache.clone();
        let parcel_cameras = parcel_cameras.clone();
        let sensor_cache = sensor_cache.clone();
        tokio::spawn(async move {
            if let Err(err) = handle_connection(
                stream,
                scene_tx,
                config_tx,
                label_tx,
                label_cache,
                parcel_tx,
                parcel_cache,
                parcel_cameras,
                sensor_cache,
            )
            .await
            {
                eprintln!("[bridge] {peer}: {err}");
            }
        });
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    stream: TcpStream,
    scene_tx: broadcast::Sender<Arc<SceneSnapshot>>,
    config_tx: mpsc::Sender<SceneConfig>,
    label_tx: mpsc::Sender<Arc<LabelImage>>,
    label_cache: Arc<Mutex<Option<Arc<LabelImage>>>>,
    parcel_tx: mpsc::Sender<Arc<ParcelResult>>,
    parcel_cache: Arc<Mutex<Option<Arc<ParcelResult>>>>,
    parcel_cameras: Arc<Mutex<HashMap<u64, Arc<ParcelResult>>>>,
    sensor_cache: Arc<AsyncMutex<SensorCache>>,
) -> HttpResult {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let (method, path, query, content_length) = read_request(&mut reader).await?;

    match (method.as_str(), path.as_str()) {
        ("GET", "/scene") => serve_sse(&mut write, scene_tx).await,
        ("OPTIONS", "/scene" | "/config" | "/label_image" | "/label_image/latest" | "/sensors" | "/parcel" | "/parcel/latest") => {
            respond(&mut write, "204 No Content", "", "").await
        }
        ("GET", "/sensors") => {
            let force_refresh = query.split('&').any(|pair| pair == "refresh=1");
            let mut cache = sensor_cache.lock().await;
            match crate::sensors::sensors_json(&mut cache, force_refresh).await {
                Ok((json, refreshed)) => {
                    let header = if refreshed {
                        "Content-Type: application/json\r\nX-Sensors-Refreshed: true\r\n"
                    } else {
                        "Content-Type: application/json\r\n"
                    };
                    respond(&mut write, "200 OK", header, &json).await
                }
                Err(err) => {
                    respond(
                        &mut write,
                        "502 Bad Gateway",
                        "Content-Type: text/plain\r\n",
                        &format!("cannot load sensor list: {err}"),
                    )
                    .await
                }
            }
        }
        ("GET", "/label_image/latest") => {
            let latest = label_cache.lock().ok().and_then(|guard| guard.clone());
            match latest {
                Some(label) => {
                    let json = serde_json::to_string(label.as_ref())?;
                    respond(&mut write, "200 OK", "Content-Type: application/json\r\n", &json).await
                }
                None => {
                    respond(
                        &mut write,
                        "404 Not Found",
                        "Content-Type: text/plain\r\n",
                        "no label image yet",
                    )
                    .await
                }
            }
        }
        ("GET", "/parcel/latest") => {
            // ?camera=N returns the latest result of that camera only.
            let camera_id = query
                .split('&')
                .find_map(|pair| pair.strip_prefix("camera="))
                .and_then(|value| value.parse::<u64>().ok());
            let latest = match camera_id {
                Some(id) => parcel_cameras.lock().ok().and_then(|guard| guard.get(&id).cloned()),
                None => parcel_cache.lock().ok().and_then(|guard| guard.clone()),
            };
            match latest {
                Some(parcel) => {
                    let json = serde_json::to_string(parcel.as_ref())?;
                    respond(&mut write, "200 OK", "Content-Type: application/json\r\n", &json).await
                }
                None => {
                    respond(
                        &mut write,
                        "404 Not Found",
                        "Content-Type: text/plain\r\n",
                        "no parcel result yet",
                    )
                    .await
                }
            }
        }
        ("POST", "/parcel") => {
            let mut body = vec![0_u8; content_length];
            reader.read_exact(&mut body).await?;
            let parcel: ParcelResult = match serde_json::from_slice(&body) {
                Ok(parcel) => parcel,
                Err(err) => {
                    return respond(
                        &mut write,
                        "400 Bad Request",
                        "Content-Type: text/plain\r\n",
                        &format!("invalid ParcelResult: {err}"),
                    )
                    .await;
                }
            };
            let parcel = Arc::new(parcel);
            if let Ok(mut cache) = parcel_cache.lock() {
                *cache = Some(parcel.clone());
            }
            if let Ok(mut cameras) = parcel_cameras.lock() {
                cameras.insert(parcel.camera_id, parcel.clone());
            }
            if parcel_tx.send(parcel).await.is_err() {
                return respond(
                    &mut write,
                    "503 Service Unavailable",
                    "Content-Type: text/plain\r\n",
                    "parcel publisher unavailable",
                )
                .await;
            }
            respond(
                &mut write,
                "200 OK",
                "Content-Type: application/json\r\n",
                "{\"ok\":true}",
            )
            .await
        }
        ("POST", "/label_image") => {
            let mut body = vec![0_u8; content_length];
            reader.read_exact(&mut body).await?;
            let label: LabelImage = match serde_json::from_slice(&body) {
                Ok(label) => label,
                Err(err) => {
                    return respond(
                        &mut write,
                        "400 Bad Request",
                        "Content-Type: text/plain\r\n",
                        &format!("invalid LabelImage: {err}"),
                    )
                    .await;
                }
            };
            let label = Arc::new(label);
            if let Ok(mut cache) = label_cache.lock() {
                *cache = Some(label.clone());
            }
            if label_tx.send(label).await.is_err() {
                return respond(
                    &mut write,
                    "503 Service Unavailable",
                    "Content-Type: text/plain\r\n",
                    "label publisher unavailable",
                )
                .await;
            }
            respond(
                &mut write,
                "200 OK",
                "Content-Type: application/json\r\n",
                "{\"ok\":true}",
            )
            .await
        }
        ("POST", "/config") => {
            let mut body = vec![0_u8; content_length];
            reader.read_exact(&mut body).await?;
            let config: SceneConfig = match serde_json::from_slice(&body) {
                Ok(config) => config,
                Err(err) => {
                    return respond(
                        &mut write,
                        "400 Bad Request",
                        "Content-Type: text/plain\r\n",
                        &format!("invalid SceneConfig: {err}"),
                    )
                    .await;
                }
            };
            match config_tx.send(config).await {
                Ok(()) => {
                    respond(
                        &mut write,
                        "200 OK",
                        "Content-Type: application/json\r\n",
                        "{\"ok\":true}",
                    )
                    .await
                }
                Err(_) => {
                    respond(
                        &mut write,
                        "503 Service Unavailable",
                        "Content-Type: text/plain\r\n",
                        "config publisher unavailable",
                    )
                    .await
                }
            }
        }
        _ => {
            respond(
                &mut write,
                "404 Not Found",
                "Content-Type: text/plain\r\n",
                "not found",
            )
            .await
        }
    }
}

async fn read_request(
    reader: &mut BufReader<OwnedReadHalf>,
) -> std::io::Result<(String, String, String, usize)> {
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "empty request",
        ));
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let path = target.split('?').next().unwrap_or("").to_string();
    let query = target.split_once('?').map(|(_, q)| q.to_string()).unwrap_or_default();

    let mut content_length = 0_usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).await? == 0 {
            break;
        }
        if line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }

    Ok((method, path, query, content_length))
}

async fn serve_sse(write: &mut OwnedWriteHalf, scene_tx: broadcast::Sender<Arc<SceneSnapshot>>) -> HttpResult {
    write
        .write_all(
            format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: text/event-stream\r\n\
                 Cache-Control: no-cache\r\n\
                 Connection: keep-alive\r\n\
                 {CORS}\r\n"
            )
            .as_bytes(),
        )
        .await?;
    write.flush().await?;

    let mut rx = scene_tx.subscribe();
    loop {
        match rx.recv().await {
            Ok(snapshot) => {
                let json = serde_json::to_string(snapshot.as_ref())?;
                write.write_all(format!("data: {json}\n\n").as_bytes()).await?;
                write.flush().await?;
            }
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
    Ok(())
}

async fn respond(
    write: &mut OwnedWriteHalf,
    status: &str,
    extra_headers: &str,
    body: &str,
) -> HttpResult {
    let header = format!(
        "HTTP/1.1 {status}\r\n{CORS}{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.as_bytes().len()
    );
    write.write_all(header.as_bytes()).await?;
    write.write_all(body.as_bytes()).await?;
    write.flush().await?;
    Ok(())
}
