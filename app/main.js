import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { KOWA_SENSORS } from './sensors.js';

const deg = THREE.MathUtils.degToRad;
const rad = THREE.MathUtils.radToDeg;
const rand = (a, b) => a + Math.random() * (b - a);

// Default: the Rust sim is authoritative and the browser only renders/edits it.
// ?source=local restores the original in-browser simulation for comparison.
const params = new URLSearchParams(window.location.search);
const sourceMode = params.get('source') === 'local' ? 'local' : 'zenoh';
const bridgeBase = params.get('bridge') || `${location.protocol === 'https:' ? 'https' : 'http'}://${location.hostname}:8765`;

let paused = false;
let activeCameraId = 1;
let configSeq = 0;
let spawnSeq = 0;
let resetSeq = 0;
let pendingConfigSeq = 0;
let lastBeltStamp = null;
let configRetryTimer = null;
let lastConfigBody = null;

const pipWrap = document.getElementById('pipWrap');
const pipView = document.getElementById('pipView');
const pipCanvas = document.getElementById('pip');
const pipTriggerImage = document.getElementById('pipTriggerImage');
const pipLiveButton = document.getElementById('btnPipLive');
const pipTriggerButton = document.getElementById('btnPipTrigger');
const pipOpenButton = document.getElementById('btnOpenTrigger');
const setupFileInput = document.getElementById('setupFileInput');
let pipMode = 'live';
const latestLabelImages = new Map(); // camera id -> { payload, url }

const vec = (v) => ({
  x: Number.isFinite(v?.x) ? v.x : 0,
  y: Number.isFinite(v?.y) ? v.y : 0,
  z: Number.isFinite(v?.z) ? v.z : 0,
});
const sizeFromVec = (v) => ({ l: vec(v).y, w: vec(v).x, h: vec(v).z });
const copySize = (s) => ({ l: s.l, w: s.w, h: s.h });
const sceneSize = (s) => ({ x: s.w, y: s.l, z: s.h });

const DEFAULT_FOV_EXTENSION_M = 1.2;
const DEFAULT_SHUTTER_MS = 10.0;
const DEFAULT_PIXEL_SIZE_UM = 3.45;

// ---------------------------------------------------------------------------
// Standard sensor database (Kowa lens calculator).
// Built-in snapshot in sensors.js; refreshed through the sim bridge, which
// re-reads the Kowa calculator and caches the result for 24 h.
// ---------------------------------------------------------------------------
let sensorDb = KOWA_SENSORS.slice();
let sensorDbSource = 'built-in';

function sensorByName(name) {
  const needle = String(name ?? '').trim().toLowerCase();
  if (!needle) return null;
  return sensorDb.find((s) => String(s.name).toLowerCase() === needle) || null;
}

function loadSensorDb() {
  const stored = readStored(STORAGE_KEYS.sensors);
  if (Array.isArray(stored?.sensors) && stored.sensors.length > 10) {
    sensorDb = stored.sensors;
    sensorDbSource = stored.source || 'cached';
  }
}

