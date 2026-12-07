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

// Grid coordinates: columns x = [-78, 0, 78], rows z = [-77, 0, 77]
const COLS_X = [-78, 0, 78];
const ROWS_Z = [-77, 0, 77];

// ---------------------------------------------------------------------------
// 3. Build Ground, Asphalt Roads, Lane Markings, Crosswalks, Trees & Buildings
// ---------------------------------------------------------------------------
const streetLights = [];
const buildingWindowsMat = new THREE.MeshStandardMaterial({
  color: 0xbae6fd,
  emissive: 0xfef08a,
  emissiveIntensity: 0.15,
  roughness: 0.2,
});

function buildStaticCityEnvironment() {
  // Lush Green Ground Plane
  const groundGeo = new THREE.PlaneGeometry(520, 520);
  const groundMat = new THREE.MeshStandardMaterial({ color: 0x4d7c47, roughness: 0.9 });
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // Sidewalk Concrete Base under Road Network
  const sidewalkMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.85 });
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x272b33, roughness: 0.75 });
  const dashMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
  const yellowMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });

  // Horizontal (East-West) & Vertical (North-South) Roads + Sidewalks
  ROWS_Z.forEach((z) => {
    const sw = new THREE.Mesh(new THREE.BoxGeometry(196, 0.22, 18.5), sidewalkMat);
    sw.position.set(0, 0.11, z);
    sw.receiveShadow = true;
    scene.add(sw);

    const road = new THREE.Mesh(new THREE.BoxGeometry(190, 0.28, 11.5), roadMat);
    road.position.set(0, 0.14, z);
    road.receiveShadow = true;
    scene.add(road);

    // Center dashed lane dividers
    for (let x = -88; x <= 88; x += 6) {
      if (COLS_X.some((cx) => Math.abs(x - cx) < 7.5)) continue;
      const dash = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.28), dashMat);
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(x, 0.3, z);
      scene.add(dash);
    }
  });

  COLS_X.forEach((x) => {
    const sw = new THREE.Mesh(new THREE.BoxGeometry(18.5, 0.22, 196), sidewalkMat);
    sw.position.set(x, 0.11, 0);
    sw.receiveShadow = true;
    scene.add(sw);

    const road = new THREE.Mesh(new THREE.BoxGeometry(11.5, 0.28, 190), roadMat);
    road.position.set(x, 0.14, 0);
    road.receiveShadow = true;
    scene.add(road);

    for (let z = -88; z <= 88; z += 6) {
      if (ROWS_Z.some((rz) => Math.abs(z - rz) < 7.5)) continue;
      const dash = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 2.8), dashMat);
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(x, 0.3, z);
      scene.add(dash);
    }
  });

  // Zebra Crosswalks at every Intersection
  COLS_X.forEach((cx) => {
    ROWS_Z.forEach((rz) => {
      // North & South crosswalks across vertical road
      [-7.5, 7.5].forEach((dz) => {
        for (let sx = -4.2; sx <= 4.2; sx += 1.4) {
          const stripe = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 2.2), dashMat);
          stripe.rotation.x = -Math.PI / 2;
          stripe.position.set(cx + sx, 0.31, rz + dz);
          scene.add(stripe);
        }
      });
      // East & West crosswalks across horizontal road
      [-7.5, 7.5].forEach((dx) => {
        for (let sz = -4.2; sz <= 4.2; sz += 1.4) {
          const stripe = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 0.7), dashMat);
          stripe.rotation.x = -Math.PI / 2;
          stripe.position.set(cx + dx, 0.31, rz + sz);
          scene.add(stripe);
        }
      });
    });
  });

  // Build Architectural Landmarks at the 9 District Nodes
  buildDistrictLandmarks();

  // Add Trees & Streetlights along the Avenues
  buildTreesAndStreetlights();
}

