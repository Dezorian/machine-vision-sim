# machine-vision-sim

A quick and easy way to setup camera and moving objects in a visual environment to test if your machine vision idea could work

## uConsole conveyor / camera FOV demo

A lightweight Three.js scene served from Docker. By default the Rust/Hiroz sim
is the source of truth: it owns boxes, motion, camera/scale state, scale reading,
box label data, and camera trigger settings; the browser only renders snapshots
and sends editor changes back. The PiP view can switch between cameras, and
cameras can be added from the UI. `?source=local` restores the original
in-browser simulation for comparison.

## Run

```bash
# viewer
cd ~/Developer/uconsole-scene-demo
docker compose up -d

# sim + bridge (Zenoh router included)
cd ~/Developer/uconsole-scene-demo/hiroz-rust
docker compose up -d          # zenoh + bridge (:8765)
docker compose --profile tools up -d app   # sim publisher at 60 Hz
```

Open:

- on the uConsole: `http://localhost:8080`
- from another machine: `http://<uconsole-ip>:8080`

Kiosk-style launch:

```bash
chromium --kiosk --window-size=1280,720 http://localhost:8080
```

> Three.js is loaded from unpkg in `app/index.html`. For fully offline use,
> download `three.module.js` and `OrbitControls.js` into `app/vendor/` and point
> the import map at local paths.

Keyboard shortcuts are active only while the 3D viewer has focus (click the
canvas first); this keeps `+` and `-` usable in text inputs. With the viewer
focused: drag to orbit, `+` / `-` or `PageUp` / `PageDown` to zoom (also the
**Zoom** `−` / `+` buttons), `Space` to pause, `S` to spawn. Click any object
in the 3D view to select and edit it. The vertical **OBJECTS** tab on the right
edge opens/closes the sidebar. A short **Reset** restores the saved defaults;
holding **Reset** for 3 s saves the current values as the new defaults.

Cameras live under the **cameras** group in the sidebar tree. Select one to edit
its name, pose, FOV, and OCR trigger (`trigger at`, `trig offset mm`, `shutter ms`); the name
appears in the tree and PiP dropdown. `FOV ext m` sets how far the yellow FOV
pyramid extends from the camera in metres (default 1.2 m for new cameras); the
footprint itself stays at `FOV dist` (default 1 m), and the extension is clamped
to at least that distance. `shutter ms` is the one-frame exposure (default 10
ms; larger values are allowed). Use the dropdown above the PiP view to switch
the live view, or press **+ CAM** (also available as **+ add camera** in the
tree) to add another camera. CAM 1 looks down from above; CAM 2 looks exactly
along **+Y** from box height. CAM 1 has its trigger off; CAM 2 uses a `middle`
trigger 1500 mm after the 500 mm sensor, putting the box's leading edge at the
camera. The `sensor` tree item edits that sensor's Y position in millimetres.
The details panel for a camera or an individual box has a **Delete** button;
it is disabled for the last remaining camera. Deleting a box publishes a
`despawn_ids` request to the sim rather than removing it only in the browser.
Core scene objects (conveyor, sensor, scale, sink, labels, groups) cannot be
deleted.

The PiP **LIVE / TRIGGER** button toggles between the selected camera's live
view and that camera's latest cropped trigger image. Switching the camera
dropdown in trigger mode switches the image too. The ↗ button opens the
selected camera's JPEG in a new browser tab. The browser keeps one latest crop
per camera from its own captures, polls `GET /label_image/latest` once a second,
and updates immediately after posting its own crop.

The top-left general panel has a `−` / `+` button to collapse or expand it.
**Zoom** uses `−` / `+` buttons, **FOV** and **Labels** each use an ON/OFF
toggle, and **Setup** has two icon buttons: an arrow rising out of a tray to
load a setup JSON and an arrow pointing down into a tray to save one. The
FOV/Labels toggles are viewer-only; a short **Reset** restores all saved
defaults, including any extra cameras, and holding **Reset** for 3 s saves the
full current setup as the new defaults.

The sidebar opens with an **OBJECTS** header; **+ CAM** lives at the top of that
bar. The PiP view has an unlabelled LIVE / TRIGGER toggle next to the camera
dropdown.

### Persistence and multiple browser sessions

There are no cookies. The viewer uses `localStorage` with two keys, scoped to
the browser profile **and origin** (scheme + host + port):

- `uconsole-scene-demo:current:v1` — the editor values saved on every change.
- `uconsole-scene-demo:defaults:v1` — the snapshot written by a 3 s **Reset**
  hold and restored by a short **Reset**.

In `zenoh` mode, ordinary edits are also POSTed to the bridge so the Rust sim
is authoritative; all viewers receive snapshots over SSE. The saved defaults,
however, are never sent to the sim. A 3 s hold on a laptop therefore only
updates that laptop's `localStorage`; the uConsole browser cannot see it.
`http://localhost:8080` and `http://<uconsole-ip>:8080` are also different
origins, so they do not share storage even in the same browser profile.