async function refreshSensorDb(force = true) {
  if (sourceMode !== 'zenoh') return null;
  try {
    const response = await fetch(`${bridgeBase}/sensors${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
    if (!response.ok) return null;
    const parsed = await response.json();
    if (!Array.isArray(parsed?.sensors) || parsed.sensors.length < 10) return null;
    sensorDb = parsed.sensors;
    sensorDbSource = parsed.source || 'kowa-lens-calculator';
    writeStored(STORAGE_KEYS.sensors, parsed);
    return parsed;
  } catch (err) {
    console.warn('[sensors] cannot refresh sensor database', err);
    return null;
  }
}

// Viewer-only label placement, stored on the object the label belongs to.
// size.l is the label width (local X), size.w its height (local Y).
function makeLabelConfig(pos, rot, size) {
  return {
    pos: { ...vec(pos) },
    rot: { ...vec(rot) },
    size: copySize(size),
  };
}

function makeCamera(id, name, pos, rot, fovAlong, fovAcross, size = { l: 0.14, w: 0.14, h: 0.08 }, triggers = {}, sensor = {}) {
  return {
    id,
    name,
    pos: { ...vec(pos) },
    rot: { ...vec(rot) },
    size: copySize(size),
    fovAlong,
    fovAcross,
    distance: 1.0,
    // Length of the visible FOV pyramid from the camera, in metres. The
    // footprint stays at `distance`; this controls how far the frustum extends.
    fovExtension: DEFAULT_FOV_EXTENSION_M,
    trigger_anchor: triggers.anchor ?? 'off',
    trigger_offset: triggers.offset ?? 0,
    shutterMs: DEFAULT_SHUTTER_MS,
    // Sensor format of the images this camera produces. The FOV X/Y ratio
    // always matches sensorPxX/sensorPxY.
    sensorName: sensor.name ?? '',
    sensorPxX: Number(sensor.pxX) > 0 ? Math.round(sensor.pxX) : 800,
    sensorPxY: Number(sensor.pxY) > 0 ? Math.round(sensor.pxY) : 1200,
    pixelSizeUm: Number(sensor.sizeUm) > 0 ? sensor.sizeUm : DEFAULT_PIXEL_SIZE_UM,
  };
}

function cloneCamera(cam) {
  return JSON.parse(JSON.stringify(cam));
}

function cameraLabel(cam) {
  const name = typeof cam.name === 'string' ? cam.name.trim() : '';
  if (name) return `CAM ${cam.id} · ${name}`;
  if (cam.id === 1) return 'CAM 1 · TOP';
  if (cam.id === 2) return 'CAM 2 · SIDE';
  return `CAM ${cam.id}`;
}

// ---------------------------------------------------------------------------
// Coordinate system:
//   X = across belt, Y = transport direction (0 -> 4 m), Z = up.
// Sizes are { l: along Y, w: along X, h: along Z }. Rotations are in DEGREES.
// ---------------------------------------------------------------------------
const config = {
  conveyor: {
    pos: { x: 0, y: 2.0, z: -0.03 },
    rot: { x: 0, y: 0, z: 0 },
    size: { l: 4.0, w: 0.60, h: 0.06 },
    speed: 0.5,
  },
  // Normally-open box sensor at 500 mm from the conveyor start (world Y = 0.5).
  sensor: {
    y: 0.5,
    label: makeLabelConfig(
      { x: 0, y: 0, z: 0.20 },
      { x: 0, y: 0, z: 0 },
      { l: 0.55 * 0.55, w: 0.14 * 0.55, h: 1 },
    ),
  },
  cameras: [
    // Top view: local -Z points down world -Z.
    makeCamera(1, 'TOP', { x: 0, y: 2.0, z: 1.0 }, { x: 0, y: 0, z: 0 }, 0.60, 0.40,
      undefined, { anchor: 'off', offset: 0 }, { pxX: 800, pxY: 1200 }),
    // Side view: exactly along +Y (local -Z rotated onto world +Y), at box
    // height so labels are inside the frustum. Capture waits until the box
    // enters this view rather than firing at the camera's own Y plane.
    makeCamera(2, 'SIDE', { x: 0, y: 2.0, z: 0.15 }, { x: 90, y: 0, z: 0 }, 1.60, 0.60,
      // Sensor at 0.5 m + 1.5 m travel = the camera's Y plane at 2.0 m.
      undefined, { anchor: 'middle', offset: 1.5 }, { pxX: 450, pxY: 1200 }),
  ],
  scale: {
    pos: { x: 0, y: 2.60, z: 0.01 },
    rot: { x: 0, y: 0, z: 0 },
    size: { l: 0.60, w: 0.60, h: 0.02 },
    label: makeLabelConfig(
      { x: 0, y: 0, z: 0.42 },
      { x: 0, y: 0, z: 0 },
      { l: 0.55, w: 0.14, h: 1 },
    ),
  },
  sink: {
    pos: { x: 0, y: 4.28, z: -0.25 },
    rot: { x: 0, y: 0, z: 0 },
    size: { l: 0.55, w: 0.72, h: 0.50 },
    label: makeLabelConfig(
      { x: 0, y: 0, z: 0.30 },
      { x: 0, y: 0, z: 0 },
      { l: 0.55, w: 0.14, h: 1 },
    ),
  },
  boxes: {
    pos: { x: 0, y: 0.05, z: 0 },
    rot: { x: 0, y: 0, z: 0 },
    size: { l: 0.40, w: 0.40, h: 0.30 },
    randomSize: true,
    min: { l: 0.20, w: 0.20, h: 0.10 },
    max: { l: 0.60, w: 0.60, h: 0.50 },
    spawnEvery: 1.6,
  },
  // Global visibility only; each object owns its own label transform/size.
  labels: {
    show: true,
  },
  fov: {
    show: true, // viewer-only FOV footprint + camera helpers
  },
};

// ---------------------------------------------------------------------------
// Persistent settings.
//   current  = the values you are editing now (saved on every change)
//   defaults = what the Reset button restores (updated by a 3 s long-press)
// ---------------------------------------------------------------------------
const STORAGE_KEYS = {
  current: 'uconsole-scene-demo:current:v1',
  defaults: 'uconsole-scene-demo:defaults:v1',
  sensors: 'uconsole-scene-demo:sensors:v1',
};

function cloneConfig(value) {
  return JSON.parse(JSON.stringify(value));
}

function readStored(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.warn(`[settings] cannot read ${key}`, err);
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`[settings] cannot write ${key}`, err);
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Merge every saved key, including extra arrays such as added cameras. Arrays
// are replaced wholesale so restoring defaults cannot leave stale entries.
function mergeConfig(target, source) {
  if (!isPlainObject(source)) return target;
  for (const [key, srcValue] of Object.entries(source)) {
    if (srcValue === undefined) continue;
    const targetValue = target[key];
    if (Array.isArray(srcValue)) {
      target[key] = cloneConfig(srcValue);
    } else if (isPlainObject(srcValue) && isPlainObject(targetValue)) {
      mergeConfig(targetValue, srcValue);
    } else if (isPlainObject(srcValue)) {
      target[key] = cloneConfig(srcValue);
    } else {
      target[key] = srcValue;
    }
  }
  return target;
}

// Start from shipped values, then overlay a saved setup. Removing keys from a
// loaded file naturally falls back to factory defaults.
function replaceConfig(target, source) {
  for (const key of Object.keys(target)) delete target[key];
  mergeConfig(target, FACTORY_CONFIG);
  mergeConfig(target, source);
  return target;
}

function migrateLegacyCamera(target, stored) {
  if (!stored?.camera || stored?.cameras || !target.cameras?.length) return;
  const legacy = stored.camera;
  const first = target.cameras[0];
  target.cameras[0] = {
    ...first,
    pos: { ...vec(legacy.pos) },
    rot: { ...vec(legacy.rot) },
    size: legacy.size ? copySize(legacy.size) : copySize(first.size),
    fovAlong: legacy.fovAlong ?? first.fovAlong,
    fovAcross: legacy.fovAcross ?? first.fovAcross,
    distance: legacy.distance ?? first.distance,
    fovExtension: legacy.fovExtension ?? legacy.fov_extension_m ?? first.fovExtension,
    shutterMs: legacy.shutterMs ?? legacy.shutter_ms ?? first.shutterMs,
  };
}

// Stored cameras from before trigger settings arrived have no trigger fields.
// Keep the shipped SIDE camera enabled so crop capture works after an upgrade.
function migrateCameraTriggers(target) {
  for (const cam of target.cameras || []) {
    if (cam.trigger_anchor === undefined) {
      const isSide = cam.id === 2 || String(cam.name ?? '').trim().toUpperCase() === 'SIDE';
      cam.trigger_anchor = isSide ? 'middle' : 'off';
    }
    if (!Number.isFinite(cam.trigger_offset)) cam.trigger_offset = 0;
  }
}

// Older setups have no FOV extension. Use the new default and never let the
// pyramid end before the footprint plane.
function migrateCameraFovExtension(target) {
  for (const cam of target.cameras || []) {
    const value = Number(cam.fovExtension);
    const distance = Math.max(0.01, Number(cam.distance) || 0.01);
    cam.fovExtension = Number.isFinite(value) && value > 0
      ? Math.max(value, distance)
      : DEFAULT_FOV_EXTENSION_M;
  }
}

// Older setups have no shutter time. Use a short 10 ms frame so captures stay
// sharp; larger values are allowed but are no longer silently assumed.
function migrateCameraShutter(target) {
  for (const cam of target.cameras || []) {
    const value = Number(cam.shutterMs);
    cam.shutterMs = Number.isFinite(value) && value >= 0 ? value : DEFAULT_SHUTTER_MS;
  }
}

// Older setups have no sensor format. Derive the pixel counts from the FOV
// ratio so the footprint shape is preserved; pixel size falls back to the
// stock value.
function migrateCameraSensor(target) {
  for (const cam of target.cameras || []) {
    const pxX = Math.round(Number(cam.sensorPxX));
    const pxY = Math.round(Number(cam.sensorPxY));
    if (!Number.isFinite(pxX) || pxX <= 0 || !Number.isFinite(pxY) || pxY <= 0) {
      const along = Math.max(0.01, Number(cam.fovAlong) || 0.01);
      const across = Math.max(0.01, Number(cam.fovAcross) || 0.01);
      cam.sensorPxY = 1200;
      cam.sensorPxX = Math.max(1, Math.round(1200 * across / along));
    }
    const sizeUm = Number(cam.pixelSizeUm);
    cam.pixelSizeUm = Number.isFinite(sizeUm) && sizeUm > 0 ? sizeUm : DEFAULT_PIXEL_SIZE_UM;
    if (typeof cam.sensorName !== 'string') cam.sensorName = '';
  }
}

// Legacy stored SIDE configs had a zero offset from the camera's own Y plane.
// The new model measures from the 0.5 m sensor, so give those setups the 1.5 m
// offset that puts a middle-triggered box at the stock SIDE camera.
function migrateSideTriggerOffset(target) {
  for (const cam of target.cameras || []) {
    const isSide = cam.id === 2 || String(cam.name ?? '').trim().toUpperCase() === 'SIDE';
    if (!isSide || !['middle', 'begin', 'end'].includes(cam.trigger_anchor)) continue;
    if (Math.abs(Number(cam.trigger_offset) || 0) < 1e-6) cam.trigger_offset = 1.5;
  }
}

// Restore the stock SIDE camera to an exact +Y view at box height. Previous
// builds either started at z=1 or were tilted to RX=25; both came from the same
// stock position, so only repair that position and leave custom cameras alone.
function migrateSideCameraView(target) {
  for (const cam of target.cameras || []) {
    const isSide = cam.id === 2 || String(cam.name ?? '').trim().toUpperCase() === 'SIDE';
    if (!isSide || !cam.pos || !cam.rot) continue;
    const stockXY = Math.abs(Number(cam.pos.x) || 0) < 1e-6
      && Math.abs(Number(cam.pos.y) - 2) < 1e-6;
    if (!stockXY) continue;
    const oldHeight = Math.abs(Number(cam.pos.z) - 1) < 1e-6;
    const tilted = Math.abs(Number(cam.rot.x) - 25) < 1e-6
      && Math.abs(Number(cam.rot.y) || 0) < 1e-6
      && Math.abs(Number(cam.rot.z) || 0) < 1e-6;
    if (oldHeight || tilted) {
      cam.pos.z = 0.15;
      cam.rot.x = 90;
      cam.rot.y = 0;
      cam.rot.z = 0;
    }
  }
}

// Older setups kept one global label offset/size. Move it onto each object so
// sensor, sink, and scale labels can be adjusted independently from now on.
function migrateObjectLabels(target, stored) {
  const legacy = stored?.labels;
  for (const key of ['sensor', 'scale', 'sink']) {
    const obj = target?.[key];
    if (!isPlainObject(obj)) continue;
    const fresh = makeLabelConfig(
      FACTORY_CONFIG[key].label.pos,
      FACTORY_CONFIG[key].label.rot,
      FACTORY_CONFIG[key].label.size,
    );
    obj.label = isPlainObject(obj.label) ? mergeConfig(fresh, obj.label) : fresh;

    if (!isPlainObject(legacy) || isPlainObject(stored?.[key]?.label)) continue;
    if (isPlainObject(legacy.pos)) obj.label.pos = { ...vec(legacy.pos) };
    if (isPlainObject(legacy.rot)) obj.label.rot = { ...vec(legacy.rot) };
    if (isPlainObject(legacy.size)) {
      const factor = key === 'sensor' ? 0.55 : 1;
      const num = (value, fallback) => {
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
      };
      obj.label.size = {
        l: num(legacy.size.l, fresh.size.l) * factor,
        w: num(legacy.size.w, fresh.size.w) * factor,
        h: num(legacy.size.h, fresh.size.h),
      };
    }
  }
}

const FACTORY_CONFIG = cloneConfig(config);
let defaults = cloneConfig(FACTORY_CONFIG);
const storedDefaults = readStored(STORAGE_KEYS.defaults);
const storedCurrent = readStored(STORAGE_KEYS.current);
loadSensorDb();
mergeConfig(defaults, storedDefaults);
migrateLegacyCamera(defaults, storedDefaults);
migrateCameraTriggers(defaults);
migrateCameraFovExtension(defaults);
migrateCameraShutter(defaults);
migrateCameraSensor(defaults);
migrateSideTriggerOffset(defaults);
migrateSideCameraView(defaults);
migrateObjectLabels(defaults, storedDefaults);
mergeConfig(config, defaults);
mergeConfig(config, storedCurrent);
migrateLegacyCamera(config, storedCurrent);
migrateCameraTriggers(config);
migrateCameraFovExtension(config);
migrateCameraShutter(config);
migrateCameraSensor(config);
migrateSideTriggerOffset(config);
migrateSideCameraView(config);
migrateObjectLabels(config, storedCurrent);

function saveCurrentConfig() {
  writeStored(STORAGE_KEYS.current, config);
}

function saveDefaultsFromCurrent() {
  defaults = cloneConfig(config);
  writeStored(STORAGE_KEYS.defaults, defaults);
}

function firstCamera() {
  if (!Array.isArray(config.cameras) || !config.cameras.length) {
    config.cameras = [makeCamera(1, 'TOP', { x: 0, y: 2, z: 1 }, { x: 0, y: 0, z: 0 }, 0.60, 0.40)];
  }
  return config.cameras[0];
}

function cameraById(id) {
  return config.cameras?.find((cam) => cam.id === id) || null;
}

function selectedCamera() {
  return cameraById(activeCameraId) || firstCamera();
}

let cameraControlSignature = '';

function refreshCameraControls(force = false) {
  const select = document.getElementById('pipCamera');
  if (!select) return;
  const cam = selectedCamera();
  refreshPipModeUI();

  const signature = config.cameras.map((entry) => `${entry.id}:${cameraLabel(entry)}`).join(',');
  if (force || signature !== cameraControlSignature) {
    select.innerHTML = '';
    for (const entry of config.cameras) {
      const option = document.createElement('option');
      option.value = String(entry.id);
      option.textContent = cameraLabel(entry);
      select.appendChild(option);
    }
    cameraControlSignature = signature;
  }
  if (select.value !== String(cam.id)) select.value = String(cam.id);
}

let hudCollapsed = false;

function refreshHudControls() {
  const collapse = document.getElementById('btnHudCollapse');
  if (collapse) {
    const symbol = hudCollapsed ? '+' : '−';
    if (collapse.textContent !== symbol) collapse.textContent = symbol;
    collapse.title = hudCollapsed ? 'Expand panel' : 'Collapse panel';
    collapse.setAttribute('aria-expanded', String(!hudCollapsed));
  }

  const setSeg = (onId, offId, isOn) => {
    for (const [id, active] of [[onId, isOn], [offId, !isOn]]) {
      const button = document.getElementById(id);
      if (!button) continue;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  };
  setSeg('btnFovOn', 'btnFovOff', config.fov.show);
  setSeg('btnLabelsOn', 'btnLabelsOff', config.labels.show);
}

// ---------------------------------------------------------------------------
// Renderer / scene / orbit camera (Z is up)
// ---------------------------------------------------------------------------
const app = document.getElementById('app');

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);
renderer.domElement.tabIndex = 0;
renderer.domElement.setAttribute('aria-label', '3D viewer');
renderer.domElement.addEventListener('pointerdown', () => renderer.domElement.focus({ preventScroll: true }));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0f14);
scene.fog = new THREE.Fog(0x0b0f14, 8, 16);

const orbitCam = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.05, 100);
orbitCam.up.set(0, 0, 1);
orbitCam.position.set(5.2, 5.6, 3.2);

const controls = new OrbitControls(orbitCam, renderer.domElement);
controls.target.set(0, 2, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minDistance = 1.2;
controls.maxDistance = 12;
controls.update();

function zoomBy(factor) {
  const offset = orbitCam.position.clone().sub(controls.target);
  const next = THREE.MathUtils.clamp(offset.length() * factor, controls.minDistance, controls.maxDistance);
  offset.setLength(next);
  orbitCam.position.copy(controls.target).add(offset);
  controls.update();
}

scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x202830, 1.1));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
keyLight.position.set(3, 4, 6);
scene.add(keyLight);

const grid = new THREE.GridHelper(8, 16, 0x334455, 0x1d2833);
grid.rotation.x = Math.PI / 2; // GridHelper is XZ by default; rotate into XY
grid.position.z = -0.42;
scene.add(grid);

// ---------------------------------------------------------------------------
// Shared unit geometry. Size is applied via mesh.scale so edits are live.
// scale mapping: X <- w, Y <- l, Z <- h
// ---------------------------------------------------------------------------
const unitBox = new THREE.BoxGeometry(1, 1, 1);
const unitEdges = new THREE.EdgesGeometry(unitBox);
const unitPlane = new THREE.PlaneGeometry(1, 1);
const boxEdgeMat = new THREE.LineBasicMaterial({ color: 0x0b0f14 });

function makeBox(size, pos, rot, material, edgeMat = null, parent = scene) {
  const mesh = new THREE.Mesh(unitBox, material);
  mesh.scale.set(size.w, size.l, size.h);
  mesh.position.set(pos.x, pos.y, pos.z);
  mesh.rotation.set(deg(rot.x), deg(rot.y), deg(rot.z));
  if (edgeMat) mesh.add(new THREE.LineSegments(unitEdges, edgeMat));
  parent.add(mesh);
  return mesh;
}

// ---------------------------------------------------------------------------
// 3D labels: one each on the sensor, sink, and weighing scale.
// ---------------------------------------------------------------------------
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function makeLabel(text, opts = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  // A mesh (not a Sprite) so all three local rotation axes are meaningful.
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(unitPlane, material);
  mesh.renderOrder = 10;
  mesh.scale.set(opts.scaleX ?? 0.55, opts.scaleY ?? 0.14, 1);

  let lastText = null;
  function setText(value) {
    const str = String(value);
    if (str === lastText) return;
    lastText = str;
    ctx.clearRect(0, 0, 512, 128);
    ctx.fillStyle = 'rgba(8,12,16,0.84)';
    roundRect(ctx, 4, 4, 504, 120, 18);
    ctx.fill();
    ctx.strokeStyle = opts.border ?? '#64d2ff';
    ctx.lineWidth = 3;
    roundRect(ctx, 4, 4, 504, 120, 18);
    ctx.stroke();
    ctx.fillStyle = opts.color ?? '#ffffff';
    ctx.font = 'bold 52px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(str, 256, 66);
    texture.needsUpdate = true;
  }

  mesh.userData.setText = setText;
  setText(text);
  return mesh;
}

// ---------------------------------------------------------------------------
// Box shipping labels (data comes from the sim; only the texture is local)
// ---------------------------------------------------------------------------
const LABEL_SIDES = [
  { normal: [1, 0, 0], horizontal: [0, 1, 0] },   // +X
  { normal: [-1, 0, 0], horizontal: [0, -1, 0] }, // -X
  { normal: [0, 1, 0], horizontal: [-1, 0, 0] },  // +Y
  { normal: [0, -1, 0], horizontal: [1, 0, 0] },  // -Y
];

function seededRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeBoxLabelTexture(data, weight) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 288;
  const ctx = canvas.getContext('2d');
  const rng = seededRng((Number(data.seed) >>> 0) ^ ((Number(data.side) + 1) * 0x9e3779b9));
  const w = canvas.width;
  const h = canvas.height;

  // Deterministic per-box wear: blur, skew, tilt and faint scuffs.
  const blur = 0.35 + rng() * 1.55;
  const skew = (rng() * 2 - 1) * 0.13;
  const tilt = (rng() * 2 - 1) * 0.035;

  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.transform(1, tilt, skew, 1, 0, 0);
  ctx.rotate((rng() * 2 - 1) * 0.015);
  ctx.translate(-w / 2, -h / 2);

  ctx.fillStyle = '#f7f7f2';
  roundRect(ctx, 18, 14, w - 36, h - 28, 14);
  ctx.fill();

  ctx.strokeStyle = '#d2d2c8';
  ctx.lineWidth = 4;
  roundRect(ctx, 18, 14, w - 36, h - 28, 14);
  ctx.stroke();

  // A simple barcode graphic; the numeric value is also printed below it.
  const barcode = String(data.barcode || '');
  let x = 38;
  for (let i = 0; i < barcode.length && x < w - 48; i++) {
    const digit = Number(barcode[i]) || 0;
    const barW = 2 + (digit % 4) * 2;
    ctx.fillStyle = 'rgba(17,19,22,0.86)';
    ctx.fillRect(x, h - 58, barW, 30);
    x += barW + 2 + (digit % 3);
  }

  ctx.filter = `blur(${blur.toFixed(2)}px)`;
  ctx.fillStyle = '#111316';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 30px ui-monospace, monospace';
  ctx.fillText('WEIGHT', 38, 56);
  ctx.font = 'bold 46px ui-monospace, monospace';
  ctx.fillText(`${Number(weight).toFixed(1)} kg`, 190, 56);

  ctx.font = 'bold 44px ui-monospace, monospace';
  ctx.fillText(String(data.country_code || '??'), 38, 118);
  ctx.font = 'bold 34px ui-monospace, monospace';
  ctx.fillText(barcode, 38, 166);
  ctx.font = 'bold 30px ui-monospace, monospace';
  ctx.fillText(String(data.order_number || ''), 38, 210);
  ctx.filter = 'none';

  ctx.globalAlpha = 0.08 + rng() * 0.12;
  ctx.fillStyle = '#ffffff';
  for (let i = 0; i < 7; i++) {
    ctx.fillRect(rng() * w, rng() * h, 12 + rng() * 80, 3 + rng() * 9);
  }
  ctx.restore();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy?.() ?? 1);
  return texture;
}

function makeBoxLabel(data, weight) {
  const material = new THREE.MeshBasicMaterial({
    map: makeBoxLabelTexture(data, weight),
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(unitPlane, material);
  const side = Math.max(0, Math.min(3, Number(data.side) || 0));
  const face = LABEL_SIDES[side];
  const horizontal = new THREE.Vector3(...face.horizontal);
  const vertical = new THREE.Vector3(0, 0, 1);
  const normal = new THREE.Vector3(...face.normal);
  mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(horizontal, vertical, normal));
  mesh.position.set(normal.x * 0.504, normal.y * 0.504, normal.z * 0.504);
  mesh.scale.set(0.82, 0.46, 1);
  mesh.visible = config.labels.show;
  return mesh;
}

function boxLabelKey(rec) {
  const d = rec.labelData;
  if (!d) return '';
  return [d.side, d.seed, d.country_code, d.barcode, d.order_number, rec.weight.toFixed(2)].join('|');
}

function refreshBoxLabel(rec) {
  if (!rec.labelData) return;
  const key = boxLabelKey(rec);
  if (rec.labelKey === key) return;
  if (rec.labelMesh) {
    rec.mesh.remove(rec.labelMesh);
    rec.labelMesh.material.map?.dispose();
    rec.labelMesh.material.dispose();
    rec.labelMesh = null;
  }
  rec.labelMesh = makeBoxLabel(rec.labelData, rec.weight);
  rec.mesh.add(rec.labelMesh);
  rec.labelKey = key;
}

function setBoxLabelData(rec, data) {
  rec.labelData = data;
  refreshBoxLabel(rec);
}

function labelDataFromWire(sb) {
  if (!sb || sb.label_side === undefined) return null;
  return {
    side: Math.max(0, Math.min(3, Number(sb.label_side) || 0)),
    seed: Number(sb.label_seed) || 0,
    country_code: String(sb.country_code ?? '??'),
    barcode: String(sb.barcode ?? ''),
    order_number: String(sb.order_number ?? ''),
  };
}

function randomLocalLabelData(id) {
  const countries = ['NL', 'DE', 'US', 'JP', 'GB', 'FR'];
  return {
    side: Math.floor(Math.random() * 4),
    seed: (Math.random() * 0xffffffff) >>> 0,
    country_code: countries[Math.floor(Math.random() * countries.length)],
    barcode: String(Math.floor(Math.random() * 1e12)).padStart(12, '0'),
    order_number: `ORD-${String(id).padStart(6, '0')}`,
  };
}

// ---------------------------------------------------------------------------
// Conveyor
// ---------------------------------------------------------------------------
const conveyorGroup = new THREE.Group();
conveyorGroup.userData.objectKey = 'conveyor';
scene.add(conveyorGroup);

function makeBeltTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#30363d';
  ctx.fillRect(0, 0, 128, 64);
  ctx.fillStyle = '#3a424b';
  for (let i = 0; i < 128; i += 16) ctx.fillRect(i, 0, 8, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
const beltTexture = makeBeltTexture();
const beltMat = new THREE.MeshStandardMaterial({ map: beltTexture, roughness: 0.92, metalness: 0.05 });
const belt = makeBox(config.conveyor.size, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, beltMat, null, conveyorGroup);

const frameMat = new THREE.MeshStandardMaterial({ color: 0x8a5a2b, roughness: 0.7, metalness: 0.15 });
// Two rails per side: before the sensor, then after the weighing scale.
// The sensor-to-scale gap leaves box sides clear for the SIDE camera.
const rails = [];
for (const side of [-1, 1]) {
  for (const segment of ['beforeSensor', 'afterScale']) {
    const mesh = makeBox(
      { l: 1, w: 0.04, h: 0.09 },
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      frameMat, null, conveyorGroup,
    );
    rails.push({ mesh, side, segment });
  }
}
const legs = [];
for (let i = 0; i < 4; i++) {
  legs.push(makeBox({ l: 0.06, w: 0.06, h: 0.40 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, frameMat, null, conveyorGroup));
}
const rollerGeo = new THREE.CylinderGeometry(0.06, 0.06, 1, 16);
const rollerMat = new THREE.MeshStandardMaterial({ color: 0x9aa4ae, roughness: 0.5, metalness: 0.4 });
const rollers = [new THREE.Mesh(rollerGeo, rollerMat), new THREE.Mesh(rollerGeo, rollerMat)];
rollers.forEach((r) => { r.rotation.z = Math.PI / 2; conveyorGroup.add(r); }); // axis along X

// ---------------------------------------------------------------------------
// Camera rigs + PiP camera
// ---------------------------------------------------------------------------
const cameraRigs = new Map();
const rigMat = new THREE.MeshStandardMaterial({ color: 0x2f3b46, roughness: 0.6, metalness: 0.3 });
const lensGeo = new THREE.CylinderGeometry(0.035, 0.05, 0.09, 16);
const lensMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.4 });

function makeCameraRig(cam) {
  const group = new THREE.Group();
  group.userData.objectKey = `camera:${cam.id}`;
  const body = makeBox(cam.size, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, rigMat, boxEdgeMat, group);
  const lens = new THREE.Mesh(lensGeo, lensMat);
  lens.rotation.x = Math.PI / 2; // cylinder axis -> Z
  group.add(lens);
  const pole = makeBox({ l: 0.05, w: 0.05, h: 1 }, { x: 0.36, y: 0, z: -0.5 }, { x: 0, y: 0, z: 0 }, rigMat, null, group);
  const arm = makeBox({ l: 0.05, w: 0.36, h: 0.05 }, { x: 0.18, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, rigMat, null, group);
  scene.add(group);
  const rig = { group, body, lens, pole, arm };
  cameraRigs.set(cam.id, rig);
  return rig;
}

function updateCameraRig(rig, cam) {
  rig.group.position.set(cam.pos.x, cam.pos.y, cam.pos.z);
  rig.group.rotation.set(deg(cam.rot.x), deg(cam.rot.y), deg(cam.rot.z));
  rig.body.scale.set(cam.size.w, cam.size.l, cam.size.h);
  rig.lens.position.set(0, 0, -cam.size.h * 0.6);
  rig.pole.scale.set(0.05, 0.05, Math.max(0.05, cam.pos.z));
  rig.pole.position.set(0.36, 0, -cam.pos.z / 2);
  rig.arm.position.set(0.18, 0, cam.size.h / 2);
  rig.arm.scale.set(0.36, 0.05, 0.05);
}

function syncCameraRigs() {
  const ids = new Set(config.cameras.map((cam) => cam.id));
  for (const [id, rig] of cameraRigs) {
    if (!ids.has(id)) {
      scene.remove(rig.group);
      cameraRigs.delete(id);
    }
  }
  for (const cam of config.cameras) {
    updateCameraRig(cameraRigs.get(cam.id) || makeCameraRig(cam), cam);
  }
}

const demoCam = new THREE.PerspectiveCamera(33.4, 0.667, 0.02, 8);
const camHelper = new THREE.CameraHelper(demoCam);
scene.add(camHelper);

const FOV_COLOR = 0xffd54a;
const FOV_TRIGGER_COLOR = 0xff3b3b;
const footprint = new THREE.LineLoop(
  new THREE.BufferGeometry(),
  new THREE.LineBasicMaterial({ color: FOV_COLOR })
);
scene.add(footprint);
let fovFlashing = false;

// ---------------------------------------------------------------------------
// Scale + sink + labels
// ---------------------------------------------------------------------------
const scaleGroup = new THREE.Group();
scaleGroup.userData.objectKey = 'scale';
scene.add(scaleGroup);
const scaleMat = new THREE.MeshStandardMaterial({ color: 0x2b5c66, roughness: 0.55, metalness: 0.25 });
const scaleEdgeMat = new THREE.LineBasicMaterial({ color: 0x48e0a0 });
const platform = makeBox(config.scale.size, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, scaleMat, scaleEdgeMat, scaleGroup);

const sinkGroup = new THREE.Group();
sinkGroup.userData.objectKey = 'sink';
scene.add(sinkGroup);
const sinkMat = new THREE.MeshStandardMaterial({ color: 0x5a2027, roughness: 0.85, transparent: true, opacity: 0.78 });
const sinkEdgeMat = new THREE.LineBasicMaterial({ color: 0xff6b6b });
const sinkMesh = makeBox(config.sink.size, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, sinkMat, sinkEdgeMat, sinkGroup);

// Normally-open sensor marker across the belt.
const sensorGroup = new THREE.Group();
sensorGroup.userData.objectKey = 'sensor';
scene.add(sensorGroup);
const sensorMat = new THREE.MeshBasicMaterial({ color: 0xff3df2, transparent: true, opacity: 0.55 });
makeBox({ l: 0.02, w: 0.64, h: 0.02 }, { x: 0, y: 0, z: 0.055 }, { x: 0, y: 0, z: 0 }, sensorMat, null, sensorGroup);

const scaleLabel = makeLabel('--- kg', { border: '#48e0a0', color: '#48e0a0' });
const sinkLabel = makeLabel('SINK', { border: '#ff6b6b', color: '#ff6b6b' });
const sensorLabel = makeLabel('SENSOR', { border: '#ff3df2', color: '#ff3df2' });
// Each label is a child of its object, so clicking it selects that object.
scaleGroup.add(scaleLabel);
sinkGroup.add(sinkLabel);
sensorGroup.add(sensorLabel);

// Selection outline
const selectionBox = new THREE.Box3Helper(new THREE.Box3(), 0x64d2ff);
selectionBox.visible = false;
scene.add(selectionBox);

// ---------------------------------------------------------------------------
// Apply config to the scene
// ---------------------------------------------------------------------------
function updateFootprint() {
  const cam = selectedCamera();
  const e = new THREE.Euler(deg(cam.rot.x), deg(cam.rot.y), deg(cam.rot.z));
  const forward = new THREE.Vector3(0, 0, -1).applyEuler(e).normalize();
  const right = new THREE.Vector3(1, 0, 0).applyEuler(e).normalize();
  const up = new THREE.Vector3(0, 1, 0).applyEuler(e).normalize();
  const center = new THREE.Vector3(cam.pos.x, cam.pos.y, cam.pos.z)
    .addScaledVector(forward, Math.max(0.01, cam.distance));
  const hw = Math.max(0.01, cam.fovAcross) / 2; // camera-local X
  const hh = Math.max(0.01, cam.fovAlong) / 2;  // camera-local Y
  const pts = [
    center.clone().addScaledVector(right, -hw).addScaledVector(up, -hh),
    center.clone().addScaledVector(right, hw).addScaledVector(up, -hh),
    center.clone().addScaledVector(right, hw).addScaledVector(up, hh),
    center.clone().addScaledVector(right, -hw).addScaledVector(up, hh),
  ];
  footprint.geometry.setFromPoints(pts);
}

function configureDemoCam(cam) {
  const distance = Math.max(0.01, cam.distance);
  const extension = Math.max(
    distance + 0.01,
    Number(cam.fovExtension) || DEFAULT_FOV_EXTENSION_M,
  );
  const along = Math.max(0.01, cam.fovAlong);
  const across = Math.max(0.01, cam.fovAcross);
  demoCam.position.set(cam.pos.x, cam.pos.y, cam.pos.z);
  demoCam.rotation.set(deg(cam.rot.x), deg(cam.rot.y), deg(cam.rot.z));
  demoCam.fov = rad(2 * Math.atan((along / 2) / distance));
  demoCam.aspect = across / along;
  demoCam.near = 0.02;
  // The helper frustum ends at the editable extension, so the yellow pyramid
  // visibly grows/shrinks with FOV ext m. The footprint stays at `distance`.
  demoCam.far = extension;
  demoCam.updateProjectionMatrix();
  demoCam.updateMatrixWorld(true);
}

function applyConfig() {
  const c = config;

  // Conveyor
  conveyorGroup.position.set(c.conveyor.pos.x, c.conveyor.pos.y, c.conveyor.pos.z);
  conveyorGroup.rotation.set(deg(c.conveyor.rot.x), deg(c.conveyor.rot.y), deg(c.conveyor.rot.z));
  const cl = c.conveyor.size.l, cw = c.conveyor.size.w, ch = c.conveyor.size.h;
  belt.scale.set(cw, cl, ch);

  // Rails are split around the sensor-to-scale window. World Y positions are
  // converted to conveyor-local Y so rotated conveyors keep the same gap.
  conveyorGroup.updateMatrixWorld(true);
  const railMin = -cl / 2 - 0.025;
  const railMax = cl / 2 + 0.025;
  const clampRailY = (y) => Math.min(railMax, Math.max(railMin, y));
  const localRailY = (worldY) => conveyorGroup.worldToLocal(
    new THREE.Vector3(c.conveyor.pos.x, worldY, c.conveyor.pos.z),
  ).y;
  const gapStart = clampRailY(localRailY(c.sensor.y));
  const scaleNearY = c.scale.pos.y - c.scale.size.l / 2;
  const gapEnd = Math.max(gapStart, clampRailY(localRailY(scaleNearY)));
  rails.forEach(({ mesh, side, segment }) => {
    const start = segment === 'beforeSensor' ? railMin : gapEnd;
    const end = segment === 'beforeSensor' ? gapStart : railMax;
    const length = end - start;
    mesh.visible = length > 0.02;
    if (!mesh.visible) return;
    mesh.position.set(side * (cw / 2 + 0.02), (start + end) / 2, ch / 2 + 0.045);
    mesh.scale.set(0.04, length, 0.09);
  });
  legs.forEach((leg, i) => {
    const sx = i < 2 ? -1 : 1;
    const sy = i % 2 === 0 ? -1 : 1;
    leg.position.set(sx * (cw / 2 - 0.05), sy * (cl / 2 - 0.2), -ch / 2 - 0.20);
    leg.scale.set(0.06, 0.06, 0.40);
  });
  rollers.forEach((roller, i) => {
    roller.position.set(0, (i === 0 ? -1 : 1) * (cl / 2 - 0.02), -ch / 2 - 0.03);
    roller.scale.y = cw;
  });

  // Camera rigs + PiP camera
  firstCamera();
  syncCameraRigs();
  if (!cameraById(activeCameraId)) activeCameraId = firstCamera().id;
  const cam = selectedCamera();
  configureDemoCam(cam);
  footprint.visible = c.fov.show;
  camHelper.visible = c.fov.show;
  camHelper.update();
  updateFootprint();

  // Scale
  scaleGroup.position.set(c.scale.pos.x, c.scale.pos.y, c.scale.pos.z);
  scaleGroup.rotation.set(deg(c.scale.rot.x), deg(c.scale.rot.y), deg(c.scale.rot.z));
  platform.scale.set(c.scale.size.w, c.scale.size.l, c.scale.size.h);

  // Sink
  sinkGroup.position.set(c.sink.pos.x, c.sink.pos.y, c.sink.pos.z);
  sinkGroup.rotation.set(deg(c.sink.rot.x), deg(c.sink.rot.y), deg(c.sink.rot.z));
  sinkMesh.scale.set(c.sink.size.w, c.sink.size.l, c.sink.size.h);

  // Box sensor
  sensorGroup.position.set(c.conveyor.pos.x, c.sensor.y, c.conveyor.pos.z);
  sensorLabel.userData.setText(`SENSOR ${Math.round(c.sensor.y * 1000)} mm`);

  // Per-object labels: local transform + size owned by each object.
  const applyObjectLabel = (mesh, obj) => {
    const label = obj.label;
    mesh.visible = c.labels.show;
    mesh.position.set(label.pos.x, label.pos.y, label.pos.z);
    mesh.rotation.set(deg(label.rot.x), deg(label.rot.y), deg(label.rot.z));
    mesh.scale.set(label.size.l, label.size.w, Math.max(0.001, label.size.h));
  };
  applyObjectLabel(sensorLabel, c.sensor);
  applyObjectLabel(scaleLabel, c.scale);
  applyObjectLabel(sinkLabel, c.sink);
  for (const b of boxes) {
    if (b.labelMesh) b.labelMesh.visible = c.labels.show;
  }

  document.getElementById('speedValue').textContent = `${c.conveyor.speed.toFixed(2)} m/s`;
  document.getElementById('fovValue').textContent =
    `${cam.fovAlong.toFixed(2)} × ${cam.fovAcross.toFixed(2)} m · ${cam.sensorPxX}×${cam.sensorPxY} px`;
  refreshCameraControls();
  refreshHudControls();
  maybeRefreshTree();
  // Persistence is handled by the editor/sim commit path, not by every snapshot.
}

// ---------------------------------------------------------------------------
// Sim bridge: the browser sends edits; snapshots are the only scene state.
// ---------------------------------------------------------------------------
function sceneConfigFromEditor(options = {}) {
  const c = config;
  const primary = firstCamera();
  return {
    conveyor_pos: vec(c.conveyor.pos),
    conveyor_rot_deg: vec(c.conveyor.rot),
    conveyor_size: sceneSize(c.conveyor.size), // x = W, y = L, z = H
    conveyor_speed: c.conveyor.speed,
    sensor_y: c.sensor.y,

    camera_pose: vec(primary.pos),
    camera_rot_deg: vec(primary.rot),
    camera_size: sceneSize(primary.size),
    fov_y_m: primary.fovAlong,
    fov_x_m: primary.fovAcross,
    fov_distance: primary.distance,
    fov_extension_m: primary.fovExtension,
    shutter_ms: primary.shutterMs,
    cameras: c.cameras.map((cam) => ({
      id: cam.id,
      name: String(cam.name ?? ''),
      pose: vec(cam.pos),
      rot_deg: vec(cam.rot),
      size: sceneSize(cam.size),
      fov_y_m: cam.fovAlong,
      fov_x_m: cam.fovAcross,
      fov_distance: cam.distance,
      fov_extension_m: cam.fovExtension,
      trigger_anchor: String(cam.trigger_anchor ?? 'off'),
      trigger_offset: Number(cam.trigger_offset) || 0,
      shutter_ms: cam.shutterMs,
      sensor_name: String(cam.sensorName ?? ''),
      sensor_px_x: Math.round(Number(cam.sensorPxX)) || 0,
      sensor_px_y: Math.round(Number(cam.sensorPxY)) || 0,
      pixel_size_um: Number(cam.pixelSizeUm) || 0,
    })),

    scale_pose: vec(c.scale.pos),
    scale_rot_deg: vec(c.scale.rot),
    scale_size: sceneSize(c.scale.size),

    sink_pose: vec(c.sink.pos),
    sink_rot_deg: vec(c.sink.rot),
    sink_size: sceneSize(c.sink.size),

    boxes_pos: vec(c.boxes.pos),
    boxes_rot_deg: vec(c.boxes.rot),
    boxes_size: sceneSize(c.boxes.size),
    boxes_random_size: !!c.boxes.randomSize,
    boxes_min: sceneSize(c.boxes.min),
    boxes_max: sceneSize(c.boxes.max),
    spawn_interval: c.boxes.spawnEvery,

    paused,
    config_seq: configSeq,
    spawn_seq: spawnSeq,
    reset_seq: resetSeq,
    box_overrides: options.boxOverrides ?? [],
    despawn_ids: options.despawnIds ?? [],
  };
}

async function sendConfigBody(body) {
  try {
    const response = await fetch(`${bridgeBase}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    document.getElementById('sourceValue').textContent = 'sim';
  } catch (err) {
    console.warn('[sim] config publish failed', err);
    document.getElementById('sourceValue').textContent = 'sim offline';
  }
}

function scheduleConfigRetry() {
  clearTimeout(configRetryTimer);
  configRetryTimer = setTimeout(() => {
    if (pendingConfigSeq && lastConfigBody) void sendConfigBody(lastConfigBody);
    if (pendingConfigSeq) scheduleConfigRetry();
  }, 1000);
}

function publishConfig(options = {}) {
  if (sourceMode === 'local') return;
  configSeq += 1;
  pendingConfigSeq = configSeq;
  lastConfigBody = JSON.stringify(sceneConfigFromEditor(options));
  void sendConfigBody(lastConfigBody);
  scheduleConfigRetry(); // retry until the sim echoes this config_seq
}

const VIEWER_ONLY_PREFIXES = ['labels.', 'fov.'];
const isViewerOnly = (full) => VIEWER_ONLY_PREFIXES.some((prefix) => full.startsWith(prefix))
  || full.includes('.label.');

function onConfigChanged(full = '') {
  saveCurrentConfig();
  // Labels and FOV overlays are viewer-only, so keep them local.
  if (sourceMode === 'local' || isViewerOnly(full)) applyConfig();
  else void publishConfig();
}

function setPaused(value) {
  paused = !!value;
  document.getElementById('btnPause').textContent = paused ? 'Resume' : 'Pause';
}

function applyCameraConfig(cam, wire) {
  if (typeof wire.name === 'string') cam.name = wire.name;
  const pos = vec(wire.pose ?? wire.pos ?? cam.pos);
  cam.pos.x = pos.x; cam.pos.y = pos.y; cam.pos.z = pos.z;
  const rot = vec(wire.rot_deg ?? wire.rot ?? cam.rot);
  cam.rot.x = rot.x; cam.rot.y = rot.y; cam.rot.z = rot.z;
  const size = wire.size ? sizeFromVec(wire.size) : copySize(cam.size);
  cam.size.l = size.l; cam.size.w = size.w; cam.size.h = size.h;
  cam.fovAlong = wire.fov_y_m ?? wire.fovAlong ?? cam.fovAlong;
  cam.fovAcross = wire.fov_x_m ?? wire.fovAcross ?? cam.fovAcross;
  cam.distance = wire.fov_distance ?? wire.distance ?? cam.distance;
  cam.fovExtension = wire.fov_extension_m ?? wire.fovExtension ?? cam.fovExtension;
  const anchor = String(wire.trigger_anchor ?? cam.trigger_anchor ?? 'off').trim().toLowerCase();
  cam.trigger_anchor = ['off', 'middle', 'begin', 'end'].includes(anchor) ? anchor : 'off';
  cam.trigger_offset = Number.isFinite(wire.trigger_offset)
    ? wire.trigger_offset
    : (Number.isFinite(cam.trigger_offset) ? cam.trigger_offset : 0);
  cam.shutterMs = wire.shutter_ms ?? wire.shutterMs ?? cam.shutterMs;
  const pxX = Math.round(Number(wire.sensor_px_x));
  const pxY = Math.round(Number(wire.sensor_px_y));
  if (Number.isFinite(pxX) && pxX > 0) cam.sensorPxX = pxX;
  if (Number.isFinite(pxY) && pxY > 0) cam.sensorPxY = pxY;
  const sizeUm = Number(wire.pixel_size_um);
  if (Number.isFinite(sizeUm) && sizeUm > 0) cam.pixelSizeUm = sizeUm;
  if (typeof wire.sensor_name === 'string') cam.sensorName = wire.sensor_name;
}

// ---------------------------------------------------------------------------
// Sensor format <-> FOV ratio. The camera always outputs images in its sensor
// pixel format, so the FOV footprint must keep the same X/Y ratio. Depending
// on which value was edited, the other dimension follows the pixel ratio.
// ---------------------------------------------------------------------------
function normalizeSensorFields(cam) {
  cam.sensorPxX = Math.max(1, Math.round(Number(cam.sensorPxX) || 1));
  cam.sensorPxY = Math.max(1, Math.round(Number(cam.sensorPxY) || 1));
  const sizeUm = Number(cam.pixelSizeUm);
  cam.pixelSizeUm = Number.isFinite(sizeUm) && sizeUm > 0 ? sizeUm : DEFAULT_PIXEL_SIZE_UM;
}

function syncCameraFovRatio(cam, keep = 'fovAlong') {
  normalizeSensorFields(cam);
  const ratio = cam.sensorPxX / cam.sensorPxY;
  if (keep === 'fovAcross') {
    const across = Math.max(0.01, Number(cam.fovAcross) || 0.01);
    cam.fovAcross = across;
    cam.fovAlong = Math.max(0.01, across / ratio);
  } else {
    const along = Math.max(0.01, Number(cam.fovAlong) || 0.01);
    cam.fovAlong = along;
    cam.fovAcross = Math.max(0.01, along * ratio);
  }
}

// Update the open camera editor inputs after a ratio sync changed paired values.
function refreshCameraSectionInputs(cam) {
  const key = `camera:${cam.id}`;
  if (selectedKey !== key) return;
  for (const field of ['fovAlong', 'fovAcross', 'sensorPxX', 'sensorPxY', 'pixelSizeUm', 'sensorName']) {
    const input = uiRefs[`${key}.${field}`];
    if (input && document.activeElement !== input) {
      input.value = field === 'sensorName' ? (cam.sensorName || '') : cam[field];
    }
  }
}

// Camera edits keep the FOV ratio locked to the sensor pixel ratio.
function onCameraFieldChanged(full = '') {
  const dot = full.indexOf('.');
  const key = dot > 0 ? full.slice(0, dot) : full;    // e.g. 'camera:3'
  const field = dot > 0 ? full.slice(dot + 1) : '';   // e.g. 'fovAlong'
  const cam = key.startsWith('camera:') ? cameraById(Number(key.slice('camera:'.length))) : null;
  if (cam) {
    if (field === 'fovAcross') {
      syncCameraFovRatio(cam, 'fovAcross');
    } else if (['sensorPxX', 'sensorPxY', 'fovAlong', 'sensorName'].includes(field)) {
      syncCameraFovRatio(cam, 'fovAlong');
    } else if (field === 'pixelSizeUm') {
      normalizeSensorFields(cam);
    }
    refreshCameraSectionInputs(cam);
  }
  onConfigChanged(full);
}

// Update camera objects in place so any open sidebar inputs stay bound to them.
function applyCamerasFromWire(wireCameras, sc) {
  const incoming = Array.isArray(wireCameras) ? wireCameras : [];
  if (!incoming.length) {
    applyCameraConfig(firstCamera(), sc);
    return;
  }

  const existing = new Map(config.cameras.map((cam) => [cam.id, cam]));
  const usedIds = new Set();
  const next = [];
  for (const wire of incoming) {
    let id = Number(wire.id) || 1;
    while (usedIds.has(id)) id += 1;
    usedIds.add(id);
    let cam = existing.get(id);
    if (!cam) cam = makeCamera(id, `CAM ${id}`, wire.pose, wire.rot_deg, 0.60, 0.40);
    applyCameraConfig(cam, wire);
    existing.delete(id);
    next.push(cam);
  }
  config.cameras = next;

  if (selectedKey?.startsWith('camera:') && !cameraById(Number(selectedKey.slice(7)))) {
    selectedKey = null;
    selectedObj = null;
    selectionBox.visible = false;
  }
}

function applySceneConfig(sc) {
  if (!sc) return;
  config.conveyor.pos = vec(sc.conveyor_pos ?? config.conveyor.pos);
  config.conveyor.rot = vec(sc.conveyor_rot_deg ?? config.conveyor.rot);
  config.conveyor.size = sc.conveyor_size ? sizeFromVec(sc.conveyor_size) : copySize(config.conveyor.size);
  config.conveyor.speed = sc.conveyor_speed ?? config.conveyor.speed;
  config.sensor.y = Number.isFinite(sc.sensor_y) ? sc.sensor_y : config.sensor.y;

  applyCamerasFromWire(sc.cameras, sc);

  config.scale.pos = vec(sc.scale_pose ?? config.scale.pos);
  config.scale.rot = vec(sc.scale_rot_deg ?? config.scale.rot);
  config.scale.size = sc.scale_size ? sizeFromVec(sc.scale_size) : copySize(config.scale.size);

  config.sink.pos = vec(sc.sink_pose ?? config.sink.pos);
  config.sink.rot = vec(sc.sink_rot_deg ?? config.sink.rot);
  config.sink.size = sc.sink_size ? sizeFromVec(sc.sink_size) : copySize(config.sink.size);

  config.boxes.pos = vec(sc.boxes_pos ?? config.boxes.pos);
  config.boxes.rot = vec(sc.boxes_rot_deg ?? config.boxes.rot);
  config.boxes.size = sc.boxes_size ? sizeFromVec(sc.boxes_size) : copySize(config.boxes.size);
  config.boxes.randomSize = sc.boxes_random_size ?? config.boxes.randomSize;
  config.boxes.min = sc.boxes_min ? sizeFromVec(sc.boxes_min) : copySize(config.boxes.min);
  config.boxes.max = sc.boxes_max ? sizeFromVec(sc.boxes_max) : copySize(config.boxes.max);
  config.boxes.spawnEvery = sc.spawn_interval ?? config.boxes.spawnEvery;

  // labels.show and fov.show are viewer-only; snapshots do not overwrite them.
  applyConfig();
}

function syncBoxes(simBoxes) {
  const incoming = Array.isArray(simBoxes) ? simBoxes : [];
  const seen = new Set();

  for (const sb of incoming) {
    const id = Number(sb.id);
    if (!Number.isFinite(id)) continue;
    seen.add(id);

    const pose = vec(sb.pose);
    const rot = vec(sb.rot_deg);
    const size = sizeFromVec(sb.size);
    let rec = boxes.find((b) => b.id === id);

    if (!rec) {
      const material = new THREE.MeshStandardMaterial({
        color: palette[id % palette.length],
        roughness: 0.72,
        metalness: 0.05,
      });
      const mesh = makeBox(size, pose, rot, material, boxEdgeMat);
      mesh.userData.objectKey = `box:${id}`;
      rec = {
        id, mesh, l: size.l, w: size.w, h: size.h, weight: 0, vz: 0,
        labelData: null, labelKey: '', labelMesh: null, triggerPrevY: new Map(),
      };
      mesh.userData.boxRecord = rec;
      boxes.push(rec);
      nextBoxId = Math.max(nextBoxId, id + 1);
    }

    rec.mesh.position.set(pose.x, pose.y, pose.z);
    rec.mesh.rotation.set(deg(rot.x), deg(rot.y), deg(rot.z));
    rec.mesh.scale.set(size.w, size.l, size.h);
    rec.l = size.l;
    rec.w = size.w;
    rec.h = size.h;
    rec.weight = Number.isFinite(sb.weight_kg) ? sb.weight_kg : weightFor(size.l, size.w, size.h);
    setBoxLabelData(rec, labelDataFromWire(sb));
    updateBoxReadout(rec);
  }

  for (let i = boxes.length - 1; i >= 0; i--) {
    if (!seen.has(boxes[i].id)) {
      disposeBox(boxes[i]);
      boxes.splice(i, 1);
    }
  }
  maybeRefreshTree();
}

function applySnapshot(snapshot) {
  const sSeq = snapshot.config?.config_seq ?? 0;
  if (pendingConfigSeq && sSeq < pendingConfigSeq) return; // wait for our edit to round-trip
  if (pendingConfigSeq) {
    clearTimeout(configRetryTimer);
    configRetryTimer = null;
    pendingConfigSeq = 0;
  }

  applySceneConfig(snapshot.config);
  syncBoxes(snapshot.boxes);

  const kg = Number.isFinite(snapshot.scale_kg) ? snapshot.scale_kg : 0;
  const text = kg > 0 ? `${kg.toFixed(1)} kg` : '--- kg';
  scaleLabel.userData.setText(text);
  document.getElementById('scaleValue').textContent = text;

  const simPaused = !!snapshot.config?.paused;
  if (lastBeltStamp !== null && !simPaused) {
    const elapsed = Math.max(0, snapshot.stamp_sec - lastBeltStamp);
    beltTexture.offset.x = (beltTexture.offset.x + (elapsed * snapshot.conveyor_speed) / 0.25) % 1;
  }
  lastBeltStamp = snapshot.stamp_sec;
  setPaused(simPaused);
  document.getElementById('count').textContent = String(boxes.length);
}

let uiRefs = {};

// ---------------------------------------------------------------------------
// Sidebar: only the selected object is shown
// ---------------------------------------------------------------------------
const baseFields = [
  ['pos.x', 'X ac', 0.01], ['pos.y', 'Y tr', 0.01], ['pos.z', 'Z up', 0.01],
  ['rot.x', 'RX°', 1], ['rot.y', 'RY°', 1], ['rot.z', 'RZ°', 1],
  ['size.l', 'L(Y)', 0.01], ['size.w', 'W(X)', 0.01], ['size.h', 'H(Z)', 0.01],
];

const labelFields = [
  ['pos.x', 'X ac', 0.01], ['pos.y', 'Y tr', 0.01], ['pos.z', 'Z up', 0.01],
  ['rot.x', 'RX°', 1], ['rot.y', 'RY°', 1], ['rot.z', 'RZ°', 1],
  ['size.l', 'W(X)', 0.01], ['size.w', 'H(Y)', 0.01], ['size.h', 'depth', 0.01],
];

const cameraFields = [['name', 'name', 'text'], ...baseFields,
  ['sensorName', 'sensor preset', 'sensor'],
  ['sensorPxX', 'sensor px X', 1], ['sensorPxY', 'sensor px Y', 1], ['pixelSizeUm', 'pixel µm', 0.05],
  ['fovAlong', 'FOV Y', 0.01], ['fovAcross', 'FOV X', 0.01], ['distance', 'FOV dist', 0.01],
  ['fovExtension', 'FOV ext m', 0.01],
  ['trigger_anchor', 'trigger at', 'select:off,middle,begin,end'],
  ['trigger_offset', 'trig offset mm', 'mm'],
  ['shutterMs', 'shutter ms', 0.5]];

const fieldDefs = {
  conveyor: [...baseFields, ['speed', 'speed m/s', 0.01]],
  sensor: [['y', 'sensor Y mm', 'mm']],
  scale: [...baseFields],
  sink: [...baseFields],
  boxes: [...baseFields,
    ['randomSize', 'random size', null],
    ['min.l', 'min L', 0.01], ['min.w', 'min W', 0.01], ['min.h', 'min H', 0.01],
    ['max.l', 'max L', 0.01], ['max.w', 'max W', 0.01], ['max.h', 'max H', 0.01],
    ['spawnEvery', 'every s', 0.1]],
};

let selectedKey = null;
let selectedObj = null;
let boxWeightEl = null;
let boxTelemetryEl = null;
let lastTreeCount = -1;
let lastCameraCount = -1;

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, path, value) {
  const parts = path.split('.');
  const last = parts.pop();
  const target = parts.reduce((o, k) => o[k], obj);
  target[last] = value;
}

