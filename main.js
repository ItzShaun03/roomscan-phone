import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// ---------- constants and state ----------
const KEY = 'roomscan3d.v1';
const DEFAULT_CEILING = 2.5;             // meters, used until you measure the ceiling
const PALETTE = ['#7A8B6F', '#5C6B7A', '#9C7B5B', '#8A6A9E', '#6E8C8C', '#A07A5A'];
const SESSION_GAP = 20;                  // meters between scan sessions in the 3D view

const $ = (id) => document.getElementById(id);
const newId = () => crypto.randomUUID();

let data = load();                       // { rooms: [...] }, all coordinates in meters
let draft = null;                        // room being scanned right now
let sessionId = null;                    // id of the current AR scan session
let inAR = false;
let xrSession = null;
let hitSource = null;
let hitPose = null;                      // floor/ceiling point under the reticle

function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) ?? { rooms: [] }; }
  catch { return { rooms: [] }; }
}
function save() { localStorage.setItem(KEY, JSON.stringify(data)); }

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
function perimeter(points, closed) {
  let sum = 0;
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) sum += dist(points[i], points[(i + 1) % points.length]);
  return sum;
}
function newDraft() {
  return { id: newId(), session: sessionId, points: [], doors: [], floorY: null, ceiling: null, closed: false };
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- 3D scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.domElement.id = 'scene';
document.body.prepend(renderer.domElement);

const BG = new THREE.Color('#E4E8E1');
const scene = new THREE.Scene();
scene.background = BG;

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.05, 300);
camera.position.set(0, 8, 8);
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;

scene.add(new THREE.HemisphereLight('#ffffff', '#7d8a80', 1.7));
const sun = new THREE.DirectionalLight('#ffffff', 1.0);
sun.position.set(6, 12, 8);
scene.add(sun);

const rooms3d = new THREE.Group();
const draft3d = new THREE.Group();
scene.add(rooms3d, draft3d);

const wallMat = new THREE.MeshStandardMaterial({ color: '#F7F7F2', roughness: 0.9 });
const doorMat = new THREE.MeshStandardMaterial({ color: '#D4A017' });
const pointMat = new THREE.MeshBasicMaterial({ color: '#D4A017' });

const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.07, 0.09, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: '#D4A017', side: THREE.DoubleSide }),
);
reticle.visible = false;
scene.add(reticle);

// Walls are extruded boxes between corners. Floors are polygons. Shape space (x, -z)
// turns into world (x, z) after the -90 degree rotation about X.
function buildRoom(room, parent, color) {
  const pts = room.points;
  const n = pts.length;
  const h = room.ceiling ?? DEFAULT_CEILING;
  const y0 = room.floorY ?? 0;
  const segments = room.closed ? n : n - 1;

  for (let i = 0; i < segments; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const len = dist(a, b);
    if (len < 0.01) continue;
    const wall = new THREE.Mesh(new THREE.BoxGeometry(len, h, 0.12), wallMat);
    wall.position.set((a.x + b.x) / 2, y0 + h / 2, (a.z + b.z) / 2);
    wall.rotation.y = -Math.atan2(b.z - a.z, b.x - a.x);
    parent.add(wall);
  }

  if (room.closed && n >= 3) {
    const shape = new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, -p.z)));
    const floor = new THREE.Mesh(
      new THREE.ShapeGeometry(shape),
      new THREE.MeshStandardMaterial({ color, roughness: 1 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = y0 + 0.005;
    parent.add(floor);
  }

  // Doorways are marked on the floor. The walls are not cut open yet.
  for (const d of room.doors) {
    const marker = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 0.02, 32), doorMat);
    marker.position.set(d.x, y0 + 0.02, d.z);
    parent.add(marker);
  }
}

function rebuildRooms() {
  rooms3d.clear();
  const sessions = [...new Set(data.rooms.map((r) => r.session))];
  for (const room of data.rooms) {
    if (inAR && room.session !== sessionId) continue;   // only this scan shares its coordinates
    const g = new THREE.Group();
    g.position.x = inAR ? 0 : sessions.indexOf(room.session) * SESSION_GAP;
    buildRoom(room, g, PALETTE[data.rooms.indexOf(room) % PALETTE.length]);
    rooms3d.add(g);
  }
}