function createBuilding(x, z, w, h, d, wallColor, roofColor, addWindows = true) {
  const group = new THREE.Group();
  group.position.set(x, 0, z);

  const body = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshStandardMaterial({ color: wallColor, roughness: 0.65 })
  );
  body.position.y = h / 2;
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);

  const roof = new THREE.Mesh(
    new THREE.BoxGeometry(w + 0.6, 0.8, d + 0.6),
    new THREE.MeshStandardMaterial({ color: roofColor, roughness: 0.8 })
  );
  roof.position.y = h + 0.4;
  roof.castShadow = true;
  group.add(roof);

  if (addWindows && h >= 8) {
    const floors = Math.floor(h / 4.2);
    for (let f = 1; f < floors; f++) {
      const winBand = new THREE.Mesh(
        new THREE.BoxGeometry(w + 0.15, 1.3, d + 0.15),
        buildingWindowsMat
      );
      winBand.position.y = f * 4.2;
      group.add(winBand);
    }
  }

  scene.add(group);
  return group;
}

function buildDistrictLandmarks() {
  // N1 (-78, -77): North-West Residences (Apartment Complex)
  createBuilding(-95, -94, 18, 22, 16, 0xe2e8f0, 0x475569);
  createBuilding(-60, -94, 16, 18, 15, 0xf1f5f9, 0x64748b);

  // N2 (0, -77): Artisan Morning Cafe (Cozy Cafe + Striped Awning + Outdoor Patio Tables!)
  createBuilding(-18, -93, 18, 9, 14, 0xfef3c7, 0x92400e, false);
  const awning = new THREE.Mesh(
    new THREE.BoxGeometry(16, 0.5, 4.5),
    new THREE.MeshStandardMaterial({ color: 0xd97706 })
  );
  awning.position.set(-18, 4.5, -84.5);
  scene.add(awning);

  // Cafe Outdoor Umbrella Tables on Sidewalk
  [-22, -17, -12].forEach((tx) => {
    const table = new THREE.Mesh(
      new THREE.CylinderGeometry(1.1, 1.1, 0.2, 12),
      new THREE.MeshStandardMaterial({ color: 0xffffff })
    );
    table.position.set(tx, 1.2, -83.5);
    scene.add(table);

    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.1, 0.1, 3.2, 8),
      new THREE.MeshStandardMaterial({ color: 0x334155 })
    );
    pole.position.set(tx, 1.6, -83.5);
    scene.add(pole);

    const umbrella = new THREE.Mesh(
      new THREE.ConeGeometry(2.0, 1.1, 12),
      new THREE.MeshStandardMaterial({ color: 0xef4444 })
    );
    umbrella.position.set(tx, 3.4, -83.5);
    scene.add(umbrella);
  });

  // N3 (78, -77): North-East Tech Hub (Modern Glass Towers)
  createBuilding(60, -95, 18, 36, 18, 0x1d4ed8, 0x1e3a8a);
  createBuilding(96, -94, 16, 28, 16, 0x2563eb, 0x1e40af);

  // N4 (-78, 0): West Garden Homes
  createBuilding(-96, -18, 16, 15, 16, 0xfde68a, 0xb45309);
  createBuilding(-96, 18, 16, 17, 16, 0xfed7aa, 0x9a3412);

  // N5 (0, 0): Central Republic Square Monument Plaza (on NW corner of Central Square)
  const plazaBase = new THREE.Mesh(
    new THREE.CylinderGeometry(8, 9, 0.6, 24),
    new THREE.MeshStandardMaterial({ color: 0x94a3b8 })
  );
  plazaBase.position.set(-18, 0.3, -18);
  scene.add(plazaBase);

  const obelisk = new THREE.Mesh(
    new THREE.BoxGeometry(2.4, 14, 2.4),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc })
  );
  obelisk.position.set(-18, 7.5, -18);
  obelisk.castShadow = true;
  scene.add(obelisk);

  // N6 (78, 0): University & General Hospital (Medical Complex + Red Cross)
  createBuilding(60, -19, 20, 24, 18, 0xf8fafc, 0x0284c7);
  const crossH = new THREE.Mesh(
    new THREE.BoxGeometry(4.5, 1.4, 0.4),
    new THREE.MeshBasicMaterial({ color: 0xef4444 })
  );
  crossH.position.set(60, 19, -9.8);
  scene.add(crossH);
  const crossV = new THREE.Mesh(
    new THREE.BoxGeometry(1.4, 4.5, 0.4),
    new THREE.MeshBasicMaterial({ color: 0xef4444 })
  );
  crossV.position.set(60, 19, -9.8);
  scene.add(crossV);

  // N7 (-78, 77): South Suburb Villas
  createBuilding(-95, 95, 16, 12, 16, 0xd1fae5, 0x065f46);
  createBuilding(-60, 95, 16, 14, 16, 0xe0f2fe, 0x075985);

  // N8 (0, 77): Downtown Mall & Plaza
  createBuilding(-20, 95, 24, 16, 18, 0xc084fc, 0x6b21a8);
  createBuilding(20, 95, 18, 14, 16, 0xf472b6, 0x9d174d);

  // N9 (78, 77): Financial Tower District
  createBuilding(60, 95, 18, 42, 18, 0x0f172a, 0x38bdf8);
  createBuilding(96, 95, 18, 34, 18, 0x1e293b, 0x0ea5e9);

  // Mid-block filler neighborhood houses so the city feels dense & alive
  const fillerCoords = [
    [-38, -55], [-38, -24], [38, -55], [38, -24],
    [-38, 24], [-38, 55], [38, 24], [38, 55],
  ];
  fillerCoords.forEach(([bx, bz], i) => {
    createBuilding(bx, bz, 15, 11 + (i % 3) * 4, 14, 0xdbeafe, 0x334155);
  });
}