function addSection(sidebar, sectionKey, target, defs, onChange, options = {}) {
  const sec = document.createElement('div');
  sec.className = 'sec';
  const heading = document.createElement('h3');
  heading.textContent = options.heading ?? sectionKey;
  sec.appendChild(heading);
  const grid = document.createElement('div');
  grid.className = 'grid';
  const prefix = options.prefix ?? sectionKey;

  for (const [path, label, step] of defs) {
    const full = `${prefix}.${path}`;
    if (step === 'text') {
      const wrap = document.createElement('label');
      wrap.className = 'wide';
      wrap.textContent = label;
      const input = document.createElement('input');
      input.type = 'text';
      input.value = getPath(target, path) ?? '';
      input.addEventListener('input', () => {
        setPath(target, path, input.value);
        onChange(full);
      });
      wrap.appendChild(input);
      grid.appendChild(wrap);
      uiRefs[full] = input;
    } else if (step === 'sensor') {
      // Searchable standard-sensor picker backed by the Kowa lens calculator
      // database. Picking a preset fills pixels/pixel size and re-ratios the
      // FOV; the update button re-fetches fresh values via the bridge.
      const wrap = document.createElement('label');
      wrap.className = 'wide sensorPreset';
      wrap.textContent = label;
      const row = document.createElement('div');
      row.className = 'presetRow';
      const listId = 'sensorOptions';
      const input = document.createElement('input');
      input.type = 'text';
      input.setAttribute('list', listId);
      input.setAttribute('autocomplete', 'off');
      input.placeholder = 'search standard sensor…';
      input.value = getPath(target, path) ?? '';
      const list = document.createElement('datalist');
      list.id = listId;
      for (const sensor of sensorDb) {
        const option = document.createElement('option');
        option.value = sensor.name;
        option.label = `${sensor.pxX}×${sensor.pxY} px · ${sensor.pixelSizeUm} µm · ${sensor.manufacturer}`;
        list.appendChild(option);
      }
      const applySensor = (sensor) => {
        target.sensorName = sensor.name;
        target.sensorPxX = Math.round(sensor.pxX);
        target.sensorPxY = Math.round(sensor.pxY);
        target.pixelSizeUm = Number(sensor.pixelSizeUm);
        onChange(full);
      };
      input.addEventListener('change', () => {
        const sensor = sensorByName(input.value);
        if (!sensor) {
          input.value = getPath(target, 'sensorName') ?? '';
          return;
        }
        applySensor(sensor);
      });
      const updateBtn = document.createElement('button');
      updateBtn.type = 'button';
      updateBtn.className = 'sensorUpdate';
      updateBtn.textContent = '⟳';
      updateBtn.title = 'Fetch fresh sensor values from the Kowa lens calculator (via the bridge) and re-apply them to this camera';
      updateBtn.addEventListener('click', async () => {
        updateBtn.disabled = true;
        const previous = updateBtn.textContent;
        updateBtn.textContent = '…';
        const fresh = await refreshSensorDb(true);
        const sensor = sensorByName(getPath(target, 'sensorName'));
        if (sensor) applySensor(sensor);
        updateBtn.textContent = fresh ? '✓' : '✗';
        setTimeout(() => {
          updateBtn.textContent = previous;
          updateBtn.disabled = false;
        }, 1200);
      });
      row.append(input, updateBtn);
      wrap.appendChild(row);
      grid.appendChild(wrap);
      uiRefs[full] = input;
    } else if (typeof step === 'string' && step.startsWith('select:')) {
      const options = step.slice(7).split(',');
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const select = document.createElement('select');
      for (const value of options) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        select.appendChild(option);
      }
      select.value = options.includes(String(getPath(target, path))) ? String(getPath(target, path)) : options[0];
      select.addEventListener('change', () => {
        setPath(target, path, select.value);
        onChange(full);
      });
      wrap.appendChild(select);
      grid.appendChild(wrap);
      uiRefs[full] = select;
    } else if (step === null) {
      const wrap = document.createElement('label');
      wrap.className = 'check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!getPath(target, path);
      input.addEventListener('change', () => {
        setPath(target, path, input.checked);
        onChange(full);
      });
      wrap.appendChild(input);
      wrap.appendChild(document.createTextNode(label));
      grid.appendChild(wrap);
      uiRefs[full] = input;
    } else if (step === 'mm') {
      // Stored/wire values stay in metres; the UI presents millimetres.
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const input = document.createElement('input');
      input.type = 'number';
      input.step = '1';
      input.value = Math.round((Number(getPath(target, path)) || 0) * 1000);
      input.addEventListener('input', () => {
        const mm = parseFloat(input.value);
        if (Number.isNaN(mm)) return;
        setPath(target, path, mm / 1000);
        onChange(full);
      });
      wrap.appendChild(input);
      grid.appendChild(wrap);
      uiRefs[full] = input;
    } else {
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const input = document.createElement('input');
      input.type = 'number';
      input.step = String(step);
      input.value = getPath(target, path);
      input.addEventListener('input', () => {
        const value = parseFloat(input.value);
        if (Number.isNaN(value)) return;
        setPath(target, path, value);
        onChange(full);
      });
      wrap.appendChild(input);
      grid.appendChild(wrap);
      uiRefs[full] = input;
    }
  }
  sec.appendChild(grid);
  sidebar.appendChild(sec);
}