function rebuildDraft() {
  draft3d.clear();
  if (!draft) return;
  const y = draft.floorY ?? 0;
  for (const p of draft.points) {
    const s = new THREE.Mesh(new THREE.SphereGeometry(0.05, 16, 12), pointMat);
    s.position.set(p.x, y + 0.02, p.z);
    draft3d.add(s);
  }
  buildRoom(draft, draft3d, '#D4A017');
}

function refresh() {
  rebuildDraft();
  updateHud();
}

// ---------- scanning ----------
function updateHud() {
  if (!draft) return;
  const n = draft.points.length;
  const last = n >= 2 ? dist(draft.points[n - 2], draft.points[n - 1]) : 0;
  const per = perimeter(draft.points, false);
  const ceiling = (draft.ceiling ?? DEFAULT_CEILING).toFixed(2);
  $('hud').textContent =
    `${n} corner${n === 1 ? '' : 's'} · last wall ${last.toFixed(2)} m · ` +
    `${per.toFixed(2)} m of walls · ceiling ${ceiling} m · ${draft.doors.length} doorway${draft.doors.length === 1 ? '' : 's'}`;
}

function addCorner() {
  if (!draft || !hitPose) return toast('Aim the ring at a floor corner first.');
  const p = { x: hitPose.x, z: hitPose.z };
  if (draft.floorY == null) draft.floorY = hitPose.y;
  if (draft.points.length >= 3 && dist(p, draft.points[0]) < 0.25) {
    toast('Back at the first corner. Closing the room.');
    return finishRoom();
  }
  draft.points.push(p);
  refresh();
}

function addDoor() {
  if (!draft || !hitPose) return toast('Aim the ring at the doorway floor first.');
  draft.doors.push({ x: hitPose.x, z: hitPose.z });
  refresh();
}

function undo() {
  if (!draft) return;
  if (draft.points.length) draft.points.pop();
  else draft.doors.pop();
  refresh();
}

function measureCeiling() {
  if (!draft || draft.floorY == null || !hitPose) return toast('Aim at the ceiling corner first.');
  const h = hitPose.y - draft.floorY;
  if (h < 1.8 || h > 4.5) return toast(`That reads ${h.toFixed(2)} m. Aim at the ceiling and try again.`);
  draft.ceiling = Number(h.toFixed(2));
  refresh();
  toast(`Ceiling set to ${draft.ceiling} m.`);
}

function finishRoom() {
  if (!draft || draft.points.length < 3) return toast('A room needs at least 3 corners.');
  const count = data.rooms.filter((r) => r.session === sessionId).length + 1;
  data.rooms.push({ ...draft, closed: true, name: `Room ${count}` });
  save();
  draft = newDraft();
  rebuildRooms();
  refresh();
  toast(`Room ${count} saved. Start the next room.`);
}

async function startScan() {
  if (!navigator.xr || !(await navigator.xr.isSessionSupported('immersive-ar'))) {
    return toast('AR scanning needs Chrome on an ARCore-compatible Android phone, over HTTPS.');
  }
  $('ar-ui').hidden = false;
  try {
    xrSession = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['dom-overlay'],
      domOverlay: { root: $('ar-ui') },
    });
  } catch (err) {
    $('ar-ui').hidden = true;
    return toast(`Could not start AR: ${err.message}`);
  }

  inAR = true;
  sessionId = newId();
  draft = newDraft();
  $('viewer-ui').hidden = true;
  scene.background = null;                 // transparent, so the camera shows through
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(xrSession);

  const viewer = await xrSession.requestReferenceSpace('viewer');
  hitSource = await xrSession.requestHitTestSource({ space: viewer });
  xrSession.addEventListener('end', onSessionEnd);

  rebuildRooms();
  refresh();
  toast('Aim the ring at a floor corner, then tap Add corner.');
}

function onSessionEnd() {
  if (draft && draft.points.length >= 2) {
    const count = data.rooms.filter((r) => r.session === sessionId).length + 1;
    data.rooms.push({ ...draft, name: `Room ${count} (open)` });
    save();
  }
  inAR = false;
  hitSource?.cancel?.();
  hitSource = null;
  hitPose = null;
  reticle.visible = false;
  draft = null;
  xrSession = null;
  scene.background = BG;
  $('ar-ui').hidden = true;
  $('viewer-ui').hidden = false;
  rebuildRooms();
  rebuildDraft();
  renderList();
}

