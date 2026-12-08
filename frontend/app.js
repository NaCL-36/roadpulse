const GATEWAY_URL = "http://127.0.0.1:8000";

// ---------------------------------------------------------------------------
// 1. Three.js 3D Scene, Renderer, Camera & Daylight Setup
// ---------------------------------------------------------------------------
const container = document.getElementById("canvas-container");
const labelsOverlay = document.getElementById("labels-overlay");

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87ceeb);
scene.fog = new THREE.FogExp2(0x87ceeb, 0.0022);

const camera = new THREE.PerspectiveCamera(
  48,
  container.clientWidth / container.clientHeight,
  0.5,
  900
);
camera.position.set(0, 115, 145);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(container.clientWidth, container.clientHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.insertBefore(renderer.domElement, labelsOverlay);

const controls = new THREE.OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.maxPolarAngle = Math.PI / 2.08;
controls.minDistance = 14;
controls.maxDistance = 320;
controls.target.set(0, 0, 0);

// Lighting (Sun + Ambient Hemisphere)
const hemiLight = new THREE.HemisphereLight(0xffffff, 0x475569, 0.75);
hemiLight.position.set(0, 150, 0);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff5e4, 1.05);
sunLight.position.set(95, 160, 85);
sunLight.castShadow = true;
sunLight.shadow.mapSize.width = 2048;
sunLight.shadow.mapSize.height = 2048;
sunLight.shadow.camera.near = 10;
sunLight.shadow.camera.far = 420;
const d = 140;
sunLight.shadow.camera.left = -d;
sunLight.shadow.camera.right = d;
sunLight.shadow.camera.top = d;
sunLight.shadow.camera.bottom = -d;
scene.add(sunLight);

// ---------------------------------------------------------------------------
// 2. Coordinate Mapping (Backend Lat/Lon -> Crisp 3D City World X/Z)
// ---------------------------------------------------------------------------
const CENTER_LON = 31.3735;
const CENTER_LAT = 31.0430;
const SCALE_X = 12000;
const SCALE_Z = 22000;

function toWorldPos(lon, lat) {
  return {
    x: (lon - CENTER_LON) * SCALE_X,
    z: -(lat - CENTER_LAT) * SCALE_Z,
  };
}

// Grid coordinates kept for backwards-compatible sidewalk/pedestrian logic.
const COLS_X = [-78, 0, 78];
const ROWS_Z = [-77, 0, 77];

// ---------------------------------------------------------------------------
// 2b. Visual road graph, seeded curves and ribbon helpers
// ---------------------------------------------------------------------------
// The backend still owns the topology (9 nodes / 24 directed segments). These
// coordinates only move the *visual* nodes slightly so intersections are not a
// perfect 90-degree grid. Every lookup is by backend node id, so traffic,
// incidents and signals keep using exactly the same data contract.
const NODE_WORLD = {
  N1: { x: -82, z: -80 },
  N2: { x: -2, z: -76 },
  N3: { x: 82, z: -82 },
  N4: { x: -84, z: 4 },
  N5: { x: 2, z: 0 },
  N6: { x: 80, z: -2 },
  N7: { x: -76, z: 82 },
  N8: { x: 2, z: 78 },
  N9: { x: 80, z: 84 },
};
const NODE_IDS = Object.keys(NODE_WORLD);
const EDGES = [
  ["N1", "N2"], ["N2", "N3"], ["N4", "N5"], ["N5", "N6"],
  ["N7", "N8"], ["N8", "N9"], ["N1", "N4"], ["N4", "N7"],
  ["N2", "N5"], ["N5", "N8"], ["N3", "N6"], ["N6", "N9"],
];
const RING_NODE_ID = "N5";
const ROUNDABOUT_RADIUS = 13.5;
const ROAD_WIDTH = 11.5;
const SIDEWALK_WIDTH = 18.5;
const LANE_OFFSET = 2.7;
const nodeLabelHeights = {};

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(key) {
  return mulberry32(hashString(String(key)));
}

function randRange(rng, min, max) {
  return min + (max - min) * rng();
}

function nodeWorldPos(id, fallbackLat, fallbackLon) {
  if (NODE_WORLD[id]) return NODE_WORLD[id];
  if (typeof fallbackLat === "number" && typeof fallbackLon === "number") {
    return toWorldPos(fallbackLon, fallbackLat);
  }
  return { x: 0, z: 0 };
}

function parseSegmentId(segmentId) {
  const match = /^SEG_([A-Z0-9]+)_([A-Z0-9]+)$/.exec(segmentId || "");
  if (!match || !NODE_WORLD[match[1]] || !NODE_WORLD[match[2]]) return null;
  return { from: match[1], to: match[2] };
}

const edgePointsCache = new Map();
const baseCurveCache = new Map();
const approachCurveCache = new Map();
const directedCurveCache = new Map();

function edgePoints(aId, bId) {
  const key = [aId, bId].sort().join("-");
  if (edgePointsCache.has(key)) return edgePointsCache.get(key);
  const first = aId < bId ? aId : bId;
  const second = first === aId ? bId : aId;
  const A = NODE_WORLD[first];
  const B = NODE_WORLD[second];
  const dx = B.x - A.x;
  const dz = B.z - A.z;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const rng = makeRng("edge:" + key);
  const amp = randRange(rng, 6, 15) * (rng() < 0.5 ? -1 : 1);
  const p1 = new THREE.Vector3(A.x + ux * len * 0.3 - uz * amp, 0, A.z + uz * len * 0.3 + ux * amp);
  const p2 = new THREE.Vector3(A.x + ux * len * 0.7 - uz * amp * 0.25, 0, A.z + uz * len * 0.7 + ux * amp * 0.25);
  const points = [new THREE.Vector3(A.x, 0, A.z), p1, p2, new THREE.Vector3(B.x, 0, B.z)];
  edgePointsCache.set(key, { first, second, points });
  return edgePointsCache.get(key);
}

function getBaseCurve(aId, bId) {
  const key = aId + ">" + bId;
  if (baseCurveCache.has(key)) return baseCurveCache.get(key);
  const data = edgePoints(aId, bId);
  const points = data.first === aId ? data.points : [...data.points].reverse();
  const curve = new THREE.CatmullRomCurve3(points, false, "catmullrom", 0.45);
  baseCurveCache.set(key, curve);
  return curve;
}

function getApproachCurve(otherId) {
  if (approachCurveCache.has(otherId)) return approachCurveCache.get(otherId);
  const A = NODE_WORLD[otherId];
  const C = NODE_WORLD[RING_NODE_ID];
  const angle = Math.atan2(A.z - C.z, A.x - C.x);
  const entry = new THREE.Vector3(
    C.x + Math.cos(angle) * ROUNDABOUT_RADIUS,
    0,
    C.z + Math.sin(angle) * ROUNDABOUT_RADIUS
  );
  const dx = entry.x - A.x;
  const dz = entry.z - A.z;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const rng = makeRng("approach:" + otherId);
  const amp = randRange(rng, 3, 8) * (rng() < 0.5 ? -1 : 1);
  const p1 = new THREE.Vector3(A.x + ux * len * 0.3 - uz * amp, 0, A.z + uz * len * 0.3 + ux * amp);
  const p2 = new THREE.Vector3(A.x + ux * len * 0.66 - uz * amp * 0.25, 0, A.z + uz * len * 0.66 + ux * amp * 0.25);
  const curve = new THREE.CatmullRomCurve3(
    [new THREE.Vector3(A.x, 0, A.z), p1, p2, entry],
    false,
    "catmullrom",
    0.45
  );
  approachCurveCache.set(otherId, curve);
  return curve;
}

function getDirectedCurve(segmentId) {
  if (directedCurveCache.has(segmentId)) return directedCurveCache.get(segmentId);
  const parsed = parseSegmentId(segmentId);
  if (!parsed) return null;
  const { from, to } = parsed;
  let curve;
  if (from === RING_NODE_ID) {
    const approach = getApproachCurve(to);
    curve = new THREE.CatmullRomCurve3([...approach.points].reverse(), false, "catmullrom", 0.45);
  } else if (to === RING_NODE_ID) {
    curve = getApproachCurve(from);
  } else {
    curve = getBaseCurve(from, to);
  }
  directedCurveCache.set(segmentId, curve);
  return curve;
}

function curveSample(segmentId, t, laneOffset = 0) {
  const curve = getDirectedCurve(segmentId);
  if (!curve) return null;
  const clamped = THREE.MathUtils.clamp(t, 0, 1);
  const pos = curve.getPointAt(clamped);
  const tangent = curve.getTangentAt(clamped).normalize();
  if (laneOffset) {
    pos.x += -tangent.z * laneOffset;
    pos.z += tangent.x * laneOffset;
  }
  return {
    pos,
    tangent,
    heading: Math.atan2(tangent.x, tangent.z),
  };
}