function formatBoxTelemetry(rec) {
  const sy = sensorY();
  const centerY = rec.mesh.position.y;
  const beginY = centerY + rec.l / 2;
  const endY = centerY - rec.l / 2;
  const deltaMm = Math.round((centerY - sy) * 1000);
  const signedDelta = `${deltaMm >= 0 ? '+' : ''}${deltaMm}`;
  return [
    `sensor: ${Math.round(sy * 1000)} mm · NO ${boxSignal(rec) ? 'HIGH' : 'LOW'}`,
    `center: ${Math.round(centerY * 1000)} mm (Δ ${signedDelta} mm)`,
    `begin: ${Math.round(beginY * 1000)} mm · end: ${Math.round(endY * 1000)} mm`,
  ].join('\n');
}

function updateBoxReadout(rec) {
  if (selectedKey !== `box:${rec.id}`) return;
  if (boxWeightEl) boxWeightEl.textContent = `weight: ${rec.weight.toFixed(1)} kg`;
  if (boxTelemetryEl) boxTelemetryEl.textContent = formatBoxTelemetry(rec);
}

function updateSelectedBoxTelemetry() {
  if (!selectedKey?.startsWith('box:')) return;
  const rec = boxes.find((b) => `box:${b.id}` === selectedKey);
  if (rec) updateBoxReadout(rec);
}