function buildTreesAndStreetlights() {
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x78350f });
  const leavesMat = new THREE.MeshStandardMaterial({ color: 0x15803d });
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155 });

  const treeSpots = [
    [-55, -67], [-25, -67], [25, -67], [55, -67],
    [-55, -10], [-28, -10], [25, -10], [55, -10],
    [-55, 67], [-25, 67], [25, 67], [55, 67],
    [-67, -50], [-67, 50], [67, -50], [67, 50],
  ];

  treeSpots.forEach(([tx, tz], idx) => {
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.5, 2.6, 8), trunkMat);
    trunk.position.set(tx, 1.3, tz);
    trunk.castShadow = true;
    scene.add(trunk);

    const crown = new THREE.Mesh(new THREE.SphereGeometry(2.3, 10, 10), leavesMat);
    crown.position.set(tx, 4.0, tz);
    crown.castShadow = true;
    scene.add(crown);

    // Every second spot also gets a streetlight pole
    if (idx % 2 === 0) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.2, 7.5, 8), poleMat);
      pole.position.set(tx + 3.5, 3.75, tz);
      scene.add(pole);

      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.45, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xfef08a })
      );
      bulb.position.set(tx + 3.5, 7.6, tz);
      scene.add(bulb);
      streetLights.push(bulb);
    }
  });
}

// ---------------------------------------------------------------------------
// 4. 3D Traffic Lights at Intersections (N2, N5, N6, N8)
// ---------------------------------------------------------------------------
const signalMeshes = {};
const signalHudElements = {};

function create3DTrafficSignal(sig) {
  const pos = toWorldPos(sig.lon, sig.lat);
  const group = new THREE.Group();
  group.position.set(pos.x, 0, pos.z);

  const poleMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.6, roughness: 0.3 });

  // Place two signal poles on opposite corners of the intersection
  [
    { dx: 6.8, dz: 6.8, axis: "NS" },
    { dx: -6.8, dz: -6.8, axis: "EW" },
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

function create3DPedestrianMesh(isCafePatron = false) {
  const group = new THREE.Group();
  const shirtColor = SHIRT_COLORS[Math.floor(Math.random() * SHIRT_COLORS.length)];
  const pantsColor = PANTS_COLORS[Math.floor(Math.random() * PANTS_COLORS.length)];
  const skinColor = SKIN_TONES[Math.floor(Math.random() * SKIN_TONES.length)];

  const skinMat = new THREE.MeshStandardMaterial({ color: skinColor });
  const shirtMat = new THREE.MeshStandardMaterial({ color: shirtColor });
  const pantsMat = new THREE.MeshStandardMaterial({ color: pantsColor });

  // Head
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.32, 10, 10), skinMat);
  head.position.y = 2.05;
  head.castShadow = true;
  group.add(head);

  // Torso
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.78, 0.34), shirtMat);
  torso.position.y = 1.35;
  torso.castShadow = true;
  group.add(torso);

  // Left & Right Legs (pivoted at hip for walking animation)
  const leftLeg = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.85, 0.24), pantsMat);
  leftLeg.position.set(-0.17, 0.5, 0);
  leftLeg.castShadow = true;
  group.add(leftLeg);

  const rightLeg = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.85, 0.24), pantsMat);
  rightLeg.position.set(0.17, 0.5, 0);
  rightLeg.castShadow = true;
  group.add(rightLeg);

  // Left & Right Arms
  const leftArm = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.72, 0.2), shirtMat);
  leftArm.position.set(-0.43, 1.32, 0);
  group.add(leftArm);

  const rightArm = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.72, 0.2), shirtMat);
  rightArm.position.set(0.43, 1.32, 0);
  group.add(rightArm);

  group.userData = { leftLeg, rightLeg, leftArm, rightArm, isCafePatron };
  scene.add(group);
  return group;
}