function makeRibbonGeometry(curve, width, y, segments = 56, offset = 0, tStart = 0, tEnd = 1) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let i = 0; i <= segments; i++) {
    const t = tStart + (tEnd - tStart) * (i / segments);
    const p = curve.getPointAt(t);
    const tan = curve.getTangentAt(t).normalize();
    const rx = -tan.z;
    const rz = tan.x;
    for (const side of [-0.5, 0.5]) {
      positions.push(p.x + rx * width * side + rx * offset, y, p.z + rz * width * side + rz * offset);
      normals.push(0, 1, 0);
      uvs.push(side + 0.5, t * 9);
    }
  }
  for (let i = 0; i < segments; i++) {
    const b = i * 2;
    indices.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

function mergeGeometries(list) {
  const geos = list.map((g) => (g.index ? g.toNonIndexed() : g));
  let total = 0;
  geos.forEach((g) => {
    total += g.attributes.position.count;
  });
  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const uvs = new Float32Array(total * 2);
  let offset = 0;
  geos.forEach((g) => {
    const count = g.attributes.position.count;
    positions.set(g.attributes.position.array, offset * 3);
    if (g.attributes.normal) normals.set(g.attributes.normal.array, offset * 3);
    if (g.attributes.uv) uvs.set(g.attributes.uv.array, offset * 2);
    offset += count;
  });
  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  merged.computeBoundingSphere();
  return merged;
}

function makeNoiseTexture(baseHex, variation, size = 128, streaks = false) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const base = new THREE.Color(baseHex);
  ctx.fillStyle = "#" + base.getHexString();
  ctx.fillRect(0, 0, size, size);
  const rng = makeRng("tex:" + baseHex + variation);
  for (let i = 0; i < size * 12; i++) {
    const v = Math.floor((rng() - 0.5) * variation);
    const c = base.clone().offsetHSL(0, 0, v / 255);
    ctx.fillStyle = "#" + c.getHexString();
    ctx.globalAlpha = 0.16 + rng() * 0.3;
    ctx.fillRect(rng() * size, rng() * size, 1 + rng() * 2, 1 + rng() * 2);
  }
  if (streaks) {
    ctx.globalAlpha = 0.08;
    ctx.strokeStyle = "#0f172a";
    for (let i = 0; i < 7; i++) {
      ctx.beginPath();
      ctx.moveTo(rng() * size, 0);
      ctx.lineTo(rng() * size, size);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 6);
  tex.anisotropy = 4;
  return tex;
}

// ---------------------------------------------------------------------------
// 3. Build Ground, Curved Asphalt Roads, Sidewalks, Crosswalks & Roundabout
// ---------------------------------------------------------------------------
const streetLights = [];
const buildingWindowsMat = new THREE.MeshStandardMaterial({
  color: 0xbae6fd,
  emissive: 0xfef08a,
  emissiveIntensity: 0.15,
  roughness: 0.2,
});

// Static scene is split so the Lite toggle can swap detailed props for boxes
// without touching the road network, vehicles, API polling or labels.
const roadGroup = new THREE.Group();
const detailedPropsGroup = new THREE.Group();
const litePropsGroup = new THREE.Group();
scene.add(roadGroup);
scene.add(detailedPropsGroup);
scene.add(litePropsGroup);
litePropsGroup.visible = false;

let qualityMode = "high";
let physicsEnabled = true;
let streetLightGlowMaterial = null;
let streetLightBulbMaterial = null;
let starsMaterial = null;
let skyUniforms = null;
let currentNightFactor = 0;
const atmosphereTargets = {
  skyTop: new THREE.Color(0x3b82f6),
  skyBottom: new THREE.Color(0xbfe3ff),
  sun: 1.05,
  hemi: 0.75,
  windows: 0.15,
  night: 0,
};
let skyDome = null;
let starField = null;

function buildSkyAndStars() {
  skyUniforms = {
    topColor: { value: new THREE.Color(0x3b82f6) },
    bottomColor: { value: new THREE.Color(0xbfe3ff) },
    offset: { value: 18 },
    exponent: { value: 0.72 },
  };
  skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(620, 32, 16),
    new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      vertexShader: `
        varying vec3 vWorldPosition;
        void main() {
          vec4 worldPosition = modelMatrix * vec4(position, 1.0);
          vWorldPosition = worldPosition.xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 bottomColor;
        uniform float offset;
        uniform float exponent;
        varying vec3 vWorldPosition;
        void main() {
          float h = normalize(vWorldPosition + vec3(0.0, offset, 0.0)).y;
          float blend = pow(max(h, 0.0), exponent);
          gl_FragColor = vec4(mix(bottomColor, topColor, blend), 1.0);
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    })
  );
  skyDome.renderOrder = -20;
  skyDome.frustumCulled = false;
  scene.add(skyDome);

  const starCount = 900;
  const positions = new Float32Array(starCount * 3);
  const rng = makeRng("sky:stars:v2");
  for (let i = 0; i < starCount; i++) {
    const theta = rng() * Math.PI * 2;
    const y = 0.08 + rng() * 0.92;
    const r = Math.sqrt(1 - y * y);
    positions[i * 3] = Math.cos(theta) * r * 580;
    positions[i * 3 + 1] = y * 580;
    positions[i * 3 + 2] = Math.sin(theta) * r * 580;
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  starsMaterial = new THREE.PointsMaterial({
    color: 0xf8fafc,
    size: 2.6,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    fog: false,
  });
  starField = new THREE.Points(starGeo, starsMaterial);
  starField.frustumCulled = false;
  scene.add(starField);
}

function buildLiteProps() {
  if (!buildingColliders.length || litePropsGroup.children.length) return;
  const palette = [0xcbd5e1, 0xe2e8f0, 0xdbeafe, 0xfef3c7, 0xf1f5f9, 0xe7d8c9];
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const boxes = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    material,
    buildingColliders.length
  );
  const dummy = new THREE.Object3D();
  buildingColliders.forEach((b, i) => {
    dummy.position.set(b.x, b.h / 2, b.z);
    dummy.rotation.set(0, b.ry || 0, 0);
    dummy.scale.set(b.w, b.h, b.d);
    dummy.updateMatrix();
    boxes.setMatrixAt(i, dummy.matrix);
    boxes.setColorAt(i, new THREE.Color(palette[i % palette.length]));
  });
  boxes.instanceMatrix.needsUpdate = true;
  if (boxes.instanceColor) boxes.instanceColor.needsUpdate = true;
  boxes.receiveShadow = false;
  boxes.castShadow = false;
  litePropsGroup.add(boxes);
}

function applyQualityMode(mode, persist = true) {
  qualityMode = mode === "lite" ? "lite" : "high";
  detailedPropsGroup.visible = qualityMode === "high";
  litePropsGroup.visible = qualityMode === "lite";
  physicsEnabled = physicsUserEnabled && qualityMode === "high";

  // Skip the shadow pass entirely in Lite, and cap the pixel ratio.
  sunLight.castShadow = qualityMode === "high";
  renderer.setPixelRatio(
    qualityMode === "high" ? Math.min(window.devicePixelRatio, 2) : 1
  );
  renderer.setSize(container.clientWidth, container.clientHeight);

  const btn = document.getElementById("btn-quality");
  if (btn) {
    btn.classList.toggle("active", qualityMode === "lite");
    btn.textContent = qualityMode === "high" ? "⚡ Lite Mode" : "✨ Detailed Mode";
  }
  if (persist) {
    try {
      localStorage.setItem("roadpulse-quality", qualityMode);
    } catch (e) {
      /* storage can be disabled in private windows */
    }
  }
  updatePhysicsButton();
}

function toggleQualityMode() {
  applyQualityMode(qualityMode === "high" ? "lite" : "high");
}

function initQualityMode() {
  let saved = null;
  try {
    saved = localStorage.getItem("roadpulse-quality");
    if (localStorage.getItem("roadpulse-physics") === "off") {
      physicsUserEnabled = false;
    }
  } catch (e) {
    saved = null;
  }
  const query = new URLSearchParams(window.location.search).get("quality");
  applyQualityMode(query === "lite" || saved === "lite" ? "lite" : "high", false);
}

const roadMaterials = {
  asphalt: null,
  sidewalk: null,
  curb: null,
  marking: null,
  grass: null,
};

function buildCurvedRoadNetwork() {
  const asphaltGeos = [];
  const sidewalkGeos = [];
  const curbGeos = [];
  const lineGeos = [];
  const dashMatrices = [];
  const crosswalkMatrices = [];

  // One gentle Catmull-Rom curve per street. Edges that touch the N5 traffic
  // circle are split into two approach roads so the ring itself stays clear.
  EDGES.forEach(([aId, bId]) => {
    const touchesRing = aId === RING_NODE_ID || bId === RING_NODE_ID;
    const curves = touchesRing
      ? [getApproachCurve(aId === RING_NODE_ID ? bId : aId)]
      : [getBaseCurve(aId, bId)];

    curves.forEach((curve) => {
      const t0 = touchesRing ? 0.02 : 0.045;
      const t1 = touchesRing ? 0.9 : 0.955;
      asphaltGeos.push(makeRibbonGeometry(curve, ROAD_WIDTH, 0.25, 64));
      sidewalkGeos.push(makeRibbonGeometry(curve, SIDEWALK_WIDTH, 0.12, 64));
      [-1, 1].forEach((side) => {
        curbGeos.push(
          makeRibbonGeometry(curve, 0.85, 0.305, 52, side * (ROAD_WIDTH / 2 + 0.18), t0, t1)
        );
        lineGeos.push(
          makeRibbonGeometry(curve, 0.17, 0.322, 52, side * 4.72, t0 + 0.02, t1 - 0.02)
        );
      });
      addDashesAlongCurve(curve, dashMatrices, touchesRing ? 0.05 : 0.1, touchesRing ? 0.9 : 0.9);
    });
  });

  // Intersection pads and sidewalk aprons. N5 gets a real traffic circle.
  NODE_IDS.forEach((id) => {
    const p = NODE_WORLD[id];
    const isRing = id === RING_NODE_ID;
    const pad = new THREE.CircleGeometry(isRing ? 24.5 : 14.6, 48);
    pad.rotateX(-Math.PI / 2);
    pad.translate(p.x, 0.125, p.z);
    sidewalkGeos.push(pad);
    if (!isRing) {
      const roadPad = new THREE.CircleGeometry(9.7, 48);
      roadPad.rotateX(-Math.PI / 2);
      roadPad.translate(p.x, 0.252, p.z);
      asphaltGeos.push(roadPad);
    }
  });

  const ringCenter = NODE_WORLD[RING_NODE_ID];
  const ringRoad = new THREE.RingGeometry(8.7, 18.4, 72, 1);
  ringRoad.rotateX(-Math.PI / 2);
  ringRoad.translate(ringCenter.x, 0.255, ringCenter.z);
  asphaltGeos.push(ringRoad);

  // Zebra crossings on every approach to every intersection (including the ring).
  EDGES.forEach(([aId, bId]) => {
    addCrosswalkStripes(aId, bId, crosswalkMatrices);
    addCrosswalkStripes(bId, aId, crosswalkMatrices);
  });

  roadMaterials.asphalt = new THREE.MeshStandardMaterial({
    color: 0x2d333d,
    map: makeNoiseTexture(0x2d333d, 38, 128, true),
    roughness: 0.86,
    metalness: 0.04,
  });
  roadMaterials.sidewalk = new THREE.MeshStandardMaterial({
    color: 0xc4ced8,
    map: makeNoiseTexture(0xc4ced8, 22, 128),
    roughness: 0.9,
    metalness: 0.02,
  });
  roadMaterials.curb = new THREE.MeshStandardMaterial({ color: 0xb6c1cd, roughness: 0.8 });
  roadMaterials.marking = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
  roadMaterials.grass = new THREE.MeshStandardMaterial({
    color: 0x3f7d3c,
    map: makeNoiseTexture(0x3f7d3c, 30, 128),
    roughness: 1,
  });

  const asphalt = new THREE.Mesh(mergeGeometries(asphaltGeos), roadMaterials.asphalt);
  asphalt.receiveShadow = true;
  roadGroup.add(asphalt);

  const sidewalks = new THREE.Mesh(mergeGeometries(sidewalkGeos), roadMaterials.sidewalk);
  sidewalks.receiveShadow = true;
  roadGroup.add(sidewalks);

  const curbs = new THREE.Mesh(mergeGeometries(curbGeos), roadMaterials.curb);
  curbs.receiveShadow = true;
  roadGroup.add(curbs);

  const edgeLines = new THREE.Mesh(mergeGeometries(lineGeos), roadMaterials.marking);
  roadGroup.add(edgeLines);

  const dashGeo = new THREE.BoxGeometry(1, 1, 1);
  const dashes = new THREE.InstancedMesh(dashGeo, roadMaterials.marking, dashMatrices.length);
  dashMatrices.forEach((m, i) => dashes.setMatrixAt(i, m));
  dashes.instanceMatrix.needsUpdate = true;
  dashes.receiveShadow = true;
  roadGroup.add(dashes);

  const crossGeo = new THREE.BoxGeometry(1, 1, 1);
  const crosswalks = new THREE.InstancedMesh(crossGeo, roadMaterials.marking, crosswalkMatrices.length);
  crosswalkMatrices.forEach((m, i) => crosswalks.setMatrixAt(i, m));
  crosswalks.instanceMatrix.needsUpdate = true;
  crosswalks.receiveShadow = true;
  roadGroup.add(crosswalks);

  // Roundabout island, curbs and a small fountain in the middle.
  const island = new THREE.Mesh(new THREE.CircleGeometry(8.55, 48), roadMaterials.grass);
  island.rotation.x = -Math.PI / 2;
  island.position.set(ringCenter.x, 0.275, ringCenter.z);
  island.receiveShadow = true;
  roadGroup.add(island);

  [8.65, 18.55].forEach((radius) => {
    const ringCurb = new THREE.Mesh(
      new THREE.TorusGeometry(radius, 0.28, 6, 72),
      roadMaterials.curb
    );
    ringCurb.rotation.x = Math.PI / 2;
    ringCurb.position.set(ringCenter.x, 0.32, ringCenter.z);
    ringCurb.castShadow = true;
    ringCurb.receiveShadow = true;
    roadGroup.add(ringCurb);
  });

  const basin = new THREE.Mesh(
    new THREE.CylinderGeometry(3.2, 3.6, 0.7, 20),
    new THREE.MeshStandardMaterial({ color: 0xb9c4cf, roughness: 0.7 })
  );
  basin.position.set(ringCenter.x, 0.65, ringCenter.z);
  basin.castShadow = true;
  roadGroup.add(basin);

  const water = new THREE.Mesh(
    new THREE.CylinderGeometry(2.7, 2.7, 0.12, 24),
    new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.75,
      roughness: 0.15,
      metalness: 0.2,
    })
  );
  water.position.set(ringCenter.x, 1.02, ringCenter.z);
  roadGroup.add(water);

  const fountainColumn = new THREE.Mesh(
    new THREE.CylinderGeometry(0.35, 0.5, 3.2, 12),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.6 })
  );
  fountainColumn.position.set(ringCenter.x, 2.2, ringCenter.z);
  fountainColumn.castShadow = true;
  roadGroup.add(fountainColumn);
}

function addDashesAlongCurve(curve, matrices, tStart, tEnd) {
  const length = curve.getLength();
  const spacing = 6.2;
  const count = Math.floor(((tEnd - tStart) * length) / spacing);
  const dummy = new THREE.Object3D();
  const xAxis = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i <= count; i++) {
    const t = tStart + (i * spacing) / length;
    if (t >= tEnd) break;
    const p = curve.getPointAt(t);
    const tan = curve.getTangentAt(t).normalize();
    dummy.position.set(p.x, 0.326, p.z);
    dummy.quaternion.setFromUnitVectors(xAxis, tan);
    dummy.scale.set(2.8, 0.02, 0.24);
    dummy.updateMatrix();
    matrices.push(dummy.matrix.clone());
  }
}

function addCrosswalkStripes(nodeId, otherId, matrices) {
  const a = NODE_WORLD[nodeId];
  const b = NODE_WORLD[otherId];
  if (!a || !b) return;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const distance = nodeId === RING_NODE_ID ? 20.5 : 9.6;
  const cx = a.x + ux * distance;
  const cz = a.z + uz * distance;
  const rightX = -uz;
  const rightZ = ux;
  const dummy = new THREE.Object3D();
  const xAxis = new THREE.Vector3(1, 0, 0);
  const tangent = new THREE.Vector3(ux, 0, uz);
  for (let i = -3; i <= 3; i++) {
    dummy.position.set(cx + rightX * i * 1.45, 0.33, cz + rightZ * i * 1.45);
    dummy.quaternion.setFromUnitVectors(xAxis, tangent);
    dummy.scale.set(2.15, 0.02, 0.68);
    dummy.updateMatrix();
    matrices.push(dummy.matrix.clone());
  }
}

function buildStaticCityEnvironment() {
  // Lush Green Ground Plane
  const groundGeo = new THREE.PlaneGeometry(520, 520);
  const groundMat = new THREE.MeshStandardMaterial({
    color: 0x4d7c47,
    map: makeNoiseTexture(0x4d7c47, 26, 128),
    roughness: 0.95,
  });
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  buildCurvedRoadNetwork();
  buildDistrictLandmarks();
  buildTreesAndStreetlights();
  buildSkyAndStars();
  buildLiteProps();
}

const buildingColliders = [];
const windowTransforms = [];
const windowRingGeometries = [];
const facadeMaterialCache = new Map();

function getFacadeMaterial(hex, roughness = 0.74, metalness = 0.05) {
  const key = `${hex}-${roughness}-${metalness}`;
  if (!facadeMaterialCache.has(key)) {
    facadeMaterialCache.set(
      key,
      new THREE.MeshStandardMaterial({
        color: hex,
        roughness,
        metalness,
        flatShading: false,
      })
    );
  }
  return facadeMaterialCache.get(key);
}

function makeWedgeGeometry(w, h, d, ridgeOffset = 0) {
  const hw = w / 2;
  const hd = d / 2;
  const rx = THREE.MathUtils.clamp(ridgeOffset, -hw * 0.7, hw * 0.7);
  const verts = [
    -hw, 0, -hd,  hw, 0, -hd,  hw, 0, hd,  -hw, 0, hd,
    rx, h, -hd,   rx, h, hd,
  ];
  const indices = [
    0, 1, 4,
    3, 5, 2,
    0, 4, 5, 0, 5, 3,
    1, 2, 5, 1, 5, 4,
    0, 3, 2, 0, 2, 1,
  ];
  const uvs = [
    0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.5, 0.5, 0.5,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function createArchitecturalBuilding(cfg) {
  const seed = cfg.seed || `${cfg.x}:${cfg.z}:${cfg.w}:${cfg.h}`;
  const rng = makeRng(seed);
  const w = cfg.w * randRange(rng, 0.92, 1.12);
  const d = cfg.d * randRange(rng, 0.9, 1.1);
  const h = cfg.h * randRange(rng, 0.86, 1.22);
  const rotation = cfg.rotation !== undefined ? cfg.rotation : randRange(rng, -0.11, 0.11);
  const bodyMat = getFacadeMaterial(cfg.color, cfg.roughness ?? 0.72, cfg.metalness ?? 0.06);
  const roofMat = getFacadeMaterial(cfg.roofColor || 0x334155, 0.84, 0.04);
  const glassMat = getFacadeMaterial(0x0f2742, 0.18, 0.48);
  const group = new THREE.Group();
  group.position.set(cfg.x, 0, cfg.z);
  group.rotation.y = rotation;

  const partsByMat = new Map();
  const rectParts = [];
  const pushGeo = (geo, mat, x = 0, y = 0, z = 0, ry = 0) => {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ry),
      new THREE.Vector3(1, 1, 1)
    );
    geo.applyMatrix4(m);
    if (!partsByMat.has(mat)) partsByMat.set(mat, []);
    partsByMat.get(mat).push(geo);
  };
  const addBox = (bw, bh, bd, bx, by, bz, mat, addWindows = true, ry = 0) => {
    pushGeo(new THREE.BoxGeometry(bw, bh, bd), mat, bx, by, bz, ry);
    if (addWindows) rectParts.push({ w: bw, h: bh, d: bd, x: bx, y: by, z: bz });
  };

  const arch = cfg.arch || "tower";
  let roofTop = h;

  if (arch === "cylinder") {
    const radius = Math.min(w, d) * 0.5;
    pushGeo(new THREE.CylinderGeometry(radius, radius * 1.04, h, 28), bodyMat, 0, h / 2, 0);
    pushGeo(new THREE.CylinderGeometry(radius * 0.74, radius * 0.9, h * 0.16, 24), roofMat, 0, h * 1.05, 0);
    roofTop = h * 1.13;
    if (cfg.spire !== false) {
      pushGeo(new THREE.ConeGeometry(radius * 0.18, h * 0.2, 12), roofMat, 0, roofTop + h * 0.1, 0);
      roofTop += h * 0.2;
    }
    const floors = Math.min(12, Math.max(2, Math.floor(h / 4)));
    for (let f = 1; f <= floors; f++) {
      const ring = new THREE.CylinderGeometry(radius * 1.006, radius * 1.006, 1.15, 28, 1, true);
      ring.translate(cfg.x, f * 4, cfg.z);
      windowRingGeometries.push(ring);
    }
  } else if (arch === "lshape") {
    const mainW = w * 0.64;
    const wingW = w * 0.36;
    const wingD = d * 0.58;
    addBox(mainW, h, d, -w / 2 + mainW / 2, h / 2, 0, bodyMat);
    addBox(wingW, h * 0.82, wingD, w / 2 - wingW / 2, h * 0.41, d / 2 - wingD / 2, bodyMat);
    addBox(w * 0.7, 0.8, d * 0.48, -w * 0.06, h + 0.4, -d * 0.18, roofMat, false);
  } else if (arch === "ushape") {
    const mainD = d * 0.42;
    addBox(w, h * 0.9, mainD, 0, h * 0.45, -d / 2 + mainD / 2, bodyMat);
    const wingW = w * 0.28;
    const wingD = d * 0.58;
    addBox(wingW, h, wingD, -w / 2 + wingW / 2, h / 2, d / 2 - wingD / 2 + mainD * 0.15, bodyMat);
    addBox(wingW, h * 0.84, wingD, w / 2 - wingW / 2, h * 0.42, d / 2 - wingD / 2 + mainD * 0.15, bodyMat);
  } else if (arch === "setback") {
    const h1 = h * 0.56;
    const h2 = h * 0.27;
    const h3 = h * 0.17;
    addBox(w, h1, d, 0, h1 / 2, 0, bodyMat);
    addBox(w * 0.76, h2, d * 0.76, 0, h1 + h2 / 2, 0, bodyMat);
    addBox(w * 0.48, h3, d * 0.48, 0, h1 + h2 + h3 / 2, 0, bodyMat);
    addBox(w * 0.52, 0.7, d * 0.52, 0, h + 0.35, 0, roofMat, false);
    if (cfg.antenna !== false) {
      pushGeo(new THREE.CylinderGeometry(0.12, 0.18, h * 0.18, 6), roofMat, 0, h * 1.09, 0);
      roofTop = h * 1.18;
    }
  } else if (arch === "slant") {
    const bodyH = h * 0.82;
    addBox(w, bodyH, d, 0, bodyH / 2, 0, bodyMat);
    const wedge = makeWedgeGeometry(w * 1.04, h * 0.2, d * 1.04, w * 0.12);
    pushGeo(wedge, roofMat, 0, bodyH, 0);
    roofTop = h;
  } else if (arch === "pitched") {
    const bodyH = h * 0.76;
    addBox(w, bodyH, d, 0, bodyH / 2, 0, bodyMat);
    pushGeo(makeWedgeGeometry(w * 1.12, h * 0.26, d * 1.12, 0), roofMat, 0, bodyH, 0);
    roofTop = bodyH + h * 0.26;
    if (cfg.chimney !== false) {
      pushGeo(new THREE.BoxGeometry(1.2, h * 0.14, 1.2), roofMat, w * 0.24, roofTop + h * 0.03, -d * 0.2);
    }
  } else if (arch === "dome") {
    const bodyH = h * 0.7;
    pushGeo(new THREE.CylinderGeometry(w / 2, w / 2, bodyH, 28), bodyMat, 0, bodyH / 2, 0);
    const dome = new THREE.SphereGeometry(w / 2, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2);
    pushGeo(dome, glassMat, 0, bodyH, 0);
    roofTop = bodyH + w / 2;
  } else if (arch === "mall") {
    addBox(w, h, d, 0, h / 2, 0, bodyMat);
    const atrium = new THREE.CylinderGeometry(w * 0.17, w * 0.17, h * 1.1, 18, 1, false, 0, Math.PI);
    pushGeo(atrium, glassMat, 0, h * 0.58, d / 2 + w * 0.08, 0);
    addBox(w * 1.05, 0.8, d * 1.04, 0, h + 0.4, 0, roofMat, false);
    roofTop = h + 0.8;
  } else {
    // tower
    const h1 = h * 0.62;
    const h2 = h * 0.38;
    addBox(w, h1, d, 0, h1 / 2, 0, bodyMat);
    addBox(w * 0.7, h2, d * 0.7, 0, h1 + h2 / 2, 0, bodyMat);
    addBox(w * 0.75, 0.65, d * 0.75, 0, h + 0.32, 0, roofMat, false);
    roofTop = h + 0.65;
  }

  // Rooftop equipment gives even the simple boxes a believable silhouette.
  if (arch !== "cylinder" && arch !== "dome" && arch !== "pitched") {
    const equipmentCount = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < equipmentCount; i++) {
      const ew = randRange(rng, 1.2, 3.2);
      const eh = randRange(rng, 0.6, 1.8);
      const ed = randRange(rng, 1.2, 3.2);
      pushGeo(
        new THREE.BoxGeometry(ew, eh, ed),
        roofMat,
        randRange(rng, -w * 0.24, w * 0.24),
        roofTop + eh / 2,
        randRange(rng, -d * 0.24, d * 0.24)
      );
    }
  }

  group.updateMatrix();
  const buildingMatrix = group.matrix.clone();

  // Instanced horizontal window bands for rectangular volumes.
  rectParts.forEach((part) => {
    if (part.h < 5) return;
    const floors = Math.min(11, Math.max(1, Math.floor(part.h / 3.7)));
    for (let f = 0; f < floors; f++) {
      const y = part.y - part.h / 2 + 2.4 + f * 3.55;
      if (y > part.y + part.h / 2 - 1.2) break;
      const sides = [
        { px: 0, pz: part.d / 2 + 0.035, ry: 0, sx: part.w * 0.84 },
        { px: 0, pz: -part.d / 2 - 0.035, ry: Math.PI, sx: part.w * 0.84 },
        { px: part.w / 2 + 0.035, pz: 0, ry: Math.PI / 2, sx: part.d * 0.84 },
        { px: -part.w / 2 - 0.035, pz: 0, ry: -Math.PI / 2, sx: part.d * 0.84 },
      ];
      sides.forEach((side) => {
        const local = new THREE.Matrix4().compose(
          new THREE.Vector3(part.x + side.px, y, part.z + side.pz),
          new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), side.ry),
          new THREE.Vector3(side.sx, 1.1, 1)
        );
        windowTransforms.push(buildingMatrix.clone().multiply(local));
      });
    }
  });

  for (const [mat, geos] of partsByMat.entries()) {
    if (!geos.length) continue;
    const mesh = new THREE.Mesh(mergeGeometries(geos), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // Landmark signage (hospital cross, cafe awning) is part of the building.
  if (cfg.cross) {
    const crossMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const cx = 0;
    const cy = Math.max(8, h * 0.72);
    const cz = d / 2 + 0.14;
    const hBar = new THREE.Mesh(new THREE.BoxGeometry(4.2, 1.2, 0.18), crossMat);
    hBar.position.set(cx, cy, cz);
    group.add(hBar);
    const vBar = new THREE.Mesh(new THREE.BoxGeometry(1.2, 4.2, 0.18), crossMat);
    vBar.position.set(cx, cy, cz);
    group.add(vBar);
  }

  if (cfg.awning) {
    const awning = new THREE.Mesh(
      new THREE.BoxGeometry(w * 0.82, 0.42, 3.8),
      new THREE.MeshStandardMaterial({ color: cfg.awning })
    );
    awning.position.set(0, 4.2, d / 2 + 1.9);
    awning.castShadow = true;
    group.add(awning);
  }

  detailedPropsGroup.add(group);

  // Physics/raycast collider in world space.
  buildingColliders.push({
    x: cfg.x,
    z: cfg.z,
    w,
    d,
    h: roofTop,
    ry: rotation,
  });

  // Keep floating node labels above the tallest nearby building.
  let nearestId = null;
  let nearestDist = Infinity;
  NODE_IDS.forEach((id) => {
    const p = NODE_WORLD[id];
    const dist = Math.hypot(cfg.x - p.x, cfg.z - p.z);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestId = id;
    }
  });
  if (nearestId && nearestDist < 72) {
    nodeLabelHeights[nearestId] = Math.max(nodeLabelHeights[nearestId] || 0, roofTop + 8);
  }

  return group;
}

function buildDistrictLandmarks() {
  const add = (x, z, w, d, h, opts = {}) => createArchitecturalBuilding({ x, z, w, d, h, ...opts });

  // N1: North-West Residences â€” brick setback blocks and a small L-shaped hall.
  add(-108, -104, 21, 17, 27, { arch: "setback", color: 0xd9c7b8, roofColor: 0x475569, seed: "n1-a" });
  add(-68, -105, 18, 15, 20, { arch: "lshape", color: 0xe7d8c9, roofColor: 0x334155, seed: "n1-b" });
  add(-112, -62, 17, 15, 16, { arch: "pitched", color: 0xf3e4d2, roofColor: 0x7c2d12, seed: "n1-c" });
  add(-46, -100, 15, 13, 13, { arch: "pitched", color: 0xe2e8f0, roofColor: 0x475569, seed: "n1-d" });

  // N2: Artisan Morning Cafe and small shops.
  add(-30, -94, 22, 14, 9, {
    arch: "pitched", color: 0xfef3c7, roofColor: 0x92400e, awning: 0xd97706, seed: "n2-cafe",
  });
  add(22, -94, 17, 14, 12, { arch: "lshape", color: 0xfde68a, roofColor: 0x78350f, seed: "n2-shop" });
  add(43, -101, 14, 12, 10, { arch: "pitched", color: 0xfff7ed, roofColor: 0x9a3412, seed: "n2-house" });

  // N3: Tech Hub â€” glass towers with cylinders and slanted crowns.
  add(59, -106, 19, 18, 49, { arch: "tower", color: 0x1d4ed8, roofColor: 0x1e3a8a, metalness: 0.28, seed: "n3-a" });
  add(98, -102, 17, 17, 34, { arch: "cylinder", color: 0x2563eb, roofColor: 0x1e40af, metalness: 0.32, seed: "n3-b" });
  add(118, -72, 17, 16, 28, { arch: "slant", color: 0x3b82f6, roofColor: 0x1e3a8a, metalness: 0.25, seed: "n3-c" });
  add(38, -108, 16, 14, 23, { arch: "setback", color: 0x93c5fd, roofColor: 0x1e40af, seed: "n3-d" });

  // N4: West Garden Homes â€” low-rise pitched roofs and one modern block.
  add(-108, -28, 18, 15, 16, { arch: "pitched", color: 0xfde68a, roofColor: 0xb45309, seed: "n4-a" });
  add(-109, 28, 18, 16, 18, { arch: "pitched", color: 0xfed7aa, roofColor: 0x9a3412, seed: "n4-b" });
  add(-70, 34, 16, 14, 15, { arch: "lshape", color: 0xe2e8f0, roofColor: 0x334155, seed: "n4-c" });
  add(-68, -35, 15, 13, 12, { arch: "pitched", color: 0xd1fae5, roofColor: 0x065f46, seed: "n4-d" });

  // N5: the traffic circle is the square; add two low pavilions outside the ring.
  add(-38, -40, 12, 10, 7, { arch: "dome", color: 0xf8fafc, roofColor: 0x0284c7, seed: "n5-west" });
  add(44, 42, 13, 11, 8, { arch: "pitched", color: 0xfef3c7, roofColor: 0x92400e, seed: "n5-east" });

  // N6: University & General Hospital â€” cross sign, wings and a glass dome.
  add(59, -25, 21, 19, 27, { arch: "setback", color: 0xf8fafc, roofColor: 0x0284c7, cross: true, seed: "n6-main" });
  add(60, 25, 19, 17, 20, { arch: "lshape", color: 0xe0f2fe, roofColor: 0x0369a1, cross: true, seed: "n6-wing" });
  add(108, -28, 16, 15, 15, { arch: "dome", color: 0xf0f9ff, roofColor: 0x0ea5e9, seed: "n6-lab" });

  // N7: South Suburb Villas â€” pitched roofs and garden blocks.
  add(-104, 106, 17, 15, 13, { arch: "pitched", color: 0xd1fae5, roofColor: 0x065f46, seed: "n7-a" });
  add(-68, 109, 17, 14, 15, { arch: "pitched", color: 0xe0f2fe, roofColor: 0x075985, seed: "n7-b" });
  add(-112, 68, 16, 14, 12, { arch: "lshape", color: 0xfef3c7, roofColor: 0xb45309, seed: "n7-c" });
  add(-44, 104, 14, 12, 11, { arch: "pitched", color: 0xfce7f3, roofColor: 0x9d174d, seed: "n7-d" });

  // N8: Downtown Mall & Plaza â€” curved atrium and stepped retail blocks.
  add(-26, 106, 28, 20, 17, { arch: "mall", color: 0xc084fc, roofColor: 0x6b21a8, seed: "n8-mall" });
  add(22, 106, 19, 18, 15, { arch: "setback", color: 0xf472b6, roofColor: 0x9d174d, seed: "n8-a" });
  add(50, 102, 16, 15, 12, { arch: "lshape", color: 0xfbcfe8, roofColor: 0x9d174d, seed: "n8-b" });
  add(-58, 104, 15, 13, 11, { arch: "pitched", color: 0xfce7f3, roofColor: 0x831843, seed: "n8-c" });

  // N9: Financial Tower District â€” the tallest skyline, including a cylinder.
  add(59, 108, 20, 19, 68, { arch: "setback", color: 0x0f172a, roofColor: 0x38bdf8, metalness: 0.3, seed: "n9-a" });
  add(100, 105, 18, 18, 52, { arch: "cylinder", color: 0x1e293b, roofColor: 0x0ea5e9, metalness: 0.34, seed: "n9-b" });
  add(112, 72, 17, 16, 41, { arch: "slant", color: 0x1d4ed8, roofColor: 0x0ea5e9, metalness: 0.28, seed: "n9-c" });
  add(52, 66, 16, 15, 35, { arch: "tower", color: 0x334155, roofColor: 0x38bdf8, metalness: 0.25, seed: "n9-d" });

  // Seeded mid-block infill. Kept outside the curved road corridors.
  const fillers = [
    [-48, -56, 15, 13, 14, "lshape"], [-48, -28, 14, 13, 18, "setback"],
    [46, -56, 15, 13, 20, "slant"], [46, -28, 14, 13, 16, "lshape"],
    [-48, 28, 15, 13, 13, "pitched"], [-48, 56, 15, 13, 19, "setback"],
    [46, 28, 15, 13, 15, "lshape"], [46, 56, 15, 13, 22, "tower"],
    [-60, 76, 14, 12, 12, "pitched"], [60, 76, 14, 12, 18, "setback"],
    [-62, -76, 14, 12, 13, "pitched"], [62, -76, 14, 12, 21, "tower"],
  ];
  fillers.forEach(([x, z, w, d, h, arch], i) => {
    const palette = [0xdbeafe, 0xfef3c7, 0xe2e8f0, 0xfce7f3, 0xd1fae5, 0xfde68a];
    add(x, z, w, d, h, {
      arch,
      color: palette[i % palette.length],
      roofColor: i % 2 === 0 ? 0x334155 : 0x475569,
      seed: `filler-${i}`,
    });
  });

  // Merge all facade window strips into one InstancedMesh (one draw call).
  if (windowTransforms.length > 0) {
    const plane = new THREE.PlaneGeometry(1, 1);
    const windows = new THREE.InstancedMesh(plane, buildingWindowsMat, windowTransforms.length);
    windowTransforms.forEach((m, i) => windows.setMatrixAt(i, m));
    windows.instanceMatrix.needsUpdate = true;
    windows.frustumCulled = true;
    windows.userData.detailed = true;
    detailedPropsGroup.add(windows);
  }
  if (windowRingGeometries.length > 0) {
    const ringWindows = new THREE.Mesh(mergeGeometries(windowRingGeometries), buildingWindowsMat);
    ringWindows.userData.detailed = true;
    detailedPropsGroup.add(ringWindows);
  }
}

function buildTreesAndStreetlights() {
  const rng = makeRng("environment:trees:v3");
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x74472a, roughness: 0.95 });
  const crownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88 });
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x2f3b4a, metalness: 0.55, roughness: 0.45 });
  const woodMat = new THREE.MeshStandardMaterial({ color: 0x8a5a33, roughness: 0.85 });

  streetLightBulbMaterial = new THREE.MeshBasicMaterial({ color: 0xfff3c4 });
  streetLightGlowMaterial = new THREE.MeshBasicMaterial({
    color: 0xffe9a8,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const trees = [];
  const lamps = [];
  const benches = [];
  const nodeDist = (x, z, radius) =>
    NODE_IDS.some((id) => Math.hypot(x - NODE_WORLD[id].x, z - NODE_WORLD[id].z) < radius);

  // Street trees and lights follow the curved sidewalks instead of a rigid grid.
  EDGES.forEach(([aId, bId], edgeIndex) => {
    const touchesRing = aId === RING_NODE_ID || bId === RING_NODE_ID;
    const curve = touchesRing
      ? getApproachCurve(aId === RING_NODE_ID ? bId : aId)
      : getBaseCurve(aId, bId);
    const length = curve.getLength();
    const count = Math.max(3, Math.floor(length / 19));
    for (let i = 1; i < count; i++) {
      const t = 0.1 + (i / count) * 0.8;
      const p = curve.getPointAt(t);
      const tan = curve.getTangentAt(t).normalize();
      const side = (i + edgeIndex) % 2 === 0 ? 1 : -1;
      const offset = ROAD_WIDTH / 2 + 2.9;
      const x = p.x - tan.z * offset * side;
      const z = p.z + tan.x * offset * side;
      if (nodeDist(x, z, touchesRing ? 23 : 17)) continue;
      const conifer = rng() < 0.32;
      trees.push({
        x,
        z,
        scale: randRange(rng, 0.78, 1.22),
        rot: rng() * Math.PI * 2,
        conifer,
        hue: rng(),
      });
      if (i % 2 === 1) {
        lamps.push({ x: x + tan.x * 1.1, z: z + tan.z * 1.1 });
      }
    }
  });

  // Small grove on the roundabout island, around the fountain.
  for (let i = 0; i < 6; i++) {
    const angle = (i / 6) * Math.PI * 2 + 0.35;
    trees.push({
      x: NODE_WORLD[RING_NODE_ID].x + Math.cos(angle) * 6.2,
      z: NODE_WORLD[RING_NODE_ID].z + Math.sin(angle) * 6.2,
      scale: 0.72,
      rot: angle,
      conifer: i % 2 === 0,
      hue: 0.45 + i * 0.05,
    });
  }

  // Benches on the four diagonal corners of the central plaza.
  [Math.PI / 4, (3 * Math.PI) / 4, (5 * Math.PI) / 4, (7 * Math.PI) / 4].forEach((angle) => {
    const radius = 20.9;
    const x = NODE_WORLD[RING_NODE_ID].x + Math.cos(angle) * radius;
    const z = NODE_WORLD[RING_NODE_ID].z + Math.sin(angle) * radius;
    benches.push({ x, z, ry: Math.atan2(x - NODE_WORLD[RING_NODE_ID].x, z - NODE_WORLD[RING_NODE_ID].z) });
  });

  // Lamps around the outside of the traffic circle.
  [0.62, 2.52, 3.76, 5.66].forEach((angle) => {
    lamps.push({
      x: NODE_WORLD[RING_NODE_ID].x + Math.cos(angle) * 21.2,
      z: NODE_WORLD[RING_NODE_ID].z + Math.sin(angle) * 21.2,
    });
  });

  const dummy = new THREE.Object3D();

  // Trunks: one draw call for the whole avenue.
  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.48, 2.6, 7);
  trunkGeo.translate(0, 1.3, 0);
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, trees.length);
  trees.forEach((tree, i) => {
    dummy.position.set(tree.x, 0.14, tree.z);
    dummy.rotation.set(0, tree.rot, 0);
    dummy.scale.setScalar(tree.scale);
    dummy.updateMatrix();
    trunks.setMatrixAt(i, dummy.matrix);
  });
  trunks.instanceMatrix.needsUpdate = true;
  trunks.castShadow = true;
  trunks.receiveShadow = true;
  detailedPropsGroup.add(trunks);

  // Two crown types keep the silhouettes varied while staying instanced.
  const roundTrees = trees.filter((t) => !t.conifer);
  const conifers = trees.filter((t) => t.conifer);
  const roundGeo = new THREE.SphereGeometry(2.15, 9, 8);
  const roundCrowns = new THREE.InstancedMesh(roundGeo, crownMat, roundTrees.length);
  const palette = [0x3f8a45, 0x2f7d3a, 0x4d8f3f, 0x2b6f37, 0x5b9a45];
  roundTrees.forEach((tree, i) => {
    dummy.position.set(tree.x, 0.14 + 3.4 * tree.scale, tree.z);
    dummy.rotation.set(0, tree.rot, 0);
    dummy.scale.set(tree.scale * 1.06, tree.scale, tree.scale * 1.06);
    dummy.updateMatrix();
    roundCrowns.setMatrixAt(i, dummy.matrix);
    roundCrowns.setColorAt(i, new THREE.Color(palette[Math.floor(tree.hue * palette.length) % palette.length]));
  });
  roundCrowns.instanceMatrix.needsUpdate = true;
  if (roundCrowns.instanceColor) roundCrowns.instanceColor.needsUpdate = true;
  roundCrowns.castShadow = true;
  detailedPropsGroup.add(roundCrowns);

  const coneGeo = new THREE.ConeGeometry(1.7, 4.4, 9);
  const coneCrowns = new THREE.InstancedMesh(coneGeo, crownMat, conifers.length);
  conifers.forEach((tree, i) => {
    dummy.position.set(tree.x, 0.14 + 4.45 * tree.scale, tree.z);
    dummy.rotation.set(0, tree.rot, 0);
    dummy.scale.set(tree.scale, tree.scale, tree.scale);
    dummy.updateMatrix();
    coneCrowns.setMatrixAt(i, dummy.matrix);
    coneCrowns.setColorAt(i, new THREE.Color(0x2f6d3c));
  });
  coneCrowns.instanceMatrix.needsUpdate = true;
  if (coneCrowns.instanceColor) coneCrowns.instanceColor.needsUpdate = true;
  coneCrowns.castShadow = true;
  detailedPropsGroup.add(coneCrowns);

  // Streetlight poles, bulbs and a soft night halo (3 draw calls total).
  const poleGeo = new THREE.CylinderGeometry(0.13, 0.2, 7.6, 7);
  poleGeo.translate(0, 3.8, 0);
  const poles = new THREE.InstancedMesh(poleGeo, poleMat, lamps.length);
  const bulbGeo = new THREE.SphereGeometry(0.36, 7, 6);
  const bulbs = new THREE.InstancedMesh(bulbGeo, streetLightBulbMaterial, lamps.length);
  const glowGeo = new THREE.SphereGeometry(0.95, 8, 6);
  const glows = new THREE.InstancedMesh(glowGeo, streetLightGlowMaterial, lamps.length);
  lamps.forEach((lamp, i) => {
    dummy.position.set(lamp.x, 0.14, lamp.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    poles.setMatrixAt(i, dummy.matrix);
    dummy.position.set(lamp.x, 7.7, lamp.z);
    dummy.updateMatrix();
    bulbs.setMatrixAt(i, dummy.matrix);
    glows.setMatrixAt(i, dummy.matrix);
    streetLights.push({ x: lamp.x, y: 7.7, z: lamp.z });
  });
  poles.instanceMatrix.needsUpdate = true;
  bulbs.instanceMatrix.needsUpdate = true;
  glows.instanceMatrix.needsUpdate = true;
  poles.castShadow = true;
  detailedPropsGroup.add(poles);
  detailedPropsGroup.add(bulbs);
  glows.frustumCulled = false;
  detailedPropsGroup.add(glows);

  // One merged bench geometry, one InstancedMesh.
  const benchGeos = [
    new THREE.BoxGeometry(2.2, 0.16, 0.62).translate(0, 0.58, 0),
    new THREE.BoxGeometry(2.2, 0.62, 0.14).translate(0, 0.9, 0.3),
    new THREE.BoxGeometry(0.16, 0.52, 0.5).translate(-0.9, 0.26, 0),
    new THREE.BoxGeometry(0.16, 0.52, 0.5).translate(0.9, 0.26, 0),
  ];
  const benchMesh = new THREE.InstancedMesh(mergeGeometries(benchGeos), woodMat, benches.length);
  benches.forEach((bench, i) => {
    dummy.position.set(bench.x, 0.14, bench.z);
    dummy.rotation.set(0, bench.ry, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    benchMesh.setMatrixAt(i, dummy.matrix);
  });
  benchMesh.instanceMatrix.needsUpdate = true;
  benchMesh.castShadow = true;
  detailedPropsGroup.add(benchMesh);

  buildCafePatio();
}

function buildCafePatio() {
  const tableMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 });
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.5 });
  const umbrellaColors = [0xd97706, 0xdc2626, 0x0ea5e9];
  const tableXs = [-35, -29, -23];

  tableXs.forEach((tx, i) => {
    const top = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.15, 0.16, 14), tableMat);
    top.position.set(tx, 1.12, -84.6);
    top.castShadow = true;
    detailedPropsGroup.add(top);

    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.12, 3.4, 8), poleMat);
    pole.position.set(tx, 1.9, -84.6);
    detailedPropsGroup.add(pole);

    const umbrella = new THREE.Mesh(
      new THREE.ConeGeometry(2.05, 0.95, 12),
      new THREE.MeshStandardMaterial({ color: umbrellaColors[i % umbrellaColors.length], roughness: 0.7 })
    );
    umbrella.position.set(tx, 3.75, -84.6);
    umbrella.castShadow = true;
    detailedPropsGroup.add(umbrella);
  });
}

// ---------------------------------------------------------------------------
// 4. 3D Traffic Lights at Intersections (N2, N5, N6, N8)
// ---------------------------------------------------------------------------
const signalMeshes = {};
const signalHudElements = {};

function create3DTrafficSignal(sig) {
  const pos = nodeWorldPos(sig.intersection_id, sig.lat, sig.lon);
  const group = new THREE.Group();
  group.position.set(pos.x, 0, pos.z);
  // Keep the N5 signal posts outside the traffic-circle carriageway.
  const signalOffset = sig.intersection_id === RING_NODE_ID ? 15.8 : 6.8;

  const poleMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.6, roughness: 0.3 });

  // Place two signal poles on opposite corners of the intersection
  [
    { dx: signalOffset, dz: signalOffset, axis: "NS" },
    { dx: -signalOffset, dz: -signalOffset, axis: "EW" },
  ].forEach((cfg) => {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 6.8, 8), poleMat);
    pole.position.set(cfg.dx, 3.4, cfg.dz);
    group.add(pole);

    const box = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 2.3, 0.9),
      new THREE.MeshStandardMaterial({ color: 0x0f172a })
    );
    box.position.set(cfg.dx, 5.8, cfg.dz);
    group.add(box);

    const redBulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0x331111 })
    );
    redBulb.position.set(cfg.dx, 6.45, cfg.dz + (cfg.dz > 0 ? 0.45 : -0.45));
    group.add(redBulb);

    const yellowBulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0x332200 })
    );
    yellowBulb.position.set(cfg.dx, 5.8, cfg.dz + (cfg.dz > 0 ? 0.45 : -0.45));
    group.add(yellowBulb);

    const greenBulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.28, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0x052e16 })
    );
    greenBulb.position.set(cfg.dx, 5.15, cfg.dz + (cfg.dz > 0 ? 0.45 : -0.45));
    group.add(greenBulb);

    if (!signalMeshes[sig.intersection_id]) {
      signalMeshes[sig.intersection_id] = { group, pos };
    }
    signalMeshes[sig.intersection_id][cfg.axis] = { redBulb, yellowBulb, greenBulb };
  });

  scene.add(group);

  // Floating HUD pill above signal
  const hud = document.createElement("div");
  hud.className = "signal-hud";
  labelsOverlay.appendChild(hud);
  signalHudElements[sig.intersection_id] = hud;
}

function update3DSignals(signals) {
  signals.forEach((sig) => {
    if (!signalMeshes[sig.intersection_id]) {
      create3DTrafficSignal(sig);
    }
    const entry = signalMeshes[sig.intersection_id];
    ["NS", "EW"].forEach((axis) => {
      const state = axis === "NS" ? sig.ns_state : sig.ew_state;
      const bulbs = entry[axis];
      bulbs.redBulb.material.color.setHex(state === "RED" ? 0xef4444 : 0x2b1111);
      bulbs.yellowBulb.material.color.setHex(state === "YELLOW" ? 0xfacc15 : 0x2b2105);
      bulbs.greenBulb.material.color.setHex(state === "GREEN" ? 0x10b981 : 0x06291b);
    });

    const hud = signalHudElements[sig.intersection_id];
    if (hud) {
      hud.className = "signal-hud" + (sig.emergency_active ? " emergency" : "");
      hud.innerHTML = `
        NS <span class="dot ${sig.ns_state}"></span> Q:${sig.queue_ns} | 
        EW <span class="dot ${sig.ew_state}"></span> Q:${sig.queue_ew} 
        <span style="color:#38bdf8;">(${Math.ceil(sig.timer)}s)</span>
      `;
    }
  });
}

// ---------------------------------------------------------------------------
// 5. Real 3D Animated Pedestrians (Walking on Sidewalks, Crosswalks & Cafe!)
// ---------------------------------------------------------------------------
const pedestrians = [];
const SHIRT_COLORS = [0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0xec4899, 0x06b6d4, 0xf97316];
const PANTS_COLORS = [0x1e293b, 0x334155, 0x1e3a8a, 0x475569];
const SKIN_TONES = [0xfde68a, 0xfcd34d, 0xd97706, 0x92400e];

const pedestrianRoutes = [];
let pedestrianMeshes = null;

const PED_PART_DEFS = {
  head: { geometry: new THREE.SphereGeometry(0.32, 8, 7) },
  torso: { geometry: new THREE.BoxGeometry(0.62, 0.78, 0.34) },
  legL: { geometry: new THREE.BoxGeometry(0.22, 0.85, 0.24) },
  legR: { geometry: new THREE.BoxGeometry(0.22, 0.85, 0.24) },
  armL: { geometry: new THREE.BoxGeometry(0.18, 0.72, 0.2) },
  armR: { geometry: new THREE.BoxGeometry(0.18, 0.72, 0.2) },
};

const _pedRootMatrix = new THREE.Matrix4();
const _pedLocalMatrix = new THREE.Matrix4();
const _pedWorldMatrix = new THREE.Matrix4();
const _pedPosition = new THREE.Vector3();
const _pedQuat = new THREE.Quaternion();
const _pedScale = new THREE.Vector3();
const _pedLocalPos = new THREE.Vector3();
const _pedLocalQuat = new THREE.Quaternion();
const _pedOne = new THREE.Vector3(1, 1, 1);
const _pedXAxis = new THREE.Vector3(1, 0, 0);
const _pedYAxis = new THREE.Vector3(0, 1, 0);

function initPedestrianRoutes() {
  EDGES.forEach(([aId, bId]) => {
    const touchesRing = aId === RING_NODE_ID || bId === RING_NODE_ID;
    const curve = touchesRing
      ? getApproachCurve(aId === RING_NODE_ID ? bId : aId)
      : getBaseCurve(aId, bId);
    pedestrianRoutes.push({ curve, length: curve.getLength() });
  });
}

function createPedestrianInstances() {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.84,
    metalness: 0.02,
  });
  pedestrianMeshes = {};
  const count = pedestrians.length;

  Object.entries(PED_PART_DEFS).forEach(([key, def]) => {
    const mesh = new THREE.InstancedMesh(def.geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.userData.isPedestrianMesh = true;
    pedestrianMeshes[key] = mesh;
    detailedPropsGroup.add(mesh);
  });

  pedestrians.forEach((ped, i) => {
    const shirt = new THREE.Color(ped.shirtColor);
    const pants = new THREE.Color(ped.pantsColor);
    const skin = new THREE.Color(ped.skinColor);
    pedestrianMeshes.torso.setColorAt(i, shirt);
    pedestrianMeshes.armL.setColorAt(i, shirt);
    pedestrianMeshes.armR.setColorAt(i, shirt);
    pedestrianMeshes.legL.setColorAt(i, pants);
    pedestrianMeshes.legR.setColorAt(i, pants);
    pedestrianMeshes.head.setColorAt(i, skin);
  });
  Object.values(pedestrianMeshes).forEach((mesh) => {
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  });
}

function writePedestrianPart(partKey, index, swing, extra) {
  const mesh = pedestrianMeshes[partKey];
  if (!mesh) return;
  let px = 0;
  let py = 0;
  let pz = 0;
  let rx = 0;
  if (partKey === "head") {
    py = 2.05;
  } else if (partKey === "torso") {
    py = 1.35;
  } else if (partKey === "legL") {
    px = -0.17;
    py = 0.5;
    rx = swing;
  } else if (partKey === "legR") {
    px = 0.17;
    py = 0.5;
    rx = -swing;
  } else if (partKey === "armL") {
    px = -0.43;
    py = 1.32;
    rx = -swing * 0.8;
  } else if (partKey === "armR") {
    px = 0.43;
    py = 1.32;
    rx = swing * 0.8;
  }
  if (extra) {
    px += extra.x || 0;
    py += extra.y || 0;
    rx = extra.rx !== undefined ? extra.rx : rx;
  }
  _pedLocalPos.set(px, py, pz);
  _pedLocalQuat.setFromAxisAngle(_pedXAxis, rx);
  _pedLocalMatrix.compose(_pedLocalPos, _pedLocalQuat, _pedOne);
  _pedWorldMatrix.multiplyMatrices(_pedRootMatrix, _pedLocalMatrix);
  mesh.setMatrixAt(index, _pedWorldMatrix);
}

function writePedestrianMatrices() {
  pedestrians.forEach((p, i) => {
    _pedPosition.set(p.worldX, p.rootY, p.worldZ);
    _pedQuat.setFromAxisAngle(_pedYAxis, p.heading);
    _pedScale.setScalar(p.scale);
    _pedRootMatrix.compose(_pedPosition, _pedQuat, _pedScale);

    const swing = p.cafePatron ? 0 : Math.sin(p.phase) * 0.55;
    writePedestrianPart("head", i, 0);
    writePedestrianPart("torso", i, 0);
    writePedestrianPart("legL", i, swing);
    writePedestrianPart("legR", i, swing);
    writePedestrianPart("armL", i, swing);
    if (p.cafePatron) {
      writePedestrianPart("armR", i, 0, { rx: Math.sin(p.phase) * 0.35 - 0.5 });
    } else {
      writePedestrianPart("armR", i, swing);
    }
  });
  Object.values(pedestrianMeshes).forEach((mesh) => {
    mesh.instanceMatrix.needsUpdate = true;
  });
}

function initPedestrians() {
  initPedestrianRoutes();
  const rng = makeRng("pedestrians:v3");

  // 40 citizens walking the curved sidewalks. Offsets sit between kerb and wall.
  for (let i = 0; i < 40; i++) {
    const route = pedestrianRoutes[i % pedestrianRoutes.length];
    const side = i % 2 === 0 ? 1 : -1;
    const offset = ROAD_WIDTH / 2 + 2.25 + randRange(rng, 0, 1.0);
    const startT = randRange(rng, 0.14, 0.86);
    const ped = {
      route,
      side,
      offset,
      t: startT,
      dir: rng() < 0.5 ? 1 : -1,
      speed: randRange(rng, 2.6, 4.1),
      phase: rng() * Math.PI * 2,
      scale: randRange(rng, 0.92, 1.05),
      rootY: 0.07,
      worldX: 0,
      worldZ: 0,
      heading: 0,
      shirtColor: SHIRT_COLORS[Math.floor(rng() * SHIRT_COLORS.length)],
      pantsColor: PANTS_COLORS[Math.floor(rng() * PANTS_COLORS.length)],
      skinColor: SKIN_TONES[Math.floor(rng() * SKIN_TONES.length)],
      cafePatron: false,
      proxy: new THREE.Object3D(),
    };
    pedestrians.push(ped);
  }

  // 6 citizens at the Artisan Morning Cafe patio.
  const cafeSpots = [
    [-36.2, -84.4, Math.PI / 2], [-33.8, -83.2, -Math.PI / 2],
    [-30.2, -84.4, Math.PI / 2], [-27.8, -83.2, -Math.PI / 2],
    [-24.2, -84.4, Math.PI / 2], [-21.8, -83.2, -Math.PI / 2],
  ];
  cafeSpots.forEach(([cx, cz, heading], idx) => {
    const ped = {
      cafePatron: true,
      phase: idx * 1.1 + 0.3,
      scale: randRange(rng, 0.95, 1.04),
      rootY: 0.14,
      worldX: cx,
      worldZ: cz,
      heading,
      shirtColor: SHIRT_COLORS[Math.floor(rng() * SHIRT_COLORS.length)],
      pantsColor: PANTS_COLORS[Math.floor(rng() * PANTS_COLORS.length)],
      skinColor: SKIN_TONES[Math.floor(rng() * SKIN_TONES.length)],
      proxy: new THREE.Object3D(),
    };
    ped.proxy.position.set(cx, ped.rootY, cz);
    ped.proxy.rotation.y = heading;
    pedestrians.push(ped);
  });

  createPedestrianInstances();
  updatePedestrians(0, 1);
}

function updatePedestrians(dt, simSpeed) {
  pedestrians.forEach((p) => {
    if (p.cafePatron) {
      if (simSpeed > 0) p.phase += dt * 2.5;
    } else if (simSpeed > 0) {
      const route = p.route;
      const moveStep = (p.speed * dt * Math.min(simSpeed, 3.5)) / route.length;
      p.t += p.dir * moveStep;
      if (p.t > 0.92) {
        p.t = 0.92;
        p.dir = -1;
      } else if (p.t < 0.08) {
        p.t = 0.08;
        p.dir = 1;
      }
      p.phase += dt * Math.min(simSpeed, 3.5) * p.speed * 1.6;

      const point = route.curve.getPointAt(p.t);
      const tangent = route.curve.getTangentAt(p.t).normalize();
      const offset = p.offset * p.side;
      p.worldX = point.x - tangent.z * offset;
      p.worldZ = point.z + tangent.x * offset;
      const heading = Math.atan2(tangent.x * p.dir, tangent.z * p.dir);
      p.heading = heading;
      p.proxy.position.set(p.worldX, p.rootY + 1.0, p.worldZ);
      p.proxy.rotation.y = heading;
      return;
    }
    p.proxy.position.set(p.worldX, p.rootY + 1.0, p.worldZ);
    p.proxy.rotation.y = p.heading;
  });

  if (pedestrianMeshes) writePedestrianMatrices();
}

// ---------------------------------------------------------------------------
// 6. Real 3D Cars & Ambulances + Smooth Interpolation
// ---------------------------------------------------------------------------
const vehicleMeshes = {};
const vehicleTargets = {};
let followedEntity = null;

function create3DVehicleMesh(veh) {
  const group = new THREE.Group();
  const isAmb = veh.type === "AMBULANCE";

  const bodyColor = isAmb
    ? 0xffffff
    : [0x38bdf8, 0xf8fafc, 0x94a3b8, 0xf59e0b, 0x10b981, 0xe11d48][
        Math.floor(Math.random() * 6)
      ];

  // Chassis
  const chassis = new THREE.Mesh(
    new THREE.BoxGeometry(isAmb ? 2.4 : 2.1, isAmb ? 1.35 : 0.95, isAmb ? 4.8 : 4.1),
    new THREE.MeshStandardMaterial({ color: bodyColor, metalness: 0.35, roughness: 0.35 })
  );
  chassis.position.y = isAmb ? 0.95 : 0.72;
  chassis.castShadow = true;
  group.add(chassis);

  // Cabin / Windshield
  if (!isAmb) {
    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(1.75, 0.72, 2.1),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.15 })
    );
    cabin.position.set(0, 1.45, -0.2);
    group.add(cabin);
  } else {
    // Red stripe & flashing siren on Ambulance
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(2.46, 0.3, 4.84),
      new THREE.MeshBasicMaterial({ color: 0xef4444 })
    );
    stripe.position.y = 0.95;
    group.add(stripe);

    const siren = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 0.3, 0.4),
      new THREE.MeshBasicMaterial({ color: 0x3b82f6 })
    );
    siren.position.set(0, 1.75, 1.2);
    group.add(siren);
    group.userData.siren = siren;
  }

  // 4 Wheels
  const wheelGeo = new THREE.CylinderGeometry(0.38, 0.38, 0.28, 10);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x111827 });
  [
    [-1.05, 0.38, 1.3],
    [1.05, 0.38, 1.3],
    [-1.05, 0.38, -1.3],
    [1.05, 0.38, -1.3],
  ].forEach(([wx, wy, wz]) => {
    const w = new THREE.Mesh(wheelGeo, wheelMat);
    w.rotation.z = Math.PI / 2;
    w.position.set(wx, wy, wz);
    group.add(w);
  });

  // Headlights
  const hlMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });
  [-0.65, 0.65].forEach((hx) => {
    const hl = new THREE.Mesh(new THREE.SphereGeometry(0.16, 6, 6), hlMat);
    hl.position.set(hx, 0.72, isAmb ? 2.42 : 2.06);
    group.add(hl);
  });

  // Status indicator ring under car when waiting at signal or at cafe
  const statusRing = new THREE.Mesh(
    new THREE.RingGeometry(1.5, 1.9, 16),
    new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide })
  );
  statusRing.rotation.x = -Math.PI / 2;
  statusRing.position.y = 0.33;
  group.add(statusRing);
  group.userData.statusRing = statusRing;

  scene.add(group);
  return group;
}

const vehicleStates = {};

function segmentFallbackPoint(seg, t) {
  const p1 = toWorldPos(seg.coordinates[0][1], seg.coordinates[0][0]);
  const p2 = toWorldPos(seg.coordinates[1][1], seg.coordinates[1][0]);
  const dx = p2.x - p1.x;
  const dz = p2.z - p1.z;
  const len = Math.hypot(dx, dz) || 1;
  return {
    x: p1.x + dx * t - (dz / len) * LANE_OFFSET,
    z: p1.z + dz * t + (dx / len) * LANE_OFFSET,
    rotY: Math.atan2(dx, dz),
    x2: p2.x,
    z2: p2.z,
  };
}

function angleDelta(current, target) {
  let d = (target - current) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function damp(current, target, lambda, dt) {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

function dampAngle(current, target, lambda, dt) {
  return current + angleDelta(current, target) * (1 - Math.exp(-lambda * dt));
}

function startRoundaboutTurn(state, prevSegment, nextSegment) {
  const prev = parseSegmentId(prevSegment);
  const next = parseSegmentId(nextSegment);
  if (!prev || !next) return;
  if (prev.to !== RING_NODE_ID && next.from !== RING_NODE_ID) return;
  const center = NODE_WORLD[RING_NODE_ID];
  const mesh = state.mesh;
  const entryDist = Math.hypot(mesh.position.x - center.x, mesh.position.z - center.z);
  if (entryDist < 6 || entryDist > 30) return;

  const startAngle = Math.atan2(mesh.position.z - center.z, mesh.position.x - center.x);
  const nextTarget = curveSample(nextSegment, 0, LANE_OFFSET);
  if (!nextTarget) return;
  const endAngle = Math.atan2(nextTarget.pos.z - center.z, nextTarget.pos.x - center.x);
  let delta = (endAngle - startAngle) % (Math.PI * 2);
  if (delta < 0) delta += Math.PI * 2;
  if (delta < 0.08 || delta > Math.PI * 1.92) return;

  state.turn = {
    center,
    radius: Math.max(ROUNDABOUT_RADIUS, Math.min(entryDist, 16)),
    startAngle,
    delta,
    elapsed: 0,
    duration: Math.max(0.55, Math.min(2.4, (delta * ROUNDABOUT_RADIUS) / 12)),
  };
}

function sync3DVehicles(vehicles, segments) {
  const segMap = {};
  segments.forEach((s) => (segMap[s.segment_id] = s));
  const activeIds = new Set();

  vehicles.forEach((veh) => {
    activeIds.add(veh.vehicle_id);
    const seg = segMap[veh.current_segment];
    if (!seg) return;

    const sample = curveSample(veh.current_segment, veh.progress, LANE_OFFSET);
    const fallback = sample ? null : segmentFallbackPoint(seg, veh.progress);
    const targetX = sample ? sample.pos.x : fallback.x;
    const targetZ = sample ? sample.pos.z : fallback.z;
    const targetRotY = sample ? sample.heading : fallback.rotY;

    let mesh = vehicleMeshes[veh.vehicle_id];
    if (!mesh) {
      mesh = create3DVehicleMesh(veh);
      mesh.rotation.order = "YXZ";
      mesh.position.set(targetX, 0.32, targetZ);
      mesh.rotation.y = targetRotY;
      vehicleMeshes[veh.vehicle_id] = mesh;
      vehicleStates[veh.vehicle_id] = { mesh, lastSegment: veh.current_segment, turn: null };
    }

    const state = vehicleStates[veh.vehicle_id] || (vehicleStates[veh.vehicle_id] = { mesh });
    if (state.lastSegment && state.lastSegment !== veh.current_segment && !state.turn) {
      startRoundaboutTurn(state, state.lastSegment, veh.current_segment);
    }
    state.lastSegment = veh.current_segment;

    vehicleTargets[veh.vehicle_id] = {
      x: targetX,
      z: targetZ,
      rotY: targetRotY,
      status: veh.status,
      type: veh.type,
      speedKmh: veh.speed_kmh || 0,
    };
  });

  // Remove despawned vehicles, but keep a wreck that is still part of an incident.
  Object.keys(vehicleMeshes).forEach((vid) => {
    if (!activeIds.has(vid)) {
      if (vehicleMeshes[vid].userData.crashed) return;
      scene.remove(vehicleMeshes[vid]);
      delete vehicleMeshes[vid];
      delete vehicleTargets[vid];
      delete vehicleStates[vid];
    }
  });
}

function interpolateVehicles(dt) {
  const simFactor = currentSimSpeed <= 0 ? 0 : Math.min(currentSimSpeed, 4);
  const now = performance.now();
  Object.keys(vehicleMeshes).forEach((vid) => {
    const mesh = vehicleMeshes[vid];
    const target = vehicleTargets[vid];
    const state = vehicleStates[vid];
    if (!target || !state || mesh.userData.crashed) return;

    if (state.turn && simFactor > 0) {
      const turn = state.turn;
      turn.elapsed += dt * simFactor;
      const k = Math.min(1, turn.elapsed / turn.duration);
      const angle = turn.startAngle + turn.delta * k;
      const cx = turn.center.x + Math.cos(angle) * turn.radius;
      const cz = turn.center.z + Math.sin(angle) * turn.radius;
      const heading = Math.atan2(-Math.sin(angle), Math.cos(angle));
      mesh.position.x = damp(mesh.position.x, cx, 16, dt);
      mesh.position.z = damp(mesh.position.z, cz, 16, dt);
      mesh.rotation.y = dampAngle(mesh.rotation.y, heading, 10, dt);
      if (k >= 1) state.turn = null;
    } else {
      const posLambda = target.status === "WAITING_SIGNAL" ? 4.5 : 6.5;
      mesh.position.x = damp(mesh.position.x, target.x, posLambda, dt);
      mesh.position.z = damp(mesh.position.z, target.z, posLambda, dt);
      mesh.rotation.y = dampAngle(mesh.rotation.y, target.rotY, 6.5, dt);
    }

    // Subtle body roll while cornering plus a tiny suspension bob.
    const turnRate = angleDelta(mesh.rotation.y, target.rotY);
    const rollTarget = Math.max(-0.13, Math.min(0.13, -turnRate * 0.35));
    mesh.rotation.z = damp(mesh.rotation.z, rollTarget, 5, dt);
    const moving = target.speedKmh > 1 && currentSimSpeed > 0;
    mesh.position.y = 0.32 + (moving ? Math.sin(now * 0.012 + hashString(vid) * 0.001) * 0.006 : 0);

    // Color status ring clearly
    const ring = mesh.userData.statusRing;
    if (ring) {
      if (target.status === "WAITING_SIGNAL") {
        ring.visible = true;
        ring.material.color.setHex(0xfacc15);
      } else if (target.status === "AT_CAFE") {
        ring.visible = true;
        ring.material.color.setHex(0xc084fc);
      } else if (target.status === "IN_CONGESTION") {
        ring.visible = true;
        ring.material.color.setHex(0xef4444);
      } else {
        ring.visible = false;
      }
    }

    // Flash ambulance siren
    if (mesh.userData.siren) {
      const flash = Math.floor(performance.now() / 180) % 2 === 0;
      mesh.userData.siren.material.color.setHex(flash ? 0xef4444 : 0x3b82f6);
    }
  });
}

// ---------------------------------------------------------------------------
// 6b. Lightweight cannon-es physics: crash vehicles, buildings & sleeping bodies
// ---------------------------------------------------------------------------
// Normal traffic stays backend/curve driven. When an incident appears, its
// nearest car becomes a dynamic body that can bounce, spin, hit buildings and
// gradually fall asleep. Other cars are kinematic bodies so the wreck can also
// collide with moving traffic. Lite mode pauses stepping entirely.
let CANNON = null;
let physicsWorld = null;
let physicsReady = false;
let physicsLoading = false;
let physicsError = false;
let physicsUserEnabled = true;
let physicsAccumulator = 0;
const PHYSICS_STEP = 1 / 60;
const CAR_CENTER_Y = 0.62;
const CAR_HALF = { x: 1.05, y: 0.62, z: 2.05 };
const vehicleBodies = new Map();
const crashBodies = new Map();
const visualCrashes = new Map();
const physicsMaterials = {};
const crashRng = makeRng("physics:crashes:v1");

async function initPhysics() {
  if (physicsReady || physicsLoading) return;
  physicsLoading = true;
  try {
    CANNON = await import("./vendor/cannon-es.js");
    buildPhysicsWorld();
    physicsReady = true;
  } catch (err) {
    physicsError = true;
    console.warn("[RoadPulse] cannon-es unavailable; using visual crash fallback.", err);
  } finally {
    physicsLoading = false;
    updatePhysicsButton();
  }
}

function buildPhysicsWorld() {
  physicsWorld = new CANNON.World({
    gravity: new CANNON.Vec3(0, -22, 0),
    allowSleep: true,
  });
  physicsWorld.broadphase = new CANNON.SAPBroadphase(physicsWorld);
  physicsWorld.solver.iterations = 8;
  physicsWorld.defaultContactMaterial.friction = 0.42;
  physicsWorld.defaultContactMaterial.restitution = 0.08;

  physicsMaterials.ground = new CANNON.Material("ground");
  physicsMaterials.building = new CANNON.Material("building");
  physicsMaterials.car = new CANNON.Material("car");
  physicsWorld.addContactMaterial(
    new CANNON.ContactMaterial(physicsMaterials.car, physicsMaterials.ground, {
      friction: 0.58,
      restitution: 0.12,
    })
  );
  physicsWorld.addContactMaterial(
    new CANNON.ContactMaterial(physicsMaterials.car, physicsMaterials.building, {
      friction: 0.28,
      restitution: 0.28,
    })
  );
  physicsWorld.addContactMaterial(
    new CANNON.ContactMaterial(physicsMaterials.car, physicsMaterials.car, {
      friction: 0.34,
      restitution: 0.2,
    })
  );

  const groundBody = new CANNON.Body({ mass: 0, material: physicsMaterials.ground });
  groundBody.addShape(new CANNON.Plane());
  groundBody.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
  groundBody.position.set(0, 0.2, 0);
  physicsWorld.addBody(groundBody);

  buildingColliders.forEach((b) => {
    const body = new CANNON.Body({ mass: 0, material: physicsMaterials.building });
    body.addShape(new CANNON.Box(new CANNON.Vec3(b.w / 2, b.h / 2, b.d / 2)));
    body.position.set(b.x, b.h / 2, b.z);
    body.quaternion.setFromEuler(0, b.ry || 0, 0);
    physicsWorld.addBody(body);
    b.physicsBody = body;
  });
}

function ensureVehicleBody(vid, mesh) {
  const existing = vehicleBodies.get(vid);
  if (existing) return existing;
  const body = new CANNON.Body({
    mass: 0,
    type: CANNON.Body.KINEMATIC,
    material: physicsMaterials.car,
  });
  body.addShape(new CANNON.Box(new CANNON.Vec3(CAR_HALF.x, CAR_HALF.y, CAR_HALF.z)));
  body.position.set(mesh.position.x, mesh.position.y + CAR_CENTER_Y, mesh.position.z);
  body.quaternion.set(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w);
  body.allowSleep = false;
  physicsWorld.addBody(body);
  const entry = {
    body,
    lastX: mesh.position.x,
    lastZ: mesh.position.z,
    lastYaw: mesh.rotation.y,
  };
  vehicleBodies.set(vid, entry);
  return entry;
}

function removeVehicleBody(vid) {
  const entry = vehicleBodies.get(vid);
  if (!entry) return;
  physicsWorld.removeBody(entry.body);
  vehicleBodies.delete(vid);
}

function nearestVehicleMesh(pos) {
  let best = null;
  let bestDist = Infinity;
  Object.keys(vehicleMeshes).forEach((vid) => {
    const mesh = vehicleMeshes[vid];
    if (!mesh || mesh.userData.crashed) return;
    const dist = Math.hypot(mesh.position.x - pos.x, mesh.position.z - pos.z);
    if (dist < bestDist) {
      bestDist = dist;
      best = { vid, mesh };
    }
  });
  return bestDist < 75 ? best : null;
}

function nearestBuildingTo(pos) {
  let best = null;
  let bestDist = Infinity;
  buildingColliders.forEach((b) => {
    const dist = Math.hypot(b.x - pos.x, b.z - pos.z);
    if (dist < bestDist) {
      bestDist = dist;
      best = b;
    }
  });
  return best && bestDist < 60 ? { building: best, distance: bestDist } : null;
}

function triggerIncidentCrash(inc, segments) {
  if (!inc || !inc.incident_id) return;
  const id = inc.incident_id;
  if (crashBodies.has(id) || visualCrashes.has(id)) return;

  const pos = incidentWorldPosition(inc, segments);
  if (!physicsReady || !physicsEnabled || !physicsWorld) {
    triggerVisualCrash(id, pos);
    return;
  }

  const nearest = nearestVehicleMesh(pos);
  let vid;
  let mesh;
  let synthetic = false;
  if (nearest) {
    vid = nearest.vid;
    mesh = nearest.mesh;
    removeVehicleBody(vid);
  } else {
    vid = "WRECK_" + id;
    mesh = create3DVehicleMesh({ type: "CAR", vehicle_id: vid });
    mesh.rotation.order = "YXZ";
    mesh.rotation.y = crashRng() * Math.PI * 2;
    mesh.position.set(pos.x, 0.28, pos.z);
    synthetic = true;
  }

  mesh.userData.crashed = true;
  if (mesh.userData.statusRing) mesh.userData.statusRing.visible = false;

  const body = new CANNON.Body({
    mass: 420,
    material: physicsMaterials.car,
    linearDamping: 0.16,
    angularDamping: 0.32,
    allowSleep: true,
    sleepSpeedLimit: 0.22,
    sleepTimeLimit: 1.1,
  });
  body.addShape(new CANNON.Box(new CANNON.Vec3(CAR_HALF.x, CAR_HALF.y, CAR_HALF.z)));
  body.position.set(mesh.position.x, mesh.position.y + CAR_CENTER_Y, mesh.position.z);
  body.quaternion.set(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w);
  body.updateMassProperties();
  physicsWorld.addBody(body);

  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(mesh.quaternion).setY(0);
  if (forward.lengthSq() < 0.01) forward.set(0, 0, 1);
  forward.normalize();
  let dirX = forward.x;
  let dirZ = forward.z;
  const targetBuilding = nearestBuildingTo(pos);
  if (targetBuilding) {
    const dx = targetBuilding.building.x - pos.x;
    const dz = targetBuilding.building.z - pos.z;
    const len = Math.hypot(dx, dz) || 1;
    dirX = dirX * 0.4 + (dx / len) * 0.6;
    dirZ = dirZ * 0.4 + (dz / len) * 0.6;
    const normalize = Math.hypot(dirX, dirZ) || 1;
    dirX /= normalize;
    dirZ /= normalize;
  }

  const speed = (vehicleTargets[vid] ? vehicleTargets[vid].speedKmh : 38) / 3.6;
  const push = Math.max(7.5, Math.min(13, speed * 0.55 + 3));
  body.applyImpulse(
    new CANNON.Vec3(dirX * push * body.mass, body.mass * 1.7, dirZ * push * body.mass),
    new CANNON.Vec3((crashRng() - 0.5) * 1.5, 0.5, 0.85)
  );
  body.angularVelocity.set(
    (crashRng() - 0.5) * 2.4,
    (crashRng() - 0.5) * 4.8,
    (crashRng() - 0.5) * 2.0
  );

  crashBodies.set(id, {
    incidentId: id,
    vid,
    mesh,
    body,
    synthetic,
    startedAt: performance.now(),
  });
}

function triggerVisualCrash(id, pos) {
  const nearest = nearestVehicleMesh(pos);
  let mesh;
  let synthetic = false;
  if (nearest) {
    mesh = nearest.mesh;
  } else {
    mesh = create3DVehicleMesh({ type: "CAR", vehicle_id: "WRECK_" + id });
    mesh.rotation.order = "YXZ";
    mesh.position.set(pos.x, 0.28, pos.z);
    synthetic = true;
  }
  mesh.userData.crashed = true;
  if (mesh.userData.statusRing) mesh.userData.statusRing.visible = false;
  const angle = crashRng() * Math.PI * 2;
  visualCrashes.set(id, {
    mesh,
    synthetic,
    t: 0,
    baseX: mesh.position.x,
    baseY: mesh.position.y,
    baseZ: mesh.position.z,
    baseRotY: mesh.rotation.y,
    dirX: Math.cos(angle),
    dirZ: Math.sin(angle),
    spinSign: crashRng() < 0.5 ? -1 : 1,
  });
}

function updateVisualCrashes(dt) {
  visualCrashes.forEach((rec) => {
    rec.t += dt;
    const k = Math.min(1, rec.t / 2.2);
    const ease = 1 - Math.pow(1 - k, 3);
    rec.mesh.position.x = rec.baseX + rec.dirX * 5.5 * ease;
    rec.mesh.position.z = rec.baseZ + rec.dirZ * 5.5 * ease;
    rec.mesh.position.y = rec.baseY + Math.sin(k * Math.PI) * 0.65;
    rec.mesh.rotation.y = rec.baseRotY + Math.sin(k * Math.PI) * 1.5 * rec.spinSign;
    rec.mesh.rotation.z = Math.sin(k * Math.PI) * 0.38 * rec.spinSign;
  });
}

function cleanupCrash(id) {
  const physical = crashBodies.get(id);
  if (physical) {
    if (physicsWorld) physicsWorld.removeBody(physical.body);
    crashBodies.delete(id);
    physical.mesh.userData.crashed = false;
    if (physical.synthetic) {
      scene.remove(physical.mesh);
    } else {
      physical.mesh.rotation.order = "YXZ";
      const euler = new THREE.Euler().setFromQuaternion(physical.mesh.quaternion, "YXZ");
      physical.mesh.rotation.set(0, euler.y, 0);
      physical.mesh.position.y = 0.32;
    }
  }
  const visual = visualCrashes.get(id);
  if (visual) {
    visualCrashes.delete(id);
    visual.mesh.userData.crashed = false;
    if (visual.synthetic) {
      scene.remove(visual.mesh);
    } else {
      visual.mesh.rotation.set(0, visual.mesh.rotation.y, 0);
      visual.mesh.position.y = 0.32;
    }
  }
}

function syncIncidentCrashes(incidents, segments) {
  const active = new Set((incidents || []).map((inc) => inc.incident_id));
  active.forEach((id) => {
    if (!lastIncidentIds.has(id)) {
      const incident = (incidents || []).find((inc) => inc.incident_id === id);
      triggerIncidentCrash(incident, segments);
    }
  });
  Array.from(crashBodies.keys()).forEach((id) => {
    if (!active.has(id)) cleanupCrash(id);
  });
  Array.from(visualCrashes.keys()).forEach((id) => {
    if (!active.has(id)) cleanupCrash(id);
  });
  lastIncidentIds = active;
}

function syncCrashMeshes() {
  const offset = new THREE.Vector3();
  crashBodies.forEach((rec) => {
    const q = rec.body.quaternion;
    rec.mesh.quaternion.set(q.x, q.y, q.z, q.w);
    offset.set(0, CAR_CENTER_Y, 0).applyQuaternion(rec.mesh.quaternion);
    rec.mesh.position.set(
      rec.body.position.x - offset.x,
      rec.body.position.y - offset.y,
      rec.body.position.z - offset.z
    );
  });
}

function stepPhysics(dt) {
  updateVisualCrashes(dt);
  if (!physicsReady || !physicsEnabled || !physicsWorld) return;
  if (crashBodies.size === 0) return;

  // Keep a kinematic collider on every live traffic car so wrecks can hit them.
  Object.keys(vehicleMeshes).forEach((vid) => {
    const mesh = vehicleMeshes[vid];
    if (mesh.userData.crashed) {
      removeVehicleBody(vid);
      return;
    }
    const entry = ensureVehicleBody(vid, mesh);
    const body = entry.body;
    body.position.set(mesh.position.x, mesh.position.y + CAR_CENTER_Y, mesh.position.z);
    body.quaternion.set(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w);
    if (dt > 0.0001) {
      body.velocity.set(
        (mesh.position.x - entry.lastX) / dt,
        0,
        (mesh.position.z - entry.lastZ) / dt
      );
      body.angularVelocity.set(0, angleDelta(entry.lastYaw, mesh.rotation.y) / dt, 0);
    }
    entry.lastX = mesh.position.x;
    entry.lastZ = mesh.position.z;
    entry.lastYaw = mesh.rotation.y;
  });

  if (crashBodies.size === 0) return;
  let needsStep = false;
  crashBodies.forEach((rec) => {
    if (rec.body.sleepState !== CANNON.Body.SLEEPING) {
      needsStep = true;
      return;
    }
    // Wake a sleeping wreck if live traffic approaches so cars cannot pass through it.
    const nearTraffic = Object.values(vehicleMeshes).some((mesh) => {
      if (mesh.userData.crashed) return false;
      return Math.hypot(mesh.position.x - rec.body.position.x, mesh.position.z - rec.body.position.z) < 14;
    });
    if (nearTraffic) {
      rec.body.wakeUp();
      needsStep = true;
    }
  });
  if (!needsStep) {
    syncCrashMeshes();
    return;
  }

  physicsAccumulator = Math.min(physicsAccumulator + Math.min(dt, 0.05), 0.15);
  let steps = 0;
  while (physicsAccumulator >= PHYSICS_STEP && steps < 3) {
    physicsWorld.step(PHYSICS_STEP);
    physicsAccumulator -= PHYSICS_STEP;
    steps++;
  }
  syncCrashMeshes();
}

function updatePhysicsButton() {
  const btn = document.getElementById("btn-physics");
  if (!btn) return;
  if (physicsError) {
    btn.textContent = "⚠ Physics N/A";
    btn.classList.remove("active");
    btn.title = "cannon-es could not be loaded";
    return;
  }
  const effective = physicsUserEnabled && qualityMode === "high";
  btn.classList.toggle("active", effective);
  btn.textContent = effective
    ? "🧪 Physics On"
    : physicsUserEnabled && qualityMode === "lite"
    ? "🧪 Physics: Lite"
    : "🧪 Physics Off";
  btn.title = qualityMode === "lite" ? "Physics pauses in Lite mode" : "Toggle incident physics";
}

function togglePhysics() {
  if (physicsError) return;
  physicsUserEnabled = !physicsUserEnabled;
  physicsEnabled = physicsUserEnabled && qualityMode === "high";
  try {
    localStorage.setItem("roadpulse-physics", physicsUserEnabled ? "on" : "off");
  } catch (e) {
    /* storage can be disabled in private windows */
  }
  updatePhysicsButton();
}

// ---------------------------------------------------------------------------
// 7. Road Congestion Overlays, Incident Hazard Cones & AI Detour Ribbon
// ---------------------------------------------------------------------------
const dynamicOverlaysGroup = new THREE.Group();
scene.add(dynamicOverlaysGroup);

let lastOverlayKey = "";
let lastIncidentIds = new Set();

function incidentWorldPosition(inc, segments) {
  const seg = (segments || []).find((s) => s.segment_id === inc.segment_id);
  if (seg) {
    const p1 = toWorldPos(seg.coordinates[0][1], seg.coordinates[0][0]);
    const p2 = toWorldPos(seg.coordinates[1][1], seg.coordinates[1][0]);
    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const len2 = dx * dx + dz * dz || 1;
    const incPos = toWorldPos(inc.lon, inc.lat);
    const t = THREE.MathUtils.clamp(((incPos.x - p1.x) * dx + (incPos.z - p1.z) * dz) / len2, 0, 1);
    const sample = curveSample(seg.segment_id, t, 0);
    if (sample) return { x: sample.pos.x, z: sample.pos.z };
  }
  const p = toWorldPos(inc.lon, inc.lat);
  return { x: p.x, z: p.z };
}

function renderRoadOverlaysAndIncidents(segments, incidents, detourPlans) {
  const key = JSON.stringify({
    segs: (segments || []).map((s) => [s.segment_id, s.congestion_level]),
    inc: (incidents || []).map((i) => [i.incident_id, i.lat, i.lon]),
    det: (detourPlans || []).map((p) => p.detour_coordinates || []),
  });
  if (key === lastOverlayKey) return;
  lastOverlayKey = key;

  while (dynamicOverlaysGroup.children.length > 0) {
    const child = dynamicOverlaysGroup.children[0];
    dynamicOverlaysGroup.remove(child);
    if (child.geometry) child.geometry.dispose();
    if (child.material && !child.material.userData.shared) child.material.dispose();
  }

  // Highlight congested/blocked lanes with curved glowing ribbons.
  segments.forEach((seg) => {
    if (seg.congestion_level === "LOW") return;
    const curve = getDirectedCurve(seg.segment_id);
    if (!curve) return;
    const color =
      seg.congestion_level === "CRITICAL"
        ? 0xef4444
        : seg.congestion_level === "HIGH"
        ? 0xf97316
        : 0xf59e0b;
    const geo = makeRibbonGeometry(curve, 3.1, 0.34, 36, LANE_OFFSET, 0.03, 0.97);
    const strip = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.42, depthWrite: false })
    );
    dynamicOverlaysGroup.add(strip);
  });

  // Render 3D Accident Scene (Crashed Car + Hazard Cones + Red Beacon)
  (incidents || []).forEach((inc) => {
    const pos = incidentWorldPosition(inc, segments);

    const beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(2.2, 2.2, 0.4, 16),
      new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.7 })
    );
    beacon.position.set(pos.x, 0.4, pos.z);
    dynamicOverlaysGroup.add(beacon);

    // Orange Traffic Cones
    [
      [-1.5, -2],
      [1.5, -2],
      [-1.5, 2],
      [1.5, 2],
    ].forEach(([ox, oz]) => {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(0.45, 1.3, 8),
        new THREE.MeshStandardMaterial({ color: 0xf97316 })
      );
      cone.position.set(pos.x + ox, 0.9, pos.z + oz);
      dynamicOverlaysGroup.add(cone);
    });
  });

  // Render Glowing Cyan AI Detour Corridor
  (detourPlans || []).forEach((plan) => {
    const coords = plan.detour_coordinates || [];
    for (let i = 0; i < coords.length - 1; i++) {
      const p1 = toWorldPos(coords[i][1], coords[i][0]);
      const p2 = toWorldPos(coords[i + 1][1], coords[i + 1][0]);
      const dx = p2.x - p1.x;
      const dz = p2.z - p1.z;
      const len = Math.sqrt(dx * dx + dz * dz) || 1;

      const ribbon = new THREE.Mesh(
        new THREE.BoxGeometry(2.2, 0.35, len),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
      );
      ribbon.position.set((p1.x + p2.x) / 2, 0.45, (p1.z + p2.z) / 2);
      ribbon.rotation.y = Math.atan2(dx, dz);
      dynamicOverlaysGroup.add(ribbon);
    }
  });

  // Spawn/cleanup physics wrecks when the incident set changes.
  syncIncidentCrashes(incidents, segments);
}

// ---------------------------------------------------------------------------
// 8. 3D Floating Zone Labels & Dynamic Day/Night Atmosphere
// ---------------------------------------------------------------------------
const nodeHudList = [];
let nodesInitialized = false;
let labelsVisible = true;

function initNodeLabels(nodes) {
  if (nodesInitialized || !nodes) return;
  const icons = {
    RESIDENTIAL: "ðŸ ",
    CAFE: "â˜•",
    OFFICE: "ðŸ¢",
    COMMERCIAL: "ðŸ›ï¸",
    INTERSECTION: "ðŸ’ ",
  };
  nodes.forEach((n) => {
    const pos = nodeWorldPos(n.id, n.lat, n.lon);
    const el = document.createElement("div");
    el.className = "world-label";
    el.textContent = `${icons[n.type] || "ðŸ“"} ${n.name}`;
    labelsOverlay.appendChild(el);
    const baseY = n.type === "OFFICE" ? 30 : 14;
    nodeHudList.push({
      el,
      x: pos.x,
      y: nodeLabelHeights[n.id] || baseY,
      z: pos.z,
    });
  });
  nodesInitialized = true;
}

function updateProjectedLabels() {
  labelsOverlay.style.display = labelsVisible ? "block" : "none";
  if (!labelsVisible) return;

  const w = container.clientWidth;
  const h = container.clientHeight;
  const vec = new THREE.Vector3();

  nodeHudList.forEach((item) => {
    vec.set(item.x, item.y, item.z).project(camera);
    if (vec.z > 1) {
      item.el.style.display = "none";
    } else {
      item.el.style.display = "block";
      item.el.style.left = `${(vec.x * 0.5 + 0.5) * w}px`;
      item.el.style.top = `${(-vec.y * 0.5 + 0.5) * h}px`;
    }
  });

  Object.keys(signalMeshes).forEach((sid) => {
    const entry = signalMeshes[sid];
    const hud = signalHudElements[sid];
    if (!entry || !hud) return;
    vec.set(entry.pos.x, 9.2, entry.pos.z).project(camera);
    if (vec.z > 1) {
      hud.style.display = "none";
    } else {
      hud.style.display = "block";
      hud.style.left = `${(vec.x * 0.5 + 0.5) * w}px`;
      hud.style.top = `${(-vec.y * 0.5 + 0.5) * h}px`;
    }
  });
}

function updateAtmosphereByTime(timeStr) {
  const hour = parseInt((timeStr || "07:00").split(":")[0], 10);
  const target = atmosphereTargets;

  if (hour >= 5 && hour < 8) {
    target.skyTop.setHex(0x60a5fa);
    target.skyBottom.setHex(0xfde68a);
    target.sun = 0.82;
    target.hemi = 0.68;
    target.windows = 0.38;
    target.night = 0.28;
  } else if (hour >= 8 && hour < 16) {
    target.skyTop.setHex(0x3b82f6);
    target.skyBottom.setHex(0xbfe3ff);
    target.sun = 1.15;
    target.hemi = 0.8;
    target.windows = 0.05;
    target.night = 0;
  } else if (hour >= 16 && hour < 19) {
    target.skyTop.setHex(0xf97316);
    target.skyBottom.setHex(0xfde68a);
    target.sun = 0.72;
    target.hemi = 0.58;
    target.windows = 0.7;
    target.night = 0.22;
  } else {
    target.skyTop.setHex(0x020617);
    target.skyBottom.setHex(0x0f172a);
    target.sun = 0.16;
    target.hemi = 0.3;
    target.windows = 1.35;
    target.night = 1;
  }
}

function updateAtmosphere(dt) {
  if (!skyUniforms || !starsMaterial) return;
  const k = 1 - Math.exp(-1.6 * dt);
  skyUniforms.topColor.value.lerp(atmosphereTargets.skyTop, k);
  skyUniforms.bottomColor.value.lerp(atmosphereTargets.skyBottom, k);
  scene.background.copy(skyUniforms.bottomColor.value);
  scene.fog.color.copy(skyUniforms.bottomColor.value);
  scene.fog.density = 0.0019 + currentNightFactor * 0.0012;
  sunLight.intensity = damp(sunLight.intensity, atmosphereTargets.sun, 1.8, dt);
  hemiLight.intensity = damp(hemiLight.intensity, atmosphereTargets.hemi, 1.8, dt);
  buildingWindowsMat.emissiveIntensity = damp(
    buildingWindowsMat.emissiveIntensity,
    atmosphereTargets.windows,
    1.6,
    dt
  );
  currentNightFactor = damp(currentNightFactor, atmosphereTargets.night, 1.3, dt);
  starsMaterial.opacity = currentNightFactor * 0.95;
  if (streetLightGlowMaterial) {
    streetLightGlowMaterial.opacity = currentNightFactor * 0.5;
  }
  if (skyDome) skyDome.position.copy(camera.position);
  if (starField) starField.position.copy(camera.position);
}

// ---------------------------------------------------------------------------
// 9. Camera Presets, Auto-Orbit & Click-to-Follow Entity
// ---------------------------------------------------------------------------
let autoOrbit = false;
let currentSimSpeed = 1.0;
let latestSignals = [];
let latestIncidents = [];

function setCameraPreset(preset) {
  autoOrbit = false;
  followedEntity = null;
  document.getElementById("btn-cam-orbit").classList.remove("active");
  ["overview", "cafe", "square", "hospital"].forEach((p) => {
    const btn = document.getElementById(`btn-cam-${p}`);
    if (btn) btn.classList.toggle("active", p === preset);
  });

  if (preset === "overview") {
    camera.position.set(0, 115, 145);
    controls.target.set(0, 0, 0);
  } else if (preset === "cafe") {
    // Street-level close-up right in front of Artisan Morning Cafe!
    camera.position.set(-16, 16, -54);
    controls.target.set(-15, 2, -83);
  } else if (preset === "square") {
    camera.position.set(26, 28, 30);
    controls.target.set(0, 1, 0);
  } else if (preset === "hospital") {
    camera.position.set(42, 26, 28);
    controls.target.set(72, 2, -6);
  }
}

function toggleOrbit() {
  autoOrbit = !autoOrbit;
  document.getElementById("btn-cam-orbit").classList.toggle("active", autoOrbit);
}

function toggleLabels() {
  labelsVisible = !labelsVisible;
  document.getElementById("btn-labels").classList.toggle("active", labelsVisible);
}

// Click any 3D Car or Pedestrian to follow them through the city
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();

renderer.domElement.addEventListener("dblclick", (event) => {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);

  const targets = [
    ...Object.values(vehicleMeshes),
    ...(pedestrianMeshes ? Object.values(pedestrianMeshes) : []),
  ];
  const hits = raycaster.intersectObjects(targets, true);
  if (hits.length > 0) {
    const hit = hits[0];
    if (hit.object.userData.isPedestrianMesh && hit.instanceId !== undefined) {
      const ped = pedestrians[hit.instanceId];
      followedEntity = ped ? ped.proxy : null;
      autoOrbit = false;
      return;
    }
    let obj = hit.object;
    while (obj.parent && obj.parent !== scene) {
      obj = obj.parent;
    }
    followedEntity = obj;
    autoOrbit = false;
  } else {
    followedEntity = null;
  }
});

// ---------------------------------------------------------------------------
// 10. Sidebar & Backend Gateway Sync
// ---------------------------------------------------------------------------
function updateSidebar(data) {
  const city = data.city;
  const traffic = data.traffic_analysis;
  const incidentData = data.incident_analysis;

  currentSimSpeed = city.speed_multiplier;
  latestSignals = city.signals || [];
  latestIncidents = city.incidents || [];

  document.getElementById("virtual-clock").textContent = city.virtual_time;
  document.getElementById("day-period-badge").textContent = city.day_period.replace("_", " ");
  document.getElementById("autopilot-toggle").checked = data.auto_pilot_enabled;
  updateAtmosphereByTime(city.virtual_time);

  document.querySelectorAll(".btn-chip[data-speed]").forEach((btn) => {
    btn.classList.toggle("active", parseFloat(btn.dataset.speed) === city.speed_multiplier);
  });

  const mobility = traffic ? traffic.mobility_index_percent : 100;
  const mobEl = document.getElementById("kpi-mobility");
  mobEl.textContent = `${mobility}%`;
  mobEl.className = "kpi-value " + (mobility >= 75 ? "good" : mobility >= 50 ? "warn" : "bad");

  document.getElementById("kpi-vehicles").textContent = `${city.metrics.active_vehicles} / ${pedestrians.length}`;
  document.getElementById("kpi-speed").textContent = `${city.metrics.average_speed_kmh} km/h`;

  const incCount = city.metrics.active_incidents;
  const incEl = document.getElementById("kpi-incidents");
  incEl.textContent = incCount;
  incEl.className = "kpi-value " + (incCount > 0 ? "bad" : "good");

  const svcListEl = document.getElementById("consul-services-list");
  if (data.services_health && data.services_health.length > 0) {
    svcListEl.innerHTML = data.services_health
      .map((s) => {
        const isPassing = s.status === "passing";
        return `
          <div class="svc-pill ${isPassing ? "passing" : "critical"}">
            <span>${isPassing ? "â—" : "âœ–"}</span>
            <span>${s.service_name}</span>
          </div>
        `;
      })
      .join("");
  }

  const incFeedEl = document.getElementById("incidents-feed");
  const alerts = incidentData ? incidentData.alerts : [];
  if (alerts.length === 0) {
    incFeedEl.innerHTML = `<div class="empty-msg">All corridors clear. No active incidents.</div>`;
  } else {
    incFeedEl.innerHTML = alerts
      .map((a) => {
        const isEmerg = a.category === "EMERGENCY_VEHICLE";
        const clearBtn =
          a.category === "CONFIRMED_INCIDENT"
            ? `<button class="btn-mini" onclick="clearIncident('${a.alert_id}')">Resolve</button>`
            : "";
        return `
          <div class="feed-item ${isEmerg ? "emergency" : "incident"}">
            <div class="feed-item-header">
              <span>${isEmerg ? "ðŸš‘" : "ðŸš¨"} ${a.title}</span>
              ${clearBtn}
            </div>
            <p>${a.description}</p>
          </div>
        `;
      })
      .join("");
  }

  const sigFeedEl = document.getElementById("signals-feed");
  const recs = traffic ? traffic.signal_recommendations : [];
  const logs = city.ai_actions_log || [];

  let combinedHtml = "";
  recs.forEach((r) => {
    combinedHtml += `
      <div class="feed-item signal">
        <div class="feed-item-header">
          <span>âš¡ ${r.intersection_name}</span>
          <span>+${r.extra_green_seconds}s ${r.direction}</span>
        </div>
        <p>${r.reason}</p>
      </div>
    `;
  });

  logs.slice(0, 5).forEach((l) => {
    combinedHtml += `
      <div class="feed-item">
        <div class="feed-item-header">
          <span>âœ… [${l.time}] Signal ${l.intersection_id}</span>
          <span>+${l.extra_seconds}s ${l.direction}</span>
        </div>
        <p>${l.reason}</p>
      </div>
    `;
  });

  sigFeedEl.innerHTML =
    combinedHtml || `<div class="empty-msg">Traffic signals balanced. Monitoring queues...</div>`;
}

async function fetchDashboardState() {
  try {
    const res = await fetch(`${GATEWAY_URL}/api/dashboard`);
    if (!res.ok) return;
    const data = await res.json();

    initNodeLabels(data.city.nodes);
    update3DSignals(data.city.signals);
    sync3DVehicles(data.city.vehicles, data.city.segments);
    renderRoadOverlaysAndIncidents(
      data.city.segments,
      data.city.incidents,
      data.incident_analysis ? data.incident_analysis.detour_plans : []
    );
    updateSidebar(data);
  } catch (err) {
    console.warn("Waiting for RoadPulse Gateway...", err);
  }
}

// Control Actions
async function setSpeed(multiplier) {
  await fetch(`${GATEWAY_URL}/api/control/speed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ multiplier }),
  });
  fetchDashboardState();
}