function makeBoxConfig(rec) {
  return {
    pos: { x: rec.mesh.position.x, y: rec.mesh.position.y, z: rec.mesh.position.z },
    rot: { x: rad(rec.mesh.rotation.x), y: rad(rec.mesh.rotation.y), z: rad(rec.mesh.rotation.z) },
    size: { l: rec.l, w: rec.w, h: rec.h },
  };
}

function commitBoxConfig(rec, bc) {
  if (sourceMode === 'local') {
    applyBoxConfig(rec, bc);
    return;
  }
  void publishConfig({
    boxOverrides: [{
      id: rec.id,
      pose: vec(bc.pos),
      rot_deg: vec(bc.rot),
      size: { x: bc.size.w, y: bc.size.l, z: bc.size.h },
      weight_kg: rec.weight,
    }],
  });
}

function applyBoxConfig(rec, bc) {
  rec.mesh.position.set(bc.pos.x, bc.pos.y, bc.pos.z);
  rec.mesh.rotation.set(deg(bc.rot.x), deg(bc.rot.y), deg(bc.rot.z));
  rec.mesh.scale.set(bc.size.w, bc.size.l, bc.size.h);
  rec.l = bc.size.l;
  rec.w = bc.size.w;
  rec.h = bc.size.h;
  rec.weight = weightFor(rec.l, rec.w, rec.h);
  refreshBoxLabel(rec);
  updateBoxReadout(rec);
}

function makeTreeItem(label, key, isGroup = false, isChild = false, onClick = null) {
  const item = document.createElement('div');
  item.className = 'item' + (isGroup ? ' group' : '') + (isChild ? ' child' : '') + (onClick ? ' add' : '');
  item.textContent = label;
  item.addEventListener('click', () => (onClick ? onClick() : selectByKey(key)));
  return item;
}

function addDeleteButton(sidebar, label, onClick, disabled = false, title = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'delete';
  button.textContent = label;
  button.disabled = disabled;
  if (title) button.title = title;
  button.addEventListener('click', onClick);
  sidebar.appendChild(button);
}

function deleteCamera(id) {
  const cam = cameraById(id);
  if (!cam || config.cameras.length <= 1) return;
  if (!window.confirm(`Delete ${cameraLabel(cam)}?`)) return;

  config.cameras = config.cameras.filter((entry) => entry.id !== id);
  for (const key of Array.from(capturedTriggers)) {
    if (key.startsWith(`${id}:`)) capturedTriggers.delete(key);
  }
  latestLabelImages.delete(id);
  if (activeCameraId === id) activeCameraId = firstCamera().id;
  if (selectedKey === `camera:${id}`) {
    selectedKey = null;
    selectedObj = null;
    selectionBox.visible = false;
  }
  saveCurrentConfig();
  applyConfig();
  refreshPipModeUI();
  rebuildSidebar();
  if (sourceMode !== 'local') publishConfig();
}