// ---------- render loop ----------
renderer.setAnimationLoop((time, frame) => {
  if (inAR && frame && hitSource) {
    const hits = frame.getHitTestResults(hitSource);
    const pose = hits.length ? hits[0].getPose(renderer.xr.getReferenceSpace()) : null;
    if (pose) {
      const p = pose.transform.position;
      hitPose = { x: p.x, y: p.y, z: p.z };
      reticle.position.set(p.x, p.y + 0.002, p.z);
      reticle.visible = true;
    } else {
      hitPose = null;
      reticle.visible = false;
    }
  } else {
    orbit.update();
  }
  renderer.render(scene, camera);
});

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});

// ---------- viewer UI ----------
function renderList() {
  const ul = $('room-list');
  ul.replaceChildren();
  if (!data.rooms.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No rooms yet. Start a scan or load the sample.';
    ul.append(li);
    return;
  }
  for (const room of data.rooms) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    const per = perimeter(room.points, room.closed).toFixed(1);
    label.textContent = `${room.name} · ${per} m of walls · ${(room.ceiling ?? DEFAULT_CEILING).toFixed(2)} m high`;
    const del = document.createElement('button');
    del.textContent = 'Delete';
    del.addEventListener('click', () => {
      data.rooms = data.rooms.filter((r) => r.id !== room.id);
      save();
      rebuildRooms();
      renderList();
    });
    li.append(label, del);
    ul.append(li);
  }
}

function topView() {
  const box = new THREE.Box3().setFromObject(rooms3d);
  const c = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  const s = box.isEmpty() ? new THREE.Vector3(6, 0, 6) : box.getSize(new THREE.Vector3());
  const span = Math.max(s.x, s.z, 4);
  orbit.target.copy(c);
  camera.position.set(c.x, c.y + span * 1.4, c.z + 0.001);
  orbit.update();
}

function download(url, name) {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
}

function loadSample() {
  const session = newId();
  data.rooms.push(
    {
      id: newId(), name: 'Room 1', session, floorY: 0, ceiling: 2.5, closed: true,
      points: [{ x: 0, z: 0 }, { x: 4, z: 0 }, { x: 4, z: 3 }, { x: 0, z: 3 }],
      doors: [{ x: 2, z: 0 }],
    },
    {
      id: newId(), name: 'Room 2', session, floorY: 0, ceiling: 2.5, closed: true,
      points: [{ x: 4.5, z: 0 }, { x: 8, z: 0 }, { x: 8, z: 3 }, { x: 4.5, z: 3 }],
      doors: [],
    },
  );
  save();
  rebuildRooms();
  renderList();
  toast('Sample loaded.');
}

let clearArmed = false;
function clearAll() {
  const b = $('btn-clear');
  if (!clearArmed) {
    clearArmed = true;
    b.textContent = 'Tap again to clear';
    setTimeout(() => { clearArmed = false; b.textContent = 'Clear all'; }, 3000);
    return;
  }
  clearArmed = false;
  b.textContent = 'Clear all';
  data = { rooms: [] };
  save();
  rebuildRooms();
  renderList();
  toast('All rooms cleared.');
}

$('btn-scan').addEventListener('click', startScan);
$('btn-top').addEventListener('click', topView);
$('btn-sample').addEventListener('click', loadSample);
$('btn-clear').addEventListener('click', clearAll);
$('btn-png').addEventListener('click', () => {
  renderer.render(scene, camera);
  download(renderer.domElement.toDataURL('image/png'), 'room-model.png');
});
$('btn-json').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  download(url, 'rooms.json');
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('btn-reframe')?.addEventListener('click', topView);

$('ar-add').addEventListener('click', addCorner);
$('ar-door').addEventListener('click', addDoor);
$('ar-undo').addEventListener('click', undo);
$('ar-ceiling').addEventListener('click', measureCeiling);
$('ar-finish').addEventListener('click', finishRoom);
$('ar-exit').addEventListener('click', () => xrSession?.end());

rebuildRooms();
rebuildDraft();
renderList();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline install not available */ });
  });
}
