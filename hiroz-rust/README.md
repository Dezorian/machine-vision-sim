# Hiroz conveyor sim

Rust/Zenoh side of the uConsole conveyor demo. It is the source of truth for
the scene: the sim owns boxes, motion, camera/scale state, the scale reading,
box label data, and camera trigger settings; the browser renders snapshots and
publishes editor changes back. It uses
[Hiroz](https://github.com/ZettaScaleLabs/hiroz) 0.2.1 message types over a
Zenoh router.

## Run

From this directory:

```bash
# Build the Rust image (slow the first time on CM4: ~25-35 min)
docker compose build

# Router + HTTP bridge + ONNX OCR service, then the sim publisher
docker compose up -d
docker compose --profile tools up -d app   # sim publisher at 60 Hz
```

The OCR service (built from `../ocr`) starts with the same `docker compose up
-d`: it polls the bridge for trigger crops, runs RapidOCR (ONNX Runtime) plus
zxing-cpp barcode/QR decoding and ISO country recognition, and posts parcel
results back to the bridge.

The bridge listens on `http://<uconsole-ip>:8765`:

- `GET /scene` — SSE stream of `SceneSnapshot` JSON (CORS enabled)
- `POST /config` — JSON `SceneConfig` from the browser editor
- `POST /label_image` — JSON `LabelImage` crop from the browser's camera trigger
- `GET /label_image/latest` — latest `LabelImage` JSON, or HTTP 404 if none yet
- `GET /sensors` — standard sensor list scraped from the Kowa lens calculator
  (cached 24 h; `?refresh=1` forces a re-read)
- `POST /parcel` — JSON `ParcelResult` from the OCR service
- `GET /parcel/latest` — latest `ParcelResult` JSON, or HTTP 404 if none yet

The router REST/UI is at `http://<uconsole-ip>:8000`; Zenoh clients use
`tcp/<uconsole-ip>:7447`.

To watch snapshots from a terminal:

```bash
docker compose --profile tools run --rm app monitor
```

`ZENOH_ROUTER` is preset to `tcp/zenoh:7447` inside Compose. Outside Compose,
pass `--router tcp/127.0.0.1:7447` or set the same environment variable.

Useful options:

```bash
hiroz-conveyor sim --help
hiroz-conveyor sim --hz 20 --speed 0.75 --spawn-interval 1.2
hiroz-conveyor sim --labels-file /path/to/labels.txt
hiroz-conveyor bridge --addr 0.0.0.0:8765 --label-topic /conveyor/label_image
hiroz-conveyor monitor --topic /conveyor/scene
```

The sim logs its achieved publish rate once per second. Measured on the
uConsole: the Zenoh publisher is stable through `--hz 32000` (requesting 64 kHz
degrades to roughly 50-57 kHz), but the SSE bridge saturates near 5.8k
snapshots/s (~11 MB/s). Compose therefore runs the viewer sim at 60 Hz so each
snapshot lands near one display frame; no interpolation is needed at that rate.

## Topic and messages

Topics: `/conveyor/scene` (sim → bridge/browser), `/conveyor/config`
(browser/bridge → sim), `/conveyor/label_image` (bridge → ROS2 for cropped
OCR frames), and `/conveyor/parcel` (bridge → ROS2 for OCR results).

Custom messages live in `src/messages.rs`:

| Type | Fields |
|---|---|
| `conveyor_demo/msg/Vec3` | `x`, `y`, `z` |
| `conveyor_demo/msg/BoxState` | `id`, `pose`, `rot_deg`, `size`, `weight_kg`, `label_side`, `label_seed`, `country_code`, `barcode`, `order_number` |
| `conveyor_demo/msg/CameraState` | `pose`, `rot_deg`, `fov_y_deg`, `fov_x_deg`, `fov_distance`, `fov_extension_m`, `shutter_ms` (for older clients) |
| `conveyor_demo/msg/CameraConfig` | `id`, `name`, `pose`, `rot_deg`, `size`, `fov_y_m`, `fov_x_m`, `fov_distance`, `fov_extension_m`, `trigger_anchor`, `trigger_offset`, `shutter_ms`, `sensor_name`, `sensor_px_x`, `sensor_px_y`, `pixel_size_um` |
| `conveyor_demo/msg/SceneConfig` | conveyor/camera/scale/sink/box poses and sizes, `sensor_y`, `cameras`, FOV footprint, `shutter_ms`, spawner settings, `paused`, `config_seq`, `spawn_seq`, `reset_seq`, `box_overrides`, `despawn_ids` |
| `conveyor_demo/msg/SceneSnapshot` | `stamp_sec`, `conveyor_speed`, `camera`, `cameras`, `scale_pose`, `scale_kg`, `config`, `boxes` |
| `conveyor_demo/msg/LabelImage` | `stamp_sec`, `camera_id`, `box_id`, `trigger_anchor`, `trigger_offset`, `trigger_y`, `image_encoding`, `image_width`, `image_height`, `image_b64` |
| `conveyor_demo/msg/ParcelResult` | `stamp_sec`, `recognized_at`, `camera_id`, `box_id`, `order_number`, `barcode`, `barcode_format`, `weight_kg`, `country_code`, `country_name`, `ocr_text`, `ocr_engine` |

`SceneSnapshot.config` is the authoritative copy of every editable static
setting. The browser sends `SceneConfig` on every edit; `config_seq` lets it
ignore stale snapshots until the sim echoes that edit. `spawn_seq` and
`reset_seq` are edge-triggered in the sim, `box_overrides` carries a
selected box's pose/size edit, and `despawn_ids` asks the sim to remove those
boxes. `cameras` is the authoritative editable camera
list; the classic `camera`/`camera_*` fields mirror `cameras[0]`, and a config
without `cameras` gets one synthesized from those fields. `fov_distance` is the
range at which `fov_y_m`/`fov_x_m` are measured; `fov_extension_m` is the length
of the drawn FOV pyramid from the camera (default 1.2 m, clamped to at least
`fov_distance`). `shutter_ms` is the one-frame exposure (default 10 ms; larger
values are allowed) used to place the shutter-high window around a trigger.
The sensor fields (`sensor_name`, `sensor_px_x`, `sensor_px_y`,
`pixel_size_um`) carry the camera's image format; the browser renders the
PiP view and trigger crops at `sensor_px_x × sensor_px_y`, keeps the FOV
X/Y ratio locked to that pixel ratio, and serves a standard sensor list from
the Kowa lens calculator through `GET /sensors`. Legacy configs without
pixels get them derived from the FOV ratio. `sensor_y` is the normally-open box sensor's world Y (default 0.5 m). The default
list has a top-down camera (id 1, `TOP`) and a side camera (id 2, `SIDE`) looking
exactly along +Y from box height, with a 1.5 m trigger offset so middle triggers
put the leading box edge at the camera. Names are editable in the sidebar; empty names get a `CAM <id>`
fallback in the sim. The sidebar's Delete controls remove an entry from
`cameras` or publish a box id in `despawn_ids`; the last camera is protected.

### Labels and triggers

Spawned boxes carry `label_side` (`0=+X`, `1=-X`, `2=+Y`, `3=-Y`; never
top/bottom), a deterministic `label_seed` used by the browser for blur/skew, and
the printed `country_code`, `barcode`, and `order_number`. Without
`--labels-file`, the sim generates these from its RNG. With it, each line is
`ORDER COUNTRY BARCODE`; lines are consumed in order and then fall back to RNG
generation.

`CameraConfig.trigger_anchor` is sanitised to `off`, `middle`, `begin`, or `end`;
anything else becomes `off`. With `T = sensor_y + trigger_offset` and box length
`L`, the acquisition box-center Y is `T - L/2` for `middle` (leading/+Y edge at
`T`), `T` for `begin` (box center at `T`), and `T + L/2` for `end` (trailing/−Y
edge at `T`). `shutter_ms` sets the high-window length to
`speed × shutter_ms / 1000` metres; the configured moment is its center for
`middle`, start for `begin`, and end for `end`. `trigger_offset` is metres past
`sensor_y`; the browser UI presents it in millimetres. The browser tracks box
centre and flank positions, fires once when that center crosses the configured
Y, and consumes the event even if label detection fails. On success it detects
near-white label pixels inside the projected label plane and POSTs only that
detected crop to `POST /label_image`. The bridge caches it in
`GET /label_image/latest` and publishes it as `LabelImage` on
`/conveyor/label_image`; `trigger_y` is the box center's world Y at capture and
`stamp_sec` is browser capture time.
The full PiP view is web-only and never enters that topic. The separate
`ros2_label_ocr` package consumes this contract.

Coordinates match the viewer: **X** across the belt, **Y** transport direction,
**Z** up. Box size is `(x=width, y=length, z=height)`. Weight is linear in box
volume from 1 kg (smallest allowed box) to 10 kg (largest allowed box).

## Build notes

- No Rust toolchain is installed on the host; the multi-stage `Dockerfile`
  builds with `rust:1.91-bookworm` and copies only the binary to a slim runtime.
- Rust 1.91 is required because a transitive Hiroz dependency uses syntax newer
  than Rust 1.85. `Cargo.lock` was generated with Cargo 1.91.
- The first full release build is slow on an ARM CM4; Cargo caches make later
  source-only rebuilds fast.

## Next steps

1. Rate measurements are done; keep the browser sim at 60 Hz and leave
   interpolation off unless a higher-rate viewer is needed.
2. ONNX OCR runs in the `ocr/` container (RapidOCR + zxing-cpp); the
   `ros2_label_ocr` scaffold could subscribe to `/conveyor/parcel` to reuse
   the results inside a ROS2 graph instead of re-running inference.
3. Optionally add `sensor_msgs/Image`/`CameraInfo` publishers for the PiP view.