function deleteBox(rec) {
  if (!rec) return;
  const index = boxes.indexOf(rec);
  if (index < 0) return;
  if (!window.confirm(`Delete box ${rec.id}?`)) return;

  boxes.splice(index, 1);
  disposeBox(rec); // also clears the selection and trigger history
  updateScale();
  if (sourceMode !== 'local') publishConfig({ despawnIds: [rec.id] });
}

function addCamera() {
  const base = cameraById(activeCameraId) || firstCamera();
  const nextId = config.cameras.reduce((max, cam) => Math.max(max, Number(cam.id) || 0), 0) + 1;
  const cam = cloneCamera(base);
  cam.id = nextId;
  cam.name = `CAM ${nextId}`;
  cam.pos = { ...base.pos };
  cam.rot = { ...base.rot };
  cam.size = copySize(base.size);
  // New cameras start from the standard 1 m footprint and 1.2 m pyramid.
  cam.distance = 1.0;
  cam.fovExtension = DEFAULT_FOV_EXTENSION_M;
  cam.shutterMs = DEFAULT_SHUTTER_MS;
  config.cameras.push(cam);
  activeCameraId = nextId;
  saveCurrentConfig();
  applyConfig();
  refreshCameraControls(true);
  selectByKey(`camera:${nextId}`);
  if (sourceMode !== 'local') publishConfig();
}

function selectByKey(key) {
  if (key === 'cameras') {
    selectedKey = null;
    selectedObj = null;
    selectionBox.visible = false;
    rebuildSidebar();
    return;
  }
  selectedKey = key;
  if (key.startsWith('box:')) {
    const rec = boxes.find((b) => `box:${b.id}` === key);
    selectedObj = rec ? rec.mesh : null;
  } else if (key.startsWith('camera:')) {
    selectedObj = cameraRigs.get(Number(key.slice(7)))?.group || null;
  } else if (key === 'boxes') {
    selectedObj = null; // pseudo-objects: no 3D outline
  } else {
    selectedObj = scene.children.find((obj) => obj.userData.objectKey === key) || null;
  }

  if (selectedObj) {
    selectionBox.box.setFromObject(selectedObj);
    selectionBox.visible = !selectionBox.box.isEmpty();
  } else {
    selectionBox.visible = false;
  }
  rebuildSidebar();
}

function rebuildSidebar() {
  const sidebar = document.getElementById('sidebar');
  sidebar.innerHTML = '';
  uiRefs = {};
  boxWeightEl = null;
  boxTelemetryEl = null;

  const header = document.createElement('div');
  header.className = 'objectsHeader';
  const heading = document.createElement('span');
  heading.textContent = 'OBJECTS';
  const addCam = document.createElement('button');
  addCam.type = 'button';
  addCam.textContent = '+ CAM';
  addCam.title = 'Add another camera';
  addCam.addEventListener('click', addCamera);
  header.append(heading, addCam);
  sidebar.appendChild(header);

  if (!selectedKey) {
    const tree = document.createElement('div');
    tree.className = 'tree';
    tree.appendChild(makeTreeItem('conveyor', 'conveyor'));
    tree.appendChild(makeTreeItem('sensor', 'sensor'));
    tree.appendChild(makeTreeItem('cameras', 'cameras', true));
    config.cameras.forEach((cam) => {
      tree.appendChild(makeTreeItem(cameraLabel(cam), `camera:${cam.id}`, false, true));
    });
    tree.appendChild(makeTreeItem('+ add camera', null, false, true, addCamera));
    tree.appendChild(makeTreeItem('scale', 'scale'));
    tree.appendChild(makeTreeItem('sink', 'sink'));
    tree.appendChild(makeTreeItem('boxes', 'boxes', true));
    boxes.forEach((b) => tree.appendChild(makeTreeItem(`box:${b.id}`, `box:${b.id}`, false, true)));
    sidebar.appendChild(tree);
    lastTreeCount = boxes.length;
    lastCameraCount = config.cameras.length;
    return;
  }

  if (selectedKey.startsWith('camera:')) {
    const cam = cameraById(Number(selectedKey.slice(7)));
    if (!cam) {
      selectedKey = null;
      selectedObj = null;
      selectionBox.visible = false;
      rebuildSidebar();
      return;
    }
    addSection(sidebar, selectedKey, cam, cameraFields, onCameraFieldChanged);
    addDeleteButton(
      sidebar, 'Delete camera', () => deleteCamera(cam.id),
      config.cameras.length <= 1,
      config.cameras.length <= 1 ? 'At least one camera is required' : '',
    );
    return;
  }

  if (selectedKey.startsWith('box:')) {
    const rec = boxes.find((b) => `box:${b.id}` === selectedKey);
    if (!rec) {
      selectedKey = null;
      selectedObj = null;
      selectionBox.visible = false;
      rebuildSidebar();
      return;
    }
    const bc = makeBoxConfig(rec);
    addSection(sidebar, selectedKey, bc, baseFields, () => commitBoxConfig(rec, bc));
    boxWeightEl = document.createElement('div');
    boxWeightEl.className = 'check';
    sidebar.appendChild(boxWeightEl);
    boxTelemetryEl = document.createElement('div');
    boxTelemetryEl.className = 'telemetry';
    sidebar.appendChild(boxTelemetryEl);
    updateBoxReadout(rec);
    addDeleteButton(sidebar, 'Delete box', () => deleteBox(rec));
    return;
  }

  addSection(sidebar, selectedKey, config[selectedKey], fieldDefs[selectedKey], onConfigChanged);
  if (['sensor', 'scale', 'sink'].includes(selectedKey)) {
    addSection(
      sidebar, 'label', config[selectedKey].label, labelFields, onConfigChanged,
      { heading: 'label', prefix: `${selectedKey}.label` },
    );
  }
}

function maybeRefreshTree() {
  if (!selectedKey && (boxes.length !== lastTreeCount || config.cameras.length !== lastCameraCount)) {
    rebuildSidebar();
  }
}

const sidebarTab = document.getElementById('sidebarTab');
sidebarTab.addEventListener('click', () => {
  const open = document.body.classList.toggle('sidebar-open');
  sidebarTab.textContent = 'OBJECTS';
  sidebarTab.setAttribute('aria-expanded', String(open));
});

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------
const boxes = [];
const palette = [0x4fc3f7, 0xffb74d, 0x81c784, 0xba68c8, 0xe57373, 0x9575cd];
let nextBoxId = 1;

function weightFor(l, w, h) {
  const b = config.boxes;
  const minV = b.min.l * b.min.w * b.min.h;
  const maxV = b.max.l * b.max.w * b.max.h;
  const t = THREE.MathUtils.clamp((l * w * h - minV) / (maxV - minV), 0, 1);
  return 1 + 9 * t;
}

function spawnBox() {
  const b = config.boxes;
  let l, w, h;
  if (b.randomSize) {
    l = rand(b.min.l, b.max.l);
    w = rand(b.min.w, b.max.w);
    h = rand(b.min.h, b.max.h);
  } else {
    l = b.size.l;
    w = b.size.w;
    h = b.size.h;
  }

  const halfWidth = config.conveyor.size.w / 2;
  const xLimit = Math.max(0, halfWidth - w / 2);
  const x = THREE.MathUtils.clamp(b.pos.x + rand(-xLimit, xLimit), -xLimit, xLimit);
  const material = new THREE.MeshStandardMaterial({
    color: palette[Math.floor(Math.random() * palette.length)],
    roughness: 0.72,
    metalness: 0.05,
  });
  const mesh = makeBox({ l, w, h }, { x, y: b.pos.y, z: b.pos.z + h / 2 }, b.rot, material, boxEdgeMat);
  const id = nextBoxId++;
  mesh.userData.objectKey = `box:${id}`;
  const rec = {
    id, mesh, l, w, h, weight: weightFor(l, w, h), vz: 0,
    labelData: null, labelKey: '', labelMesh: null, triggerPrevY: new Map(),
  };
  mesh.userData.boxRecord = rec;
  setBoxLabelData(rec, randomLocalLabelData(id));
  boxes.push(rec);
}

function disposeBox(b) {
  if (selectedKey === `box:${b.id}`) {
    selectedKey = null;
    selectedObj = null;
    selectionBox.visible = false;
    rebuildSidebar();
  }
  if (b.labelMesh) {
    b.mesh.remove(b.labelMesh);
    b.labelMesh.material.map?.dispose();
    b.labelMesh.material.dispose();
    b.labelMesh = null;
  }
  for (const key of capturedTriggers) {
    if (key.endsWith(`:${b.id}`)) capturedTriggers.delete(key);
  }
  scene.remove(b.mesh);
  b.mesh.material.dispose(); // unitBox / unitEdges are shared
}

function updateScale() {
  const s = config.scale;
  const sy0 = s.pos.y - s.size.l / 2;
  const sy1 = s.pos.y + s.size.l / 2;
  const sx0 = s.pos.x - s.size.w / 2;
  const sx1 = s.pos.x + s.size.w / 2;

  let best = null;
  let bestOverlap = 0;
  for (const b of boxes) {
    const oy = Math.min(b.mesh.position.y + b.l / 2, sy1) - Math.max(b.mesh.position.y - b.l / 2, sy0);
    const ox = Math.min(b.mesh.position.x + b.w / 2, sx1) - Math.max(b.mesh.position.x - b.w / 2, sx0);
    const overlap = oy > 0 && ox > 0 ? Math.min(oy, ox) : 0;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = b;
    }
  }
  const text = best && bestOverlap > 0 ? `${best.weight.toFixed(1)} kg` : '--- kg';
  scaleLabel.userData.setText(text);
  document.getElementById('scaleValue').textContent = text;
}

// ---------------------------------------------------------------------------
// Click-to-select in the 3D viewer
// ---------------------------------------------------------------------------
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDown = null;
const pickIgnore = new Set([camHelper, footprint, selectionBox]);

renderer.domElement.addEventListener('pointerdown', (event) => {
  pointerDown = { x: event.clientX, y: event.clientY };
});
renderer.domElement.addEventListener('pointerup', (event) => {
  if (!pointerDown) return;
  const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y);
  pointerDown = null;
  if (moved > 5) return; // it was an orbit drag, not a click

  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, orbitCam);
  const hits = raycaster.intersectObjects(scene.children, true).filter((hit) => {
    let obj = hit.object;
    while (obj) {
      if (!obj.visible || pickIgnore.has(obj)) return false;
      obj = obj.parent;
    }
    return true;
  });

  let picked = null;
  for (const hit of hits) {
    let obj = hit.object;
    while (obj && !obj.userData.objectKey) obj = obj.parent;
    if (obj && obj.userData.objectKey) {
      picked = obj;
      break;
    }
  }

  selectedObj = picked;
  selectedKey = picked ? picked.userData.objectKey : null;
  if (!picked) {
    selectionBox.visible = false;
  } else {
    selectionBox.box.setFromObject(picked);
    selectionBox.visible = !selectionBox.box.isEmpty();
  }
  rebuildSidebar();
});

// ---------------------------------------------------------------------------
// PiP camera view + cropped OCR trigger frames
// ---------------------------------------------------------------------------
// preserveDrawingBuffer is required so a trigger crop can be read back.
const pipRenderer = new THREE.WebGLRenderer({
  canvas: pipCanvas,
  antialias: false,
  preserveDrawingBuffer: true,
});
pipRenderer.setPixelRatio(1);
pipRenderer.outputColorSpace = THREE.SRGBColorSpace;

// The PiP renders at the camera's sensor resolution; the on-screen box keeps
// the same aspect ratio (fitted into the original 320x213 area), and trigger
// captures read the full-resolution pixels.
const PIP_MAX_PX = 8192;
function setPipSize(cam) {
  let w = Math.max(16, Math.round(Number(cam.sensorPxX) || 320));
  let h = Math.max(16, Math.round(Number(cam.sensorPxY) || 213));
  // GPU limit: scale huge sensors down uniformly so the ratio is kept.
  if (w > PIP_MAX_PX || h > PIP_MAX_PX) {
    const scale = Math.min(PIP_MAX_PX / w, PIP_MAX_PX / h);
    w = Math.max(16, Math.round(w * scale));
    h = Math.max(16, Math.round(h * scale));
  }
  if (pipCanvas.width !== w || pipCanvas.height !== h) {
    pipRenderer.setSize(w, h, false);
    const scale = Math.min(320 / w, 213 / h);
    const dw = Math.max(1, Math.floor(w * scale));
    const dh = Math.max(1, Math.floor(h * scale));
    pipView.style.width = `${dw}px`;
    pipView.style.height = `${dh}px`;
    pipCanvas.style.width = `${dw}px`;
    pipCanvas.style.height = `${dh}px`;
  }
}

function selectedTriggerImage() {
  return latestLabelImages.get(selectedCamera().id) || null;
}

function pipTitleText() {
  const cam = selectedCamera();
  const camLabel = cameraLabel(cam);
  const format = ` · ${cam.sensorPxX}×${cam.sensorPxY} px`;
  if (pipMode === 'trigger') {
    const entry = selectedTriggerImage();
    if (!entry) return `LATEST TRIGGER · ${camLabel} · no image yet`;
    return `LATEST TRIGGER · ${camLabel} · box ${entry.payload.box_id}${format}`;
  }
  return `${camLabel} · live view${format}`;
}