function initPedestrians() {
  // 1. Spawn 38 walking citizens on sidewalks across all avenues
  const sidewalkTracks = [
    // Horizontal sidewalks (z = row ± 7.6)
    { axis: "X", fixed: -84.6, dir: 1 },
    { axis: "X", fixed: -69.4, dir: -1 },
    { axis: "X", fixed: -7.6, dir: 1 },
    { axis: "X", fixed: 7.6, dir: -1 },
    { axis: "X", fixed: 69.4, dir: 1 },
    { axis: "X", fixed: 84.6, dir: -1 },
    // Vertical sidewalks (x = col ± 7.6)
    { axis: "Z", fixed: -85.6, dir: 1 },
    { axis: "Z", fixed: -70.4, dir: -1 },
    { axis: "Z", fixed: -7.6, dir: 1 },
    { axis: "Z", fixed: 7.6, dir: -1 },
    { axis: "Z", fixed: 70.4, dir: 1 },
    { axis: "Z", fixed: 85.6, dir: -1 },
  ];

  for (let i = 0; i < 40; i++) {
    const track = sidewalkTracks[i % sidewalkTracks.length];
    const mesh = create3DPedestrianMesh(false);
    const startCoord = -85 + Math.random() * 170;

    if (track.axis === "X") {
      mesh.position.set(startCoord, 0.22, track.fixed);
    } else {
      mesh.position.set(track.fixed, 0.22, startCoord);
    }

    pedestrians.push({
      mesh,
      axis: track.axis,
      dir: track.dir,
      speed: 2.8 + Math.random() * 1.4,
      phase: Math.random() * Math.PI * 2,
      cafePatron: false,
    });
  }

  // 2. Spawn 6 citizens hanging out at Artisan Morning Cafe outdoor patio (-18, -83.5)
  const cafeSpots = [
    [-23.5, -83.5], [-20.5, -83.5], [-18.5, -83.5],
    [-15.5, -83.5], [-13.5, -83.5], [-10.5, -83.5],
  ];
  cafeSpots.forEach(([cx, cz], idx) => {
    const mesh = create3DPedestrianMesh(true);
    mesh.position.set(cx, 0.22, cz);
    mesh.rotation.y = idx % 2 === 0 ? Math.PI / 2 : -Math.PI / 2;
    pedestrians.push({
      mesh,
      cafePatron: true,
      phase: idx * 1.1,
    });
  });
}