A newly opened viewer currently publishes its locally stored config on SSE
connect. Two sessions can therefore overwrite each other's sim config
(last publish wins), and there is no cross-client conflict resolution. To move
a setup between machines today, use the **Setup** JSON export/import buttons.
A shared server-side defaults endpoint (or making the sim own the defaults)
would be needed for true multi-session save/reset behavior.

The HUD shows the active `source`: `sim` (default, via the bridge on port 8765),
`local` (`?source=local`), or `sim offline`.

## Coordinate system

All units are metres.

| Axis | Meaning |
|---|---|
| **X** | across the belt (-0.30 .. +0.30) |
| **Y** | transport direction (0 = spawn, 4.0 = sink) |
| **Z** | up; belt surface is Z = 0 |

| Item | Value |
|---|---|
| Conveyor | 4.00 m along Y, 0.60 m across X |
| Camera 1 (top) | x = 0, y = 2.00, z = 1.00, looking down -Z |
| Camera 2 (side) | x = 0, y = 2.00, z = 0.15, looking exactly along +Y |
| FOV on belt (top) | 0.60 m along Y (transport) × 0.40 m across X |
| FOV footprint | y = 1.70 .. 2.30, x = -0.20 .. +0.20 |
| Scale | starts at y = 2.30, 0.60 m along Y × 0.60 m across X |
| Sink | just past y = 4.0 (boxes fall in) |
| Belt speed | 0.50 m/s |
| Spawn interval | 1.6 s (~0.8 m spacing) |
| Box size | L(Y) 0.20..0.60, W(X) 0.20..0.60, H(Z) 0.10..0.50 |

The side guide rails run only before the sensor and again after the weighing
scale. The sensor-to-scale window is deliberately open so the SIDE camera can
see box sides without rails in the way.

Camera perspective is built from the footprint:

```js
verticalFov = 2 * atan((fovAlong / 2) / distance); // ~33.4 deg, along Y
aspect      = fovAcross / fovAlong;                // 0.4 / 0.6
```

The camera rotation is identity (`RX=RY=RZ=0`) because its local `-Z` already
points down world `-Z`. The camera and scale are fully decoupled: editing any
camera/FOV field never moves the scale, and editing the scale never moves the
camera.

## Sidebar (selection-based)

The sidebar shows **only the object currently selected**. Its top bar has an
**OBJECTS** heading and a **+ CAM** button. Click an object in the 3D viewer
(conveyor, camera, scale, sink, sensor, a box, or one of their labels) to select
it; the selected object gets a cyan bounding outline. Click empty space to clear
the selection and switch the objects pane back to the tree of all objects:
`conveyor`, `sensor`,
`cameras`, `scale`, `sink`, and a `boxes` group with each live `box:<id>` nested
under it. Click a tree item to select that object. The tree refreshes
automatically as boxes spawn and despawn.

Every section exposes:

- position `X ac`, `Y tr`, `Z up`
- rotation `RX°`, `RY°`, `RZ°` (degrees)
- size `L(Y)`, `W(X)`, `H(Z)` (metres)

Sensor, scale, and sink each also own a separate **label** section with the same
nine-field layout as the object section: `X/Y/Z` (local position),
`RX°/RY°/RZ°` (local rotation), and `W(X)/H(Y)/depth` (label dimensions).
Clicking a label selects its parent object. The HUD **Labels** toggle controls
global visibility only.

| Selection | Extra fields |
|---|---|
| `conveyor` | `speed` (m/s) |
| `sensor` | `sensor Y mm` plus 9 label fields |
| `camera` | `FOV Y`, `FOV X`, `FOV dist`, `FOV ext m`, `trigger at`, `trig offset mm`, `shutter ms`, **Delete camera** |
| `scale` | 9 label fields |
| `sink` | 9 label fields |
| `box:<id>` | size/pose, live weight, centre/flank positions in mm, Δ from sensor, NO signal, **Delete box** |

The spawner defaults (random size, min/max L/W/H, spawn interval) live in the
`boxes` object in `app/main.js`; individual boxes are edited by selecting them
in the 3D view.

## Box labels and OCR triggers

Every spawned box gets one white shipping label on a randomly chosen vertical
face: `+X`, `-X`, `+Y`, or `-Y` (never top/bottom). The sim owns the label data:
weight, country code, barcode, and order number. The browser draws the text onto
a texture and applies a deterministic per-box amount of Gaussian blur and skew,
so a label looks the same every time its box is re-rendered.

Order data is arbitrary by default. To supply real values, start `sim` with:

```bash
hiroz-conveyor sim --labels-file /path/to/labels.txt
```