function refreshPipModeUI() {
  const entry = pipMode === 'trigger' ? selectedTriggerImage() : null;
  const url = entry?.url || '';
  document.body.classList.toggle('pip-trigger', pipMode === 'trigger');
  document.body.classList.toggle('has-trigger-image', !!url);
  if (url && pipTriggerImage.getAttribute('src') !== url) {
    pipTriggerImage.src = url;
  } else if (!url && pipTriggerImage.hasAttribute('src')) {
    pipTriggerImage.removeAttribute('src');
  }
  for (const [button, active] of [
    [pipLiveButton, pipMode === 'live'],
    [pipTriggerButton, pipMode === 'trigger'],
  ]) {
    if (!button) continue;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  if (pipOpenButton) {
    pipOpenButton.hidden = pipMode !== 'trigger' || !url;
    pipOpenButton.disabled = !url;
  }
  const title = document.getElementById('pipTitle');
  const text = pipTitleText();
  if (title && title.textContent !== text) title.textContent = text;
  updateDetectionOverlay();
}

function setPipMode(mode) {
  pipMode = mode === 'trigger' ? 'trigger' : 'live';
  refreshPipModeUI();
  if (pipMode === 'live') renderPip();
}

function dataUrlForLabelImage(payload) {
  const encoding = String(payload.image_encoding || 'jpeg').toLowerCase();
  const mime = encoding === 'png' ? 'image/png'
    : (encoding === 'jpeg' || encoding === 'jpg') ? 'image/jpeg'
      : `image/${encoding}`;
  return `data:${mime};base64,${payload.image_b64}`;
}

function setLatestLabelImage(payload) {
  if (!isPlainObject(payload) || typeof payload.image_b64 !== 'string' || !payload.image_b64) return false;
  const cameraId = Number(payload.camera_id);
  if (!Number.isFinite(cameraId)) return false;
  const previous = latestLabelImages.get(cameraId);
  if (previous && Number(previous.payload.stamp_sec) === Number(payload.stamp_sec)) return false;
  latestLabelImages.set(cameraId, { payload, url: dataUrlForLabelImage(payload) });
  refreshPipModeUI();
  updateFootprint();
  return true;
}

async function pollLatestLabelImage() {
  if (sourceMode !== 'zenoh') return;
  try {
    const response = await fetch(`${bridgeBase}/label_image/latest`, { cache: 'no-store' });
    if (!response.ok) return;
    setLatestLabelImage(await response.json());
  } catch (err) {
    // The bridge may be offline; the next poll will try again.
  }
}

// ---------------------------------------------------------------------------
// Parcel recognition results (ONNX OCR service) under the camera view.
// Results are tracked per camera; only the selected camera's parcel is shown,
// and its detections are drawn as green boxes on the trigger crop.
// ---------------------------------------------------------------------------
const parcelEls = {
  order: document.getElementById('parcelOrder'),
  barcode: document.getElementById('parcelBarcode'),
  weight: document.getElementById('parcelWeight'),
  country: document.getElementById('parcelCountry'),
};
const latestParcels = new Map(); // camera id -> ParcelResult
const pipDetectionCanvas = document.getElementById('pipDetection');
const pipDetectionCtx = pipDetectionCanvas.getContext('2d');
const DETECTION_COLOR = '#48e0a0';

function setParcelField(el, value) {
  el.textContent = value || '—';
  el.classList.toggle('pending', !value);
}

function resetParcelPanel() {
  for (const el of Object.values(parcelEls)) setParcelField(el, '');
  const meta = document.getElementById('parcelMeta');
  if (meta) meta.textContent = 'waiting…';
}

function renderParcelPanel(parcel) {
  setParcelField(parcelEls.order, String(parcel.order_number || ''));
  const barcode = String(parcel.barcode || '');
  setParcelField(
    parcelEls.barcode,
    barcode && parcel.barcode_format ? `${barcode} (${parcel.barcode_format})` : barcode,
  );
  setParcelField(
    parcelEls.weight,
    Number(parcel.weight_kg) > 0 ? `${Number(parcel.weight_kg).toFixed(1)} kg` : '',
  );
  const code = String(parcel.country_code || '');
  setParcelField(
    parcelEls.country,
    code && parcel.country_name ? `${parcel.country_name} (${code})` : code,
  );
  const meta = document.getElementById('parcelMeta');
  if (meta) {
    meta.textContent = `box ${parcel.box_id} · cam ${parcel.camera_id} · ${parcel.ocr_engine || 'ocr'}`;
  }
}

// Green detection boxes with their tag at the top-left corner:
// code = barcode, ct = country, w = weight, ord = order number, ocr = leftover.
function updateDetectionOverlay() {
  const width = pipView.clientWidth || 320;
  const height = pipView.clientHeight || 213;
  if (pipDetectionCanvas.width !== width || pipDetectionCanvas.height !== height) {
    pipDetectionCanvas.width = width;
    pipDetectionCanvas.height = height;
  }
  const ctx = pipDetectionCtx;
  ctx.clearRect(0, 0, width, height);
  if (pipMode !== 'trigger') return;

  const cameraId = selectedCamera().id;
  const entry = latestLabelImages.get(cameraId);
  const parcel = latestParcels.get(cameraId);
  if (!entry || !parcel || !Array.isArray(parcel.detections)) return;
  // The OCR result must belong to the exact crop being displayed.
  if (Number(parcel.stamp_sec) !== Number(entry.payload.stamp_sec)) return;

  const imgW = Number(entry.payload.image_width) || width;
  const scale = width / imgW;
  ctx.lineWidth = 2;
  ctx.font = 'bold 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  for (const det of parcel.detections) {
    const x = Number(det.x) * scale;
    const y = Number(det.y) * scale;
    const w = Number(det.w) * scale;
    const h = Number(det.h) * scale;
    if (!Number.isFinite(x + y + w + h) || w <= 0 || h <= 0) continue;

    ctx.strokeStyle = DETECTION_COLOR;
    ctx.strokeRect(x, y, w, h);

    const tag = String(det.tag || 'ocr');
    const tagW = ctx.measureText(tag).width + 8;
    const tagY = y >= 15 ? y - 14 : y + 1;
    ctx.fillStyle = DETECTION_COLOR;
    ctx.fillRect(x, tagY, tagW, 13);
    ctx.fillStyle = '#0b0f14';
    ctx.fillText(tag, x + 4, tagY + 10);
  }
}

async function pollLatestParcel() {
  if (sourceMode !== 'zenoh') return;
  const cameraId = selectedCamera().id;
  try {
    const response = await fetch(`${bridgeBase}/parcel/latest?camera=${cameraId}`, { cache: 'no-store' });
    if (!response.ok) return;
    const parcel = await response.json();
    const previous = latestParcels.get(cameraId);
    if (previous && Number(previous.stamp_sec) === Number(parcel.stamp_sec)) return;
    latestParcels.set(cameraId, parcel);
    if (selectedCamera().id === cameraId) {
      renderParcelPanel(parcel);
      updateDetectionOverlay();
    }
  } catch (err) {
    // The bridge may be offline; the next poll will try again.
  }
}

const cropCanvas = document.createElement('canvas');
const cropCtx = cropCanvas.getContext('2d');
const fullFrameCanvas = document.createElement('canvas');
const fullFrameCtx = fullFrameCanvas.getContext('2d', { willReadFrequently: true });
const capturedTriggers = new Set();

function renderPipFor(cam) {
  const hidden = [camHelper, footprint, selectionBox, ...Array.from(cameraRigs.values(), (rig) => rig.group)];
  const wasVisible = hidden.map((obj) => obj.visible);
  hidden.forEach((obj) => { obj.visible = false; });
  setPipSize(cam);
  configureDemoCam(cam);
  pipRenderer.render(scene, demoCam);
  hidden.forEach((obj, i) => { obj.visible = wasVisible[i]; });
}

function renderPip() {
  if (pipMode === 'trigger') return;
  renderPipFor(selectedCamera());
}

function projectToPixels(worldPoint, cam) {
  const p = worldPoint.clone().project(cam);
  return {
    x: (p.x * 0.5 + 0.5) * pipCanvas.width,
    y: (-p.y * 0.5 + 0.5) * pipCanvas.height,
    behind: p.z < -1 || p.z > 1,
  };
}

function labelFacePoint(rec) {
  const local = [
    [0.505, 0, 0], [-0.505, 0, 0], [0, 0.505, 0], [0, -0.505, 0],
  ][Math.max(0, Math.min(3, Number(rec.labelData?.side) || 0))];
  return new THREE.Vector3(...local).applyMatrix4(rec.mesh.matrixWorld);
}

// The projected label plane is only a search window. The actual crop comes
// from the bright label pixels found inside it, not from box geometry.
function projectedLabelRoi(rec, cam) {
  const mesh = rec.labelMesh;
  if (!mesh) return null;
  mesh.updateWorldMatrix(true, false);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const sx of [-0.5, 0.5]) {
    for (const sy of [-0.5, 0.5]) {
      const point = new THREE.Vector3(sx, sy, 0).applyMatrix4(mesh.matrixWorld);
      const p = projectToPixels(point, cam);
      if (p.behind) return null;
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
  }
  return { minX, minY, maxX, maxY };
}

function isLabelPixel(data, offset) {
  const r = data[offset];
  const g = data[offset + 1];
  const b = data[offset + 2];
  const lo = Math.min(r, g, b);
  const hi = Math.max(r, g, b);
  // The shipping label is near-white (#f7f7f2); boxes and belt are coloured
  // or much darker, so brightness + low channel spread isolates the paper.
  return lo >= 185 && hi - lo <= 45;
}

// Flood-fill the largest near-white component inside the ROI and return its
// pixel bounds. The crop is therefore the detected label, not a guessed box.
function detectLabelBBox(imageData, roi) {
  const { data, width, height } = imageData;
  const clamp = THREE.MathUtils.clamp;
  const x0 = clamp(Math.floor(roi.minX - 10), 0, width - 1);
  const y0 = clamp(Math.floor(roi.minY - 10), 0, height - 1);
  const x1 = clamp(Math.ceil(roi.maxX + 10), 0, width - 1);
  const y1 = clamp(Math.ceil(roi.maxY + 10), 0, height - 1);
  const visited = new Uint8Array(width * height);
  const stack = [];
  let best = null;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const start = y * width + x;
      if (visited[start] || !isLabelPixel(data, start * 4)) continue;
      stack.length = 0;
      stack.push(start);
      visited[start] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, count = 0;

      while (stack.length) {
        const idx = stack.pop();
        const py = Math.floor(idx / width);
        const px = idx - py * width;
        count++;
        minX = Math.min(minX, px); maxX = Math.max(maxX, px);
        minY = Math.min(minY, py); maxY = Math.max(maxY, py);

        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < y0 || ny > y1) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            if (nx < x0 || nx > x1) continue;
            const next = ny * width + nx;
            if (visited[next] || !isLabelPixel(data, next * 4)) continue;
            visited[next] = 1;
            stack.push(next);
          }
        }
      }

      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      if (count < 24 || w < 8 || h < 6) continue;
      if (!best || w * h > best.w * best.h) best = { x: minX, y: minY, w, h };
    }
  }

  if (!best) return null;
  // A couple of pixels of margin keep the full rounded border after JPEG.
  const pad = 2;
  const x = clamp(best.x - pad, 0, width - 1);
  const y = clamp(best.y - pad, 0, height - 1);
  return {
    x, y,
    w: Math.min(width - x, best.w + pad * 2),
    h: Math.min(height - y, best.h + pad * 2),
  };
}