async function jumpTime(hour, minute) {
  await fetch(`${GATEWAY_URL}/api/control/time`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hour, minute }),
  });
  fetchDashboardState();
}

async function toggleAutoPilot(enabled) {
  await fetch(`${GATEWAY_URL}/api/control/autopilot`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
}

async function injectRandomIncident() {
  await fetch(`${GATEWAY_URL}/api/control/incident`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ incident_type: "ACCIDENT", severity: "HIGH" }),
  });
  fetchDashboardState();
}

async function clearIncident(incidentId) {
  await fetch(`${GATEWAY_URL}/api/control/incident/${incidentId}`, {
    method: "DELETE",
  });
  fetchDashboardState();
}

async function clearAllIncidents() {
  for (const inc of latestIncidents) {
    await fetch(`${GATEWAY_URL}/api/control/incident/${inc.incident_id}`, {
      method: "DELETE",
    });
  }
  fetchDashboardState();
}

async function dispatchAmbulance() {
  await fetch(`${GATEWAY_URL}/api/control/emergency`, {
    method: "POST",
  });
  fetchDashboardState();
}

// ---------------------------------------------------------------------------
// 11. Main 60 FPS Render Loop & Resize Handling
// ---------------------------------------------------------------------------
buildStaticCityEnvironment();
initPedestrians();
initQualityMode();
initPhysics();

let lastFrameTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min((now - lastFrameTime) / 1000, 0.1);
  lastFrameTime = now;

  updatePedestrians(dt, currentSimSpeed);
  interpolateVehicles(dt);
  stepPhysics(dt);
  updateAtmosphere(dt);

  if (autoOrbit) {
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.2;
  } else {
    controls.autoRotate = false;
  }

  if (followedEntity) {
    controls.target.lerp(followedEntity.position, 0.12);
  }

  controls.update();
  updateProjectedLabels();
  renderer.render(scene, camera);
}

window.addEventListener("resize", () => {
  camera.aspect = container.clientWidth / container.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(container.clientWidth, container.clientHeight);
});

requestAnimationFrame(animate);
setInterval(fetchDashboardState, 500);
fetchDashboardState();