Each non-empty, non-comment line is `ORDER COUNTRY BARCODE`, for example:

```
ORD-000123 NL 8712345678902
ORD-000124 DE 4006381333931
```

A normally-open (NO) sensor sits at the editable `sensor Y mm` position (default
500 mm, shown as a magenta marker). Its signal is HIGH while any part of a box
overlaps that Y plane: from the leading `+Y` edge reaching it until the trailing
`-Y` edge passes.

Each camera has three trigger fields:

| Field | Values | Meaning |
|---|---|---|
| `trigger at` | `off`, `middle`, `begin`, `end` | Selects the box center Y at acquisition and which part of the shutter-high window the moment represents |
| `trig offset mm` | millimetres | Travel past the sensor before acquisition; the UI shows mm, the wire API keeps metres |
| `shutter ms` | milliseconds | One-frame exposure (default 10 ms, larger values allowed); the high window lasts `speed × shutter_ms / 1000` metres |

With `T = sensor Y + trig offset` and box length `L`, the acquisition center is:

| `trigger at` | Box center Y | Moment in shutter window |
|---|---|---|
| `middle` | `T − L/2` (leading/+Y edge at `T`) | center of the high window |
| `begin` | `T` (box center at `T`) | start of the high window |
| `end` | `T + L/2` (trailing/−Y edge at `T`) | end of the high window |

The browser tracks every box's centre and both flank positions in millimetres.
For the selected box the sidebar shows its centre, leading/trailing edges, Δ
from the sensor, and live NO signal. A camera fires once when that center
crosses the configured Y. With the default SIDE offset of 1500 mm and a 0.4 m
box, `middle` fires at box center y = 1800 mm and the leading edge is at the
camera (2000 mm).

Acquisition is exact: if the label is not visible/detectable in that frame, the
box/camera event is consumed and no crop is posted. On a successful trigger the
browser renders that camera and runs a small blob detector: the projected label
plane supplies a search window, and the largest connected near-white region
inside it is the detected label. The JPEG crop is the detected label's pixel
bounds plus a 2 px border margin, not a rectangle derived from the box size.
The full PiP stream stays in the browser for viewing; it is never sent to OCR.
A box/camera pair is captured at most once per run.

The crop contract is:

```json
{
  "stamp_sec": 12.34,
  "camera_id": 2,
  "box_id": 7,
  "trigger_anchor": "middle",
  "trigger_offset": 1.5,
  "trigger_y": 1.8,
  "image_encoding": "jpeg",
  "image_width": 160,
  "image_height": 120,
  "image_b64": "<base64 JPEG bytes>"
}
```

`trigger_offset` in the wire/JSON contract is metres (1.5 = 1500 mm in the UI).
`trigger_y` is the box center's world Y at capture, and `stamp_sec` is
browser capture time in seconds. `GET /label_image/latest` returns the latest
crop (or HTTP 404 before the first one). The separate ROS2 package in [`ros2_label_ocr/`](ros2_label_ocr/README.md)
polls that endpoint, republishes the crop on `/conveyor/label_image`, and passes
it to a stub `YOLOLabelOCR` that will read weight, country code, and order number
once model weights and an OCR engine are supplied. See that package's README for
build/run commands.

## Settings persistence

All editable object parameters — conveyor, camera, scale, sink, `boxes` spawner
defaults, and labels — are saved in the browser's `localStorage` on every
change, so they survive a reload:

- `uconsole-scene-demo:current:v1` — the values you are editing now.
- `uconsole-scene-demo:defaults:v1` — what **Reset** restores.

Individual spawned boxes are transient and are not persisted.

**Reset** (short press) copies the saved defaults into the current values,
clears the boxes, and re-renders the sidebar. **Hold Reset for 3 s** instead
copies the current values into the defaults; the button fills yellow while
held and shows `Saved ✓` when done. Those values then survive future short
resets and reloads. Arrays such as the camera list are stored in full, so
cameras added with **+ CAM** are included. To go back to the original factory
settings, clear both localStorage keys (or run `localStorage.clear()` in the
browser console) and refresh.

**Save Setup** writes the same editor configuration to a portable JSON file
with a `config` object and `active_camera_id`. **Load Setup** restores that
file as the current setup, saves it to `localStorage`, clears transient boxes,
and publishes it to the sim. Missing fields fall back to factory defaults.

## Weight mapping

Weight is linear in box volume between smallest and largest allowed boxes:

```
Vmin = 0.20 * 0.20 * 0.10 = 0.004 m^3  -> 1.0 kg
Vmax = 0.60 * 0.60 * 0.50 = 0.180 m^3  -> 10.0 kg
weight = 1 + 9 * (V - Vmin) / (Vmax - Vmin)
```

The scale shows the weight of the box with the largest overlap with the scale
platform, or `--- kg` when empty.