async function postLabelImage(payload) {
  try {
    const response = await fetch(`${bridgeBase}/label_image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  } catch (err) {
    console.warn('[ocr] cannot post label image', err);
    return false;
  }
}

// Expand the detected label box to the camera image's aspect ratio (sensor
// format), centred on the label and always containing it fully. The crop that
// is published therefore keeps the original image ratio.
function ratioCropFor(detected, imgW, imgH, ratio) {
  let w = Math.max(detected.w, detected.h * ratio);
  let h = w / ratio;
  if (w > imgW) { w = imgW; h = w / ratio; }
  if (h > imgH) { h = imgH; w = h * ratio; }
  // Insurance: never cut into the label itself.
  w = Math.max(w, Math.min(detected.w, imgW));
  h = Math.max(h, Math.min(detected.h, imgH));
  const cx = detected.x + detected.w / 2;
  const cy = detected.y + detected.h / 2;
  const x = Math.round(THREE.MathUtils.clamp(cx - w / 2, 0, imgW - w));
  const y = Math.round(THREE.MathUtils.clamp(cy - h / 2, 0, imgH - h));
  return { x, y, w: Math.round(w), h: Math.round(h) };
}

async function captureTrigger(cam, rec, triggerY) {
  const viewingCam = selectedCamera();
  const labelWasVisible = rec.labelMesh?.visible ?? false;
  // OCR must keep working even when the viewer's LABELS toggle is off.
  if (rec.labelMesh) rec.labelMesh.visible = true;
  let payload = null;
  try {
    renderPipFor(cam); // also configures demoCam for this camera
    const roi = projectedLabelRoi(rec, demoCam);
    if (!roi) return false;

    fullFrameCanvas.width = pipCanvas.width;
    fullFrameCanvas.height = pipCanvas.height;
    fullFrameCtx.drawImage(pipCanvas, 0, 0);
    const frame = fullFrameCtx.getImageData(0, 0, pipCanvas.width, pipCanvas.height);
    const detected = detectLabelBBox(frame, roi);
    if (!detected) return false;

    const crop = ratioCropFor(
      detected, pipCanvas.width, pipCanvas.height, pipCanvas.width / pipCanvas.height,
    );
    cropCanvas.width = crop.w;
    cropCanvas.height = crop.h;
    cropCtx.drawImage(
      pipCanvas,
      crop.x, crop.y, crop.w, crop.h,
      0, 0, crop.w, crop.h,
    );
    const dataUrl = cropCanvas.toDataURL('image/jpeg', 0.86);
    const imageB64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    if (!imageB64) return false;

    payload = {
      stamp_sec: performance.now() / 1000,
      camera_id: cam.id,
      box_id: rec.id,
      trigger_anchor: String(cam.trigger_anchor ?? 'off'),
      trigger_offset: Number(cam.trigger_offset) || 0,
      trigger_y: triggerY,
      image_encoding: 'jpeg',
      image_width: crop.w,
      image_height: crop.h,
      image_b64: imageB64,
    };
  } finally {
    if (rec.labelMesh) rec.labelMesh.visible = labelWasVisible;
    if (pipMode === 'live') renderPipFor(viewingCam);
  }
  if (payload && await postLabelImage(payload)) {
    setLatestLabelImage(payload);
    return true;
  }
  return false;
}

function sensorY() {
  const y = Number(config.sensor?.y);
  return Number.isFinite(y) ? y : 0.5;
}

function boxFlanks(rec) {
  const centerY = rec.mesh.position.y;
  return {
    centerY,
    // Travel is +Y: begin is the rising flank (leading/+Y edge), end is the
    // falling flank (trailing/-Y edge). Middle is between the two flanks.
    beginY: centerY + rec.l / 2,
    endY: centerY - rec.l / 2,
  };
}

function boxSignal(rec) {
  const { beginY, endY } = boxFlanks(rec);
  const sy = sensorY();
  return beginY >= sy && endY <= sy; // NO sensor: high while the box overlaps
}

function cameraTriggerAnchor(cam) {
  return String(cam?.trigger_anchor ?? 'off').trim().toLowerCase();
}

function isCameraTriggerEnabled(anchor) {
  return ['middle', 'begin', 'end'].includes(anchor);
}

// Box-centre Y where the configured trigger moment happens:
//   middle = sensor high flank + offset - L/2  (leading edge at target)
//   begin  = sensor high flank + offset       (box centre at target)
//   end    = sensor lower flank + offset      (trailing edge at target)
function boxTriggerCenterY(rec, cam, anchor = cameraTriggerAnchor(cam)) {
  const target = sensorY() + (Number(cam.trigger_offset) || 0);
  if (anchor === 'middle') return target - rec.l / 2;
  if (anchor === 'end') return target + rec.l / 2;
  return target;
}

// Travel distance covered by one shutter frame at the current belt speed.
function cameraShutterDistance(cam) {
  const ms = Number(cam.shutterMs);
  const shutter = Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_SHUTTER_MS;
  return Math.abs(Number(config.conveyor.speed) || 0) * shutter / 1000;
}

// The configured moment is the start/centre/end of the high window according
// to the selected trigger anchor.
function boxTriggerWindow(rec, cam, anchor = cameraTriggerAnchor(cam),
  centerY = boxTriggerCenterY(rec, cam, anchor)) {
  const distance = cameraShutterDistance(cam);
  const direction = (Number(config.conveyor.speed) || 0) >= 0 ? 1 : -1;
  if (anchor === 'begin') return { start: centerY, end: centerY + direction * distance };
  if (anchor === 'end') return { start: centerY - direction * distance, end: centerY };
  return {
    start: centerY - direction * distance / 2,
    end: centerY + direction * distance / 2,
  };
}

// The selected camera's footprint flashes red for the shutter window, so the
// exact acquisition moment is visible in the 3D view.
function updateFovTriggerFlash() {
  let active = false;
  if (sourceMode === 'zenoh' && footprint.visible) {
    const cam = selectedCamera();
    const anchor = cameraTriggerAnchor(cam);
    if (isCameraTriggerEnabled(anchor)) {
      active = boxes.some((rec) => {
        const { start, end } = boxTriggerWindow(rec, cam, anchor);
        const y = rec.mesh.position.y;
        return y >= Math.min(start, end) && y <= Math.max(start, end);
      });
    }
  }
  if (active === fovFlashing) return;
  fovFlashing = active;
  footprint.material.color.setHex(active ? FOV_TRIGGER_COLOR : FOV_COLOR);
}

function checkTriggerCaptures() {
  if (sourceMode !== 'zenoh') return;
  for (const cam of config.cameras) {
    const anchor = cameraTriggerAnchor(cam);
    if (!isCameraTriggerEnabled(anchor)) continue;

    for (const rec of boxes) {
      const key = `${cam.id}:${rec.id}`;
      if (capturedTriggers.has(key)) continue;
      if (!rec.triggerPrevY) rec.triggerPrevY = new Map();

      const prev = rec.triggerPrevY.get(cam.id);
      const triggerY = boxTriggerCenterY(rec, cam, anchor);
      const currentY = rec.mesh.position.y;
      const crossed = Number.isFinite(prev?.y)
        && prev.line === triggerY
        && ((prev.y < triggerY && currentY >= triggerY)
          || (prev.y > triggerY && currentY <= triggerY));
      rec.triggerPrevY.set(cam.id, { y: currentY, line: triggerY });
      if (!crossed) continue;

      // Exact acquisition: consume the event here. If the label is not visible
      // in this frame, that box/camera gets no crop (no delayed retry).
      capturedTriggers.add(key);
      void captureTrigger(cam, rec, triggerY);
    }
  }
}

document.getElementById('pipCamera').addEventListener('change', (event) => {
  activeCameraId = Number(event.target.value) || firstCamera().id;
  applyConfig();
  // Parcel results are per camera; reset the panel and fetch this camera's.
  resetParcelPanel();
  void pollLatestParcel();
});
pipLiveButton.addEventListener('click', () => setPipMode('live'));
pipTriggerButton.addEventListener('click', () => setPipMode('trigger'));
pipOpenButton.addEventListener('click', () => {
  const entry = pipMode === 'trigger' ? selectedTriggerImage() : null;
  if (entry) window.open(entry.url, '_blank', 'noopener');
});

// ---------------------------------------------------------------------------
// Controls / animation
// ---------------------------------------------------------------------------
let spawnTimer = 0;
let last = performance.now();

function requestSpawn() {
  if (sourceMode === 'local') {
    spawnBox();
    return;
  }
  spawnSeq += 1;
  void publishConfig();
}

function togglePause() {
  if (sourceMode === 'zenoh') {
    setPaused(!paused);
    void publishConfig();
    return;
  }
  setPaused(!paused);
}

document.getElementById('btnPause').addEventListener('click', togglePause);
document.getElementById('btnSpawn').addEventListener('click', requestSpawn);

// Reset: short press restores the saved defaults; holding for 3 s makes the
// current values the new defaults.
const btnReset = document.getElementById('btnReset');
const RESET_HOLD_MS = 3000;
let resetHoldTimer = null;
let resetHoldTriggered = false;
let suppressResetClick = false;
let resetLabelTimer = null;

function stopResetHold() {
  clearTimeout(resetHoldTimer);
  resetHoldTimer = null;
}

function resetHoldVisual(mode) {
  btnReset.classList.toggle('holding', mode === 'holding');
  btnReset.classList.toggle('saved', mode === 'saved');
  btnReset.textContent = mode === 'holding' ? 'Hold 3s…' : mode === 'saved' ? 'Saved ✓' : 'Reset';
}

function resetToDefaults() {
  mergeConfig(config, defaults);
  saveCurrentConfig();
  applyConfig();
  while (boxes.length) disposeBox(boxes.pop());
  spawnTimer = 0;
  if (sourceMode === 'local') {
    updateScale();
  } else {
    resetSeq += 1;
    nextBoxId = 1;
    void publishConfig();
  }
  rebuildSidebar();
}

btnReset.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  clearTimeout(resetLabelTimer);
  stopResetHold();
  resetHoldTriggered = false;
  suppressResetClick = false;
  resetHoldVisual('holding');
  resetHoldTimer = setTimeout(() => {
    resetHoldTriggered = true;
    saveDefaultsFromCurrent();
    stopResetHold();
    resetHoldVisual('saved');
    resetLabelTimer = setTimeout(() => resetHoldVisual('idle'), 1400);
  }, RESET_HOLD_MS);
});

btnReset.addEventListener('pointerup', () => {
  stopResetHold();
  if (resetHoldTriggered) suppressResetClick = true;
  else resetHoldVisual('idle');
});

btnReset.addEventListener('pointerleave', () => {
  if (!resetHoldTimer) return;
  stopResetHold();
  resetHoldVisual('idle');
});

btnReset.addEventListener('pointercancel', () => {
  stopResetHold();
  resetHoldVisual('idle');
  suppressResetClick = true;
});

btnReset.addEventListener('contextmenu', (event) => event.preventDefault());

btnReset.addEventListener('click', () => {
  if (suppressResetClick) {
    suppressResetClick = false;
    return;
  }
  resetToDefaults();
});

// ---------------------------------------------------------------------------
// External setup JSON: save/load the whole editor config, including cameras.
// ---------------------------------------------------------------------------
let setupStatusTimer = null;
function flashSetupStatus(label) {
  const status = document.getElementById('setupStatus');
  if (!status) return;
  status.textContent = label;
  clearTimeout(setupStatusTimer);
  setupStatusTimer = setTimeout(() => { status.textContent = ''; }, 1200);
}

function saveSetupFile() {
  const payload = {
    format: 'uconsole-scene-demo-setup',
    version: 1,
    exported_at: new Date().toISOString(),
    active_camera_id: activeCameraId,
    config: cloneConfig(config),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `uconsole-setup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function applyLoadedSetup(parsed) {
  const source = isPlainObject(parsed?.config) ? parsed.config : parsed;
  if (!isPlainObject(source) || !Array.isArray(source.cameras) || !isPlainObject(source.conveyor)) {
    throw new Error('not a uconsole setup file');
  }
  replaceConfig(config, source);
  migrateCameraTriggers(config);
  migrateCameraFovExtension(config);
  migrateCameraShutter(config);
  migrateCameraSensor(config);
  migrateSideTriggerOffset(config);
  migrateSideCameraView(config);
  migrateObjectLabels(config, source);
  const requestedId = Number(parsed?.active_camera_id);
  activeCameraId = cameraById(requestedId) ? requestedId : firstCamera().id;

  saveCurrentConfig();
  applyConfig();
  refreshCameraControls(true);
  while (boxes.length) disposeBox(boxes.pop());
  spawnTimer = 0;
  if (sourceMode === 'local') {
    updateScale();
  } else {
    resetSeq += 1;
    void publishConfig();
  }
  rebuildSidebar();
}

document.getElementById('btnSaveSetup').addEventListener('click', () => {
  saveSetupFile();
  flashSetupStatus('Saved ✓');
});

document.getElementById('btnLoadSetup').addEventListener('click', () => setupFileInput.click());

setupFileInput.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    applyLoadedSetup(JSON.parse(await file.text()));
    flashSetupStatus('Loaded ✓');
  } catch (err) {
    console.warn('[setup] cannot load file', err);
    window.alert(`Could not load setup: ${err.message}`);
  } finally {
    setupFileInput.value = '';
  }
});

document.getElementById('btnZoomIn').addEventListener('click', () => zoomBy(0.85));
document.getElementById('btnZoomOut').addEventListener('click', () => zoomBy(1.15));

document.getElementById('btnHudCollapse').addEventListener('click', () => {
  hudCollapsed = !hudCollapsed;
  document.body.classList.toggle('hud-collapsed', hudCollapsed);
  refreshHudControls();
});
const bindViewerToggle = (onId, offId, path) => {
  for (const [id, value] of [[onId, true], [offId, false]]) {
    document.getElementById(id).addEventListener('click', () => {
      if (getPath(config, path) === value) return;
      setPath(config, path, value);
      onConfigChanged(path);
    });
  }
};
bindViewerToggle('btnFovOn', 'btnFovOff', 'fov.show');
bindViewerToggle('btnLabelsOn', 'btnLabelsOff', 'labels.show');

function isTypingTarget(target) {
  if (!target) return false;
  return target.tagName === 'INPUT'
    || target.tagName === 'TEXTAREA'
    || target.tagName === 'SELECT'
    || target.isContentEditable === true;
}

window.addEventListener('keydown', (event) => {
  if (isTypingTarget(event.target)) return;
  // Viewer shortcuts only apply while the 3D canvas itself has focus, so
  // +/- can be typed normally in the sidebar and HUD remains keyboard-safe.
  if (document.activeElement !== renderer.domElement) return;

  if (event.code === 'Space') { event.preventDefault(); togglePause(); }
  if (event.key === 's' || event.key === 'S') requestSpawn();
  if (event.key === '+' || event.key === '=' || event.code === 'PageUp') {
    event.preventDefault();
    zoomBy(0.85);
  }
  if (event.key === '-' || event.key === '_' || event.code === 'PageDown') {
    event.preventDefault();
    zoomBy(1.15);
  }
});

window.addEventListener('resize', () => {
  orbitCam.aspect = window.innerWidth / window.innerHeight;
  orbitCam.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

function startSceneStream() {
  const sourceValue = document.getElementById('sourceValue');
  if (sourceMode === 'local') {
    sourceValue.textContent = 'local';
    return;
  }

  sourceValue.textContent = 'connecting…';
  const stream = new EventSource(`${bridgeBase}/scene`);
  stream.onopen = () => {
    sourceValue.textContent = 'sim';
    void publishConfig();
  };
  stream.onmessage = (event) => {
    try {
      applySnapshot(JSON.parse(event.data));
    } catch (err) {
      console.warn('[sim] bad snapshot', err);
    }
  };
  stream.onerror = () => {
    sourceValue.textContent = 'sim offline';
  };
}

applyConfig();
rebuildSidebar();
if (sourceMode === 'local') {
  spawnBox();
  boxes[0].mesh.position.y = 1.1;
  updateScale();
}
startSceneStream();
void refreshSensorDb(false); // pick up fresh Kowa values through the bridge
void pollLatestLabelImage();
setInterval(pollLatestLabelImage, 1000);
void pollLatestParcel();
setInterval(pollLatestParcel, 1000);

function animate(now) {
  requestAnimationFrame(animate);

  if (sourceMode === 'local') {
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;

    if (!paused) {
      spawnTimer += dt;
      if (spawnTimer >= config.boxes.spawnEvery) {
        spawnTimer -= config.boxes.spawnEvery;
        spawnBox();
      }

      beltTexture.offset.x = (beltTexture.offset.x + (dt * config.conveyor.speed) / 0.25) % 1;

      const endY = config.conveyor.pos.y + config.conveyor.size.l / 2;
      for (const b of boxes) {
        if (b.mesh.position.y <= endY) {
          b.mesh.position.y += config.conveyor.speed * dt;
        } else {
          b.vz -= 9.81 * dt;
          b.mesh.position.z += b.vz * dt;
          b.mesh.rotation.z += dt * 0.8;
        }
      }

      for (let i = boxes.length - 1; i >= 0; i--) {
        if (boxes[i].mesh.position.z < -0.65) {
          disposeBox(boxes[i]);
          boxes.splice(i, 1);
        }
      }

      updateScale();
      maybeRefreshTree();
    }
  }

  if (selectedObj && selectionBox.visible) {
    selectionBox.box.setFromObject(selectedObj);
  }

  camHelper.update();
  updateFovTriggerFlash();
  controls.update();
  renderer.render(scene, orbitCam);
  checkTriggerCaptures();
  renderPip();
  updateSelectedBoxTelemetry();

  document.getElementById('count').textContent = String(boxes.length);
}

requestAnimationFrame(animate);