function updatePedestrians(dt, simSpeed, latestSignals) {
  if (simSpeed <= 0) return;

  // Map signals by grid coordinate for pedestrian crosswalk safety checks
  const sigByCoord = {};
  (latestSignals || []).forEach((s) => {
    const p = toWorldPos(s.lon, s.lat);
    sigByCoord[`${Math.round(p.x)}_${Math.round(p.z)}`] = s;
  });

  pedestrians.forEach((p) => {
    if (p.cafePatron) {
      // Subtle idle conversation/coffee gesture at Cafe patio
      p.phase += dt * 2.5;
      p.mesh.userData.rightArm.rotation.x = Math.sin(p.phase) * 0.35 - 0.5;
      return;
    }

    // Check if pedestrian is right at a road crosswalk curb and vehicles have GREEN/YELLOW
    let waitAtCrosswalk = false;
    if (p.axis === "X") {
      for (const cx of COLS_X) {
        const distToCurb = (cx - p.dir * 6.8) - p.mesh.position.x;
        if (Math.sign(distToCurb) === p.dir && Math.abs(distToCurb) < 1.5) {
          const sig = Object.values(sigByCoord).find((s) => {
            const sp = toWorldPos(s.lon, s.lat);
            return Math.abs(sp.x - cx) < 4 && Math.abs(sp.z - p.mesh.position.z) < 12;
          });
          if (sig && sig.ns_state !== "RED") {
            waitAtCrosswalk = true;
          }
        }
      }
    } else {
      for (const rz of ROWS_Z) {
        const distToCurb = (rz - p.dir * 6.8) - p.mesh.position.z;
        if (Math.sign(distToCurb) === p.dir && Math.abs(distToCurb) < 1.5) {
          const sig = Object.values(sigByCoord).find((s) => {
            const sp = toWorldPos(s.lon, s.lat);
            return Math.abs(sp.z - rz) < 4 && Math.abs(sp.x - p.mesh.position.x) < 12;
          });
          if (sig && sig.ew_state !== "RED") {
            waitAtCrosswalk = true;
          }
        }
      }
    
    }

    if (waitAtCrosswalk) {
      p.mesh.userData.leftLeg.rotation.x = 0;
      p.mesh.userData.rightLeg.rotation.x = 0;
      p.mesh.userData.leftArm.rotation.x = 0;
      p.mesh.userData.rightArm.rotation.x = 0;
      return;
    }

    const moveStep = p.speed * dt * Math.min(simSpeed, 3.5);
    p.phase += moveStep * 1.6;

    if (p.axis === "X") {
      p.mesh.position.x += p.dir * moveStep;
      p.mesh.rotation.y = p.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      if (p.mesh.position.x > 90) p.dir = -1;
      if (p.mesh.position.x < -90) p.dir = 1;
    } else {
      p.mesh.position.z += p.dir * moveStep;
      p.mesh.rotation.y = p.dir > 0 ? 0 : Math.PI;
      if (p.mesh.position.z > 90) p.dir = -1;
      if (p.mesh.position.z < -90) p.dir = 1;
    }

    // Natural leg & arm swing
    const swing = Math.sin(p.phase) * 0.55;
    p.mesh.userData.leftLeg.rotation.x = swing;
    p.mesh.userData.rightLeg.rotation.x = -swing;
    p.mesh.userData.leftArm.rotation.x = -swing * 0.8;
    p.mesh.userData.rightArm.rotation.x = swing * 0.8;
  });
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

function sync3DVehicles(vehicles, segments) {
  const segMap = {};
  segments.forEach((s) => (segMap[s.segment_id] = s));
  const activeIds = new Set();

  vehicles.forEach((veh) => {
    activeIds.add(veh.vehicle_id);
    const seg = segMap[veh.current_segment];
    if (!seg) return;

    const p1 = toWorldPos(seg.coordinates[0][1], seg.coordinates[0][0]);
    const p2 = toWorldPos(seg.coordinates[1][1], seg.coordinates[1][0]);

    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const len = Math.sqrt(dx * dx + dz * dz) || 1;
    const ux = dx / len;
    const uz = dz / len;

    // Right-hand traffic lane offset (2.5 units to the right of travel direction)
    const rightX = -uz * 2.5;
    const rightZ = ux * 2.5;

    const targetX = p1.x + dx * veh.progress + rightX;
    const targetZ = p1.z + dz * veh.progress + rightZ;
    const targetRotY = Math.atan2(dx, dz);

    if (!vehicleMeshes[veh.vehicle_id]) {
      const mesh = create3DVehicleMesh(veh);
      mesh.position.set(targetX, 0.25, targetZ);
      mesh.rotation.y = targetRotY;
      vehicleMeshes[veh.vehicle_id] = mesh;
    }

    vehicleTargets[veh.vehicle_id] = {
      x: targetX,
      z: targetZ,
      rotY: targetRotY,
      status: veh.status,
      type: veh.type,
    };
  });

  // Remove despawned vehicles
  Object.keys(vehicleMeshes).forEach((vid) => {
    if (!activeIds.has(vid)) {
      scene.remove(vehicleMeshes[vid]);
      delete vehicleMeshes[vid];
      delete vehicleTargets[vid];
    }
  });
}

function interpolateVehicles(dt) {
  Object.keys(vehicleMeshes).forEach((vid) => {
    const mesh = vehicleMeshes[vid];
    const target = vehicleTargets[vid];
    if (!target) return;

    mesh.position.x += (target.x - mesh.position.x) * Math.min(1, dt * 8);
    mesh.position.z += (target.z - mesh.position.z) * Math.min(1, dt * 8);
    mesh.rotation.y = target.rotY;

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
// 7. Road Congestion Overlays, Incident Hazard Cones & AI Detour Ribbon
// ---------------------------------------------------------------------------
const dynamicOverlaysGroup = new THREE.Group();
scene.add(dynamicOverlaysGroup);

function renderRoadOverlaysAndIncidents(segments, incidents, detourPlans) {
  while (dynamicOverlaysGroup.children.length > 0) {
    dynamicOverlaysGroup.remove(dynamicOverlaysGroup.children[0]);
  }

  // Highlight congested/blocked lanes with glowing ribbons
  segments.forEach((seg) => {
    if (seg.congestion_level === "LOW") return;
    const p1 = toWorldPos(seg.coordinates[0][1], seg.coordinates[0][0]);
    const p2 = toWorldPos(seg.coordinates[1][1], seg.coordinates[1][0]);
    const dx = p2.x - p1.x;
    const dz = p2.z - p1.z;
    const len = Math.sqrt(dx * dx + dz * dz) || 1;
    const rightX = -(dz / len) * 2.5;
    const rightZ = (dx / len) * 2.5;

    const color =
      seg.congestion_level === "CRITICAL"
        ? 0xef4444
        : seg.congestion_level === "HIGH"
        ? 0xf97316
        : 0xf59e0b;

    const strip = new THREE.Mesh(
      new THREE.PlaneGeometry(3.2, len * 0.85),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.45 })
    );
    strip.rotation.x = -Math.PI / 2;
    strip.rotation.z = -Math.atan2(dx, dz);
    strip.position.set((p1.x + p2.x) / 2 + rightX, 0.32, (p1.z + p2.z) / 2 + rightZ);
    dynamicOverlaysGroup.add(strip);
  });

  // Render 3D Accident Scene (Crashed Car + Hazard Cones + Red Beacon)
  (incidents || []).forEach((inc) => {
    const pos = toWorldPos(inc.lon, inc.lat);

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
    RESIDENTIAL: "🏠",
    CAFE: "☕",
    OFFICE: "🏢",
    COMMERCIAL: "🛍️",
    INTERSECTION: "💠",
  };
  nodes.forEach((n) => {
    const pos = toWorldPos(n.lon, n.lat);
    const el = document.createElement("div");
    el.className = "world-label";
    el.textContent = `${icons[n.type] || "📍"} ${n.name}`;
    labelsOverlay.appendChild(el);
    nodeHudList.push({ el, x: pos.x, y: n.type === "OFFICE" ? 36 : 16, z: pos.z });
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
  let skyHex = 0x87ceeb;
  let sunIntensity = 1.05;
  let winEmissive = 0.15;

  if (hour >= 6 && hour < 10) {
    skyHex = 0x93c5fd; // Crisp Morning Blue
    sunIntensity = 1.05;
    winEmissive = 0.15;
  } else if (hour >= 10 && hour < 16) {
    skyHex = 0x7dd3fc; // Bright Midday Sky
    sunIntensity = 1.2;
    winEmissive = 0.05;
  } else if (hour >= 16 && hour < 19) {
    skyHex = 0xfdba74; // Warm Sunset Glow
    sunIntensity = 0.85;
    winEmissive = 0.65;
  } else {
    skyHex = 0x0f172a; // Night City Lights
    sunIntensity = 0.3;
    winEmissive = 1.2;
  }

  scene.background.setHex(skyHex);
  scene.fog.color.setHex(skyHex);
  sunLight.intensity = sunIntensity;
  buildingWindowsMat.emissiveIntensity = winEmissive;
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
    ...pedestrians.map((p) => p.mesh),
  ];
  const hits = raycaster.intersectObjects(targets, true);
  if (hits.length > 0) {
    let obj = hits[0].object;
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
            <span>${isPassing ? "●" : "✖"}</span>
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
              <span>${isEmerg ? "🚑" : "🚨"} ${a.title}</span>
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
          <span>⚡ ${r.intersection_name}</span>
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
          <span>✅ [${l.time}] Signal ${l.intersection_id}</span>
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

let lastFrameTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min((now - lastFrameTime) / 1000, 0.1);
  lastFrameTime = now;

  updatePedestrians(dt, currentSimSpeed, latestSignals);
  interpolateVehicles(dt);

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