## Visual cues

- Yellow rectangle on the belt: exact camera FOV footprint. It flashes red for
  one shutter frame (`shutter ms` converted to travel distance at the current
  belt speed) around the configured trigger moment, then returns to yellow.
  This makes the acquisition moment visible so the camera, trigger offset, or
  shutter time can be adjusted by eye.
- Cyan frustum helper: camera frustum in the 3D view.
- Cyan bounding box: currently selected object.
- Bottom-right panel: live camera view, including the scale label, plus the
  PARCEL recognition readout (order, barcode, weight, country) from the ONNX
  OCR service.
- White side label: weight, country code, barcode, and order number on a box.
- Green platform + label: weighing scale and current reading.
- Red translucent bin at the end: sink.
- No FOV text label in the 3D view — only the footprint rectangle.

## Tuning

Preferred: use the sidebar. Factory defaults live in the `config` object at the
top of `app/main.js`; saved current/default values live in localStorage (see
above). The Docker volume is bind-mounted, so refresh the browser after code
edits (no rebuild).

## Git checkpoints

```
4697c13 Checkpoint before PiP trigger view, default camera persistence, and setup JSON
3de836a Add box labels, focus-gated zoom, and OCR trigger scaffold
ad1bf31 Checkpoint before zoom gating, box labels, and OCR prep
0b41ffa Add object tree when nothing selected; decouple camera and scale
1da6012 Switch to Y=transport Z=up; click-to-select sidebar with vertical tab
0f5ba11 Add hideable per-object sidebar; remove FOV label
c3b6080 Checkpoint: working conveyor/camera demo before sidebar step
```

Roll back with `git reset --hard <hash>`.

## Hiroz / Rust setup

The Rust side lives in [`hiroz-rust/`](hiroz-rust/README.md). The sim publishes
`SceneSnapshot` on `/conveyor/scene`; the bridge exposes it as SSE at
`http://<uconsole-ip>:8765/scene` and accepts editor changes at `POST /config`,
which it publishes as `SceneConfig` on `/conveyor/config`. Cropped trigger frames
arrive at `POST /label_image`, are cached for `GET /label_image/latest`, and are
published as `LabelImage` on `/conveyor/label_image` for the ROS2 bridge.

## Sensor formats and the Kowa lens calculator

Each camera has a sensor pixel format (`sensor px X/Y` + `pixel size µm`). The
PiP view, trigger captures, and published crops all use that resolution, and
the crop keeps the camera image's aspect ratio. The FOV X/Y ratio is locked to
the sensor pixel ratio: changing pixels or FOV resizes the paired dimension.

The camera editor has a **sensor preset** search box backed by a standard
sensor database taken from the
[Kowa lens calculator](https://www.kowa-lenses.com/Industrial-Lenses/Industrial-Lenses/Lens-calculator/)
(name, pixels, pixel size, sensor mm, image circle). The database ships as
[`app/sensors.js`](app/sensors.js); the bridge also serves it live at
`GET /sensors` (refreshed from Kowa every 24 h, `?refresh=1` forces an update).
The **⟳** button next to the preset re-fetches fresh Kowa values through the
bridge and re-applies them to the camera.

## Parcel recognition (ONNX OCR)

`docker compose up -d` in `hiroz-rust/` also starts an OCR service
([`ocr/`](ocr/)) built on ONNX Runtime. It polls the bridge for the latest
trigger crop, reads it with RapidOCR (PP-OCR models on onnxruntime), decodes
real 1D barcodes / QR codes with zxing-cpp (falling back to the printed
digits), and recognises the country from the OCR text (ISO 3166). The parsed
parcel -- order number, barcode, weight, country -- is shown in the
**PARCEL** panel under the camera view, and is republished by the bridge:
`POST /parcel`, `GET /parcel/latest`, Zenoh topic `/conveyor/parcel`
(`conveyor_demo/msg/ParcelResult`).

The browser never advances boxes itself in the default mode. It renders the
latest snapshot directly (no interpolation), syncing boxes by `id`, and sends
sidebar changes, Pause/Spawn/Reset, and camera add/edit operations to the sim.
Boxes, scale reading, camera list/state, belt motion, and falling into the sink
all come from Rust. The PiP camera selection is viewer-only. Label offsets
remain viewer-only.

No interpolation is used yet. Measured on the uConsole: the sim publisher holds
`--hz 32000` (requesting 64 kHz degrades to roughly 50-57 kHz), while the SSE
bridge saturates near 5.8k snapshots/s (~11 MB/s). Because the browser applies
every snapshot and renders at roughly one frame per display refresh, Compose
runs the sim at 60 Hz -- one update per typical frame -- as the practical
no-interpolation setting. Optionally, `sensor_msgs/Image` / `CameraInfo` could
later drive the PiP view.
