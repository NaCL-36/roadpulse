/* ==========================================================================
   RoadPulse 3D Living City — Mansoura Smart District Digital Twin
   Complete 3D Engine, Live Microservice Sync & Signal-Compliant Pedestrians
   ========================================================================== */

(function () {
  "use strict";

  // Resolve Gateway API base URL automatically
  const API_BASE =
    window.location.port === "3000"
      ? `${window.location.protocol}//${window.location.hostname}:8000`
      : "";

  // World & Road Geometry Constants
  const METERS_TO_WORLD = 0.18;
  const ROAD_WIDTH = 14.0;
  const ROAD_HALF = ROAD_WIDTH / 2;
  const SIDEWALK_OFFSET = 8.8;
  const CURB_STOP_MIN = ROAD_HALF + 0.4;
  const CURB_STOP_MAX = ROAD_HALF + 2.4;

  // Global Application State
  const state = {
    scene: null,
    camera: null,
    renderer: null,
    controls: null,
    clock: new THREE.Clock(),
    worldOrigin: null,
    cityBuilt: false,
    showLabels: true,
    autoOrbit: false,
    followedEntity: null,
    latestData: null,
    nodesMap: {},
    segmentsList: [],
    signalsMap: {},
    signalMeshes: {},
    signalBadges: {},
    nodeBadges: {},
    vehicleMeshes: {},
    incidentMeshes: [],
    detourMeshes: [],
    pedestrians: [],
    buildingWindows: [],
    streetLights: [],
    sunLight: null,
    ambientLight: null,
    hemiLight: null,
    isNight: false,
  };

  // --------------------------------------------------------------------------
  // 1. Safe DOM Helpers & API Communication
  // --------------------------------------------------------------------------
  function $(id) {
    return document.getElementById(id);
  }

  function findButtonByText(keywords) {
    const buttons = Array.from(document.querySelectorAll("button"));
    return buttons.find((btn) => {
      const txt = (btn.textContent || "").trim().toLowerCase();
      return keywords.some((k) => txt.includes(k.toLowerCase()));
    });
  }

  async function apiGet(path) {
    const res = await fetch(`${API_BASE}${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPostWithFallback(paths, payload = {}) {
    for (const path of paths) {
      try {
        const res = await fetch(`${API_BASE}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) return await res.json();
      } catch (_) {
        // Try next candidate route
      }
    }
    return null;
  }

  function geoToWorld(lat, lon) {
    if (!state.worldOrigin) {
      state.worldOrigin = { lat, lon };
    }
    const cosLat = Math.cos((state.worldOrigin.lat * Math.PI) / 180);
    const x = (lon - state.worldOrigin.lon) * 111320 * cosLat * METERS_TO_WORLD;
    const z = -(lat - state.worldOrigin.lat) * 111320 * METERS_TO_WORLD;
    return { x, z };
  }

  // --------------------------------------------------------------------------
  // 2. Three.js Scene, Lighting & Camera Controls Initialization
  // --------------------------------------------------------------------------
  function initThreeScene() {
    const container =
      $("canvas-container") ||
      $("scene-container") ||
      document.querySelector(".canvas-wrapper") ||
      document.body;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    state.scene = new THREE.Scene();
    state.scene.background = new THREE.Color(0x0f172a);
    state.scene.fog = new THREE.FogExp2(0x0f172a, 0.0018);

    state.camera = new THREE.PerspectiveCamera(48, width / height, 0.5, 1200);
    state.camera.position.set(0, 115, 135);
    state.camera.lookAt(0, 0, 0);

    state.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    state.renderer.setSize(width, height);
    state.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    state.renderer.shadowMap.enabled = true;
    state.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // Remove existing canvas if hot-reloaded
    const oldCanvas = container.querySelector("canvas");
    if (oldCanvas) oldCanvas.remove();
    container.prepend(state.renderer.domElement);

    // OrbitControls setup with safe fallback
    if (typeof THREE.OrbitControls === "function") {
      state.controls = new THREE.OrbitControls(state.camera, state.renderer.domElement);
      state.controls.enableDamping = true;
      state.controls.dampingFactor = 0.06;
      state.controls.maxPolarAngle = Math.PI * 0.47;
      state.controls.minDistance = 18;
      state.controls.maxDistance = 320;
    }

    // Lighting
    state.hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.75);
    state.scene.add(state.hemiLight);

    state.ambientLight = new THREE.AmbientLight(0xffffff, 0.35);
    state.scene.add(state.ambientLight);

    state.sunLight = new THREE.DirectionalLight(0xfffbeb, 1.15);
    state.sunLight.position.set(95, 150, 85);
    state.sunLight.castShadow = true;
    state.sunLight.shadow.mapSize.width = 2048;
    state.sunLight.shadow.mapSize.height = 2048;
    state.sunLight.shadow.camera.near = 10;
    state.sunLight.shadow.camera.far = 450;
    const d = 180;
    state.sunLight.shadow.camera.left = -d;
    state.sunLight.shadow.camera.right = d;
    state.sunLight.shadow.camera.top = d;
    state.sunLight.shadow.camera.bottom = -d;
    state.scene.add(state.sunLight);

    // Base Ground Plane (Lush Urban Grass)
    const groundGeo = new THREE.PlaneGeometry(900, 900);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x1f3a2e,
      roughness: 0.9,
      metalness: 0.05,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.08;
    ground.receiveShadow = true;
    state.scene.add(ground);

    // Click to follow vehicle or pedestrian
    setupRaycasting();

    window.addEventListener("resize", () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      state.camera.aspect = w / h;
      state.camera.updateProjectionMatrix();
      state.renderer.setSize(w, h);
    });
  }

  function setupRaycasting() {
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();

    state.renderer.domElement.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const rect = state.renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      raycaster.setFromCamera(pointer, state.camera);
      const targets = [
        ...Object.values(state.vehicleMeshes),
        ...state.pedestrians.map((p) => p.group),
      ];
      const hits = raycaster.intersectObjects(targets, true);
      if (hits.length > 0) {
        let obj = hits[0].object;
        while (obj.parent && !targets.includes(obj)) {
          obj = obj.parent;
        }
        state.followedEntity = obj;
        state.autoOrbit = false;
      }
    });
  }

  // --------------------------------------------------------------------------
  // 3. Procedural 3D City Builder (Roads, Crosswalks, Buildings, Trees)
  // --------------------------------------------------------------------------
  function buildCityEnvironment(nodes, segments) {
    if (state.cityBuilt || !nodes || !nodes.length) return;

    // Compute world origin at average lat/lon
    const avgLat = nodes.reduce((s, n) => s + n.lat, 0) / nodes.length;
    const avgLon = nodes.reduce((s, n) => s + n.lon, 0) / nodes.length;
    state.worldOrigin = { lat: avgLat, lon: avgLon };

    nodes.forEach((n) => {
      const pos = geoToWorld(n.lat, n.lon);
      state.nodesMap[n.node_id] = { ...n, x: pos.x, z: pos.z };
    });

    const drawnPairs = new Set();
    const roadMat = new THREE.MeshStandardMaterial({ color: 0x262b36, roughness: 0.82 });
    const bikeLaneMat = new THREE.MeshStandardMaterial({ color: 0x8b3a3a, roughness: 0.75 });
    const sidewalkMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.85 });
    const lineMat = new THREE.MeshBasicMaterial({ color: 0xe2e8f0 });

    segments.forEach((seg) => {
      const a = state.nodesMap[seg.from_node];
      const b = state.nodesMap[seg.to_node];
      if (!a || !b) return;

      const pairKey = [seg.from_node, seg.to_node].sort().join("--");
      if (drawnPairs.has(pairKey)) return;
      drawnPairs.add(pairKey);

      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length = Math.hypot(dx, dz);
      if (length < 1) return;

      const angle = Math.atan2(dx, dz);
      const midX = (a.x + b.x) / 2;
      const midZ = (a.z + b.z) / 2;

      const roadGroup = new THREE.Group();
      roadGroup.position.set(midX, 0, midZ);
      roadGroup.rotation.y = angle;

      // Sidewalk bed underneath road
      const walkMesh = new THREE.Mesh(
        new THREE.BoxGeometry(ROAD_WIDTH + 6.4, 0.16, length + ROAD_WIDTH + 6.4),
        sidewalkMat
      );
      walkMesh.position.y = 0.02;
      walkMesh.receiveShadow = true;
      roadGroup.add(walkMesh);

      // Asphalt surface
      const asphaltMesh = new THREE.Mesh(
        new THREE.BoxGeometry(ROAD_WIDTH, 0.2, length + ROAD_WIDTH),
        roadMat
      );
      asphaltMesh.position.y = 0.05;
      asphaltMesh.receiveShadow = true;
      roadGroup.add(asphaltMesh);

      // Red bike/priority strips along both outer edges
      [-1, 1].forEach((side) => {
        const strip = new THREE.Mesh(
          new THREE.BoxGeometry(1.4, 0.22, Math.max(2, length - ROAD_WIDTH)),
          bikeLaneMat
        );
        strip.position.set(side * (ROAD_HALF - 0.9), 0.055, 0);
        roadGroup.add(strip);
      });

      // Center dashed lane dividers
      const usableLen = Math.max(4, length - ROAD_WIDTH - 4);
      const dashCount = Math.floor(usableLen / 4.5);
      for (let i = 0; i < dashCount; i++) {
        const zOff = -usableLen / 2 + i * 4.5 + 1.5;
        const dash = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.23, 2.1), lineMat);
        dash.position.set(0, 0.06, zOff);
        roadGroup.add(dash);
      }

      // White Zebra Crosswalks near both intersection ends
      [-1, 1].forEach((endDir) => {
        const cwZ = endDir * (length / 2 - ROAD_HALF - 1.3);
        for (let s = -4.5; s <= 4.5; s += 1.5) {
          const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.23, 2.4), lineMat);
          stripe.position.set(s, 0.06, cwZ);
          roadGroup.add(stripe);
        }
      });

      state.scene.add(roadGroup);
    });

    // Build Intersections, Traffic Light Poles, Urban Blocks, Buildings & Trees
    Object.values(state.nodesMap).forEach((node) => {
      createIntersectionSignalRig(node);
      createNodeLabel(node);
    });

    populateUrbanBlocks(nodes);
    spawnSignalCompliantPedestrians(segments, 44);
    state.cityBuilt = true;
  }

  function createIntersectionSignalRig(node) {
    const rig = new THREE.Group();
    rig.position.set(node.x, 0, node.z);

    const poleMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.6, roughness: 0.3 });
    const housingMat = new THREE.MeshStandardMaterial({ color: 0x0f172a });

    const nsBulbs = [];
    const ewBulbs = [];

    // Place 4 corner traffic light poles around the intersection
    const corners = [
      { x: -ROAD_HALF - 1.2, z: -ROAD_HALF - 1.2, axis: "NS" },
      { x: ROAD_HALF + 1.2, z: ROAD_HALF + 1.2, axis: "NS" },
      { x: ROAD_HALF + 1.2, z: -ROAD_HALF - 1.2, axis: "EW" },
      { x: -ROAD_HALF - 1.2, z: ROAD_HALF + 1.2, axis: "EW" },
    ];

    corners.forEach((c) => {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 5.4, 8), poleMat);
      pole.position.set(c.x, 2.7, c.z);
      pole.castShadow = true;
      rig.add(pole);

      const box = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.75, 0.65), housingMat);
      box.position.set(c.x, 4.8, c.z);
      rig.add(box);

      const redMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
      const yelMat = new THREE.MeshBasicMaterial({ color: 0x475569 });
      const grnMat = new THREE.MeshBasicMaterial({ color: 0x475569 });

      const redBulb = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 10), redMat);
      redBulb.position.set(c.x, 5.3, c.z + (c.axis === "NS" ? 0.34 : 0));
      if (c.axis === "EW") redBulb.position.x += 0.34;

      const yelBulb = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 10), yelMat);
      yelBulb.position.set(c.x, 4.8, c.z + (c.axis === "NS" ? 0.34 : 0));
      if (c.axis === "EW") yelBulb.position.x += 0.34;

      const grnBulb = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 10), grnMat);
      grnBulb.position.set(c.x, 4.3, c.z + (c.axis === "NS" ? 0.34 : 0));
      if (c.axis === "EW") grnBulb.position.x += 0.34;

      rig.add(redBulb, yelBulb, grnBulb);

      const bulbSet = { redMat, yelMat, grnMat };
      if (c.axis === "NS") nsBulbs.push(bulbSet);
      else ewBulbs.push(bulbSet);
    });

    state.scene.add(rig);
    state.signalMeshes[node.node_id] = { nsBulbs, ewBulbs };
  }

  function populateUrbanBlocks(nodes) {
    const palette = [0x334155, 0x475569, 0x3b4252, 0x2e3440, 0x434c5e, 0x52525b];
    const treeTrunkMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.9 });
    const treeLeafMat = new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.75 });

    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    // Place buildings & trees in quadrants offset from each road node
    nodes.forEach((node) => {
      const world = state.nodesMap[node.node_id];
      const offsets = [
        { dx: -26, dz: -26 },
        { dx: 26, dz: -26 },
        { dx: -26, dz: 26 },
        { dx: 26, dz: 26 },
      ];

      offsets.forEach((off) => {
        const bx = world.x + off.dx;
        const bz = world.z + off.dz;

        // Avoid placing buildings on top of any road segment
        if (isPointNearAnyRoad(bx, bz, 15.5)) return;

        const w = 12 + rand() * 8;
        const d = 12 + rand() * 8;
        const h = 10 + rand() * 24;
        const color = palette[Math.floor(rand() * palette.length)];

        const building = new THREE.Mesh(
          new THREE.BoxGeometry(w, h, d),
          new THREE.MeshStandardMaterial({ color, roughness: 0.65, metalness: 0.15 })
        );
        building.position.set(bx, h / 2, bz);
        building.castShadow = true;
        building.receiveShadow = true;
        state.scene.add(building);

        // Glowing window bands
        const winMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.25 });
        const winStrip = new THREE.Mesh(new THREE.BoxGeometry(w + 0.15, h * 0.65, d + 0.15), winMat);
        winStrip.position.set(bx, h * 0.52, bz);
        state.scene.add(winStrip);
        state.buildingWindows.push(winMat);

        // Add stylized park trees near the block perimeter
        for (let t = 0; t < 2; t++) {
          const tx = bx + (rand() - 0.5) * 18;
          const tz = bz + (rand() - 0.5) * 18;
          if (isPointNearAnyRoad(tx, tz, 11.2)) continue;

          const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.35, 2.2, 6), treeTrunkMat);
          trunk.position.set(tx, 1.1, tz);
          const crown = new THREE.Mesh(new THREE.SphereGeometry(1.75, 10, 10), treeLeafMat);
          crown.position.set(tx, 3.1, tz);
          crown.castShadow = true;
          state.scene.add(trunk, crown);
        }
      });
    });
  }

  function isPointNearAnyRoad(px, pz, clearance) {
    for (const seg of state.segmentsList) {
      const a = state.nodesMap[seg.from_node];
      const b = state.nodesMap[seg.to_node];
      if (!a || !b) continue;

      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const lenSq = vx * vx + vz * vz;
      if (lenSq === 0) continue;

      let t = ((px - a.x) * vx + (pz - a.z) * vz) / lenSq;
      t = Math.max(0, Math.min(1, t));
      const projX = a.x + t * vx;
      const projZ = a.z + t * vz;
      if (Math.hypot(px - projX, pz - projZ) < clearance) {
        return true;
      }
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // 4. Signal-Compliant 3D Pedestrians (Never Cross on Vehicle GREEN Light!)
  // --------------------------------------------------------------------------
  function spawnSignalCompliantPedestrians(segments, count = 44) {
    if (!segments || !segments.length) return;

    const shirtColors = [0x38bdf8, 0xf43f5e, 0xfbbf24, 0xa855f7, 0x34d399, 0xf97316, 0xe2e8f0];
    const pantsMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.8 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xf1c27d, roughness: 0.6 });

    for (let i = 0; i < count; i++) {
      const seg = segments[i % segments.length];
      const a = state.nodesMap[seg.from_node];
      const b = state.nodesMap[seg.to_node];
      if (!a || !b) continue;

      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 10) continue;

      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;
      const side = i % 2 === 0 ? 1 : -1;

      const group = new THREE.Group();
      const shirtMat = new THREE.MeshStandardMaterial({
        color: shirtColors[i % shirtColors.length],
        roughness: 0.7,
      });

      const torso = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.78, 0.3), shirtMat);
      torso.position.y = 1.15;
      torso.castShadow = true;

      const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 10), skinMat);
      head.position.y = 1.75;
      head.castShadow = true;

      const leftLeg = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.72, 0.2), pantsMat);
      leftLeg.position.set(-0.14, 0.38, 0);

      const rightLeg = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.72, 0.2), pantsMat);
      rightLeg.position.set(0.14, 0.38, 0);

      group.add(torso, head, leftLeg, rightLeg);

      const startT = Math.random();
      const px = a.x + dx * startT + nx * SIDEWALK_OFFSET * side;
      const pz = a.z + dz * startT + nz * SIDEWALK_OFFSET * side;
      group.position.set(px, 0.16, pz);
      state.scene.add(group);

      state.pedestrians.push({
        group,
        leftLeg,
        rightLeg,
        fromNodeId: seg.from_node,
        toNodeId: seg.to_node,
        side,
        speed: 2.3 + Math.random() * 1.1,
        walkPhase: Math.random() * Math.PI * 2,
        waitingAtLight: false,
      });
    }
  }

  /**
   * Checks whether a pedestrian at (nextX, nextZ) moving in direction (dirX, dirZ)
   * is permitted to step onto an intersection crosswalk.
   * Rule:
   * - Crossing across the NS road (moving mostly along X) requires sig.ns_state === "RED"
   * - Crossing across the EW road (moving mostly along Z) requires sig.ew_state === "RED"
   */
  function canPedestrianCrossAt(nextX, nextZ, dirX, dirZ) {
    for (const nodeId in state.nodesMap) {
      const node = state.nodesMap[nodeId];
      const sig = state.signalsMap[nodeId];
      if (!sig) continue;

      const dx = Math.abs(nextX - node.x);
      const dz = Math.abs(nextZ - node.z);

      // Pedestrian is on the sidewalk curb about to step into the NS road crosswalk
      const atNSCurb =
        dz >= ROAD_HALF &&
        dz <= ROAD_HALF + 3.2 &&
        dx >= CURB_STOP_MIN &&
        dx <= CURB_STOP_MAX;

      // Pedestrian is on the sidewalk curb about to step into the EW road crosswalk
      const atEWCurb =
        dx >= ROAD_HALF &&
        dx <= ROAD_HALF + 3.2 &&
        dz >= CURB_STOP_MIN &&
        dz <= CURB_STOP_MAX;

      // Moving mostly East-West -> crossing the NS street -> NS vehicle light MUST be RED
      if (atNSCurb && Math.abs(dirX) >= Math.abs(dirZ)) {
        return sig.ns_state === "RED";
      }

      // Moving mostly North-South -> crossing the EW street -> EW vehicle light MUST be RED
      if (atEWCurb && Math.abs(dirZ) > Math.abs(dirX)) {
        return sig.ew_state === "RED";
      }
    }
    return true;
  }

  function pickNextPedestrianSegment(currentNodeId, prevNodeId) {
    const outgoing = state.segmentsList.filter((s) => s.from_node === currentNodeId);
    if (!outgoing.length) return null;
    const nonUTurn = outgoing.filter((s) => s.to_node !== prevNodeId);
    const pool = nonUTurn.length ? nonUTurn : outgoing;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function updatePedestrians(dt) {
    if (!state.pedestrians.length) return;

    state.pedestrians.forEach((ped) => {
      const a = state.nodesMap[ped.fromNodeId];
      const b = state.nodesMap[ped.toNodeId];
      if (!a || !b) return;

      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 1) return;

      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;

      // Target point is on the sidewalk parallel to segment (from -> to) up to node B's curb
      const targetX = b.x + nx * SIDEWALK_OFFSET * ped.side;
      const targetZ = b.z + nz * SIDEWALK_OFFSET * ped.side;

      const remX = targetX - ped.group.position.x;
      const remZ = targetZ - ped.group.position.z;
      const remDist = Math.hypot(remX, remZ);

      if (remDist < 0.6) {
        // Reached intersection corner; choose next connected street
        const nextSeg = pickNextPedestrianSegment(ped.toNodeId, ped.fromNodeId);
        if (nextSeg) {
          ped.fromNodeId = nextSeg.from_node;
          ped.toNodeId = nextSeg.to_node;
        } else {
          // Reverse direction along same street
          const tmp = ped.fromNodeId;
          ped.fromNodeId = ped.toNodeId;
          ped.toNodeId = tmp;
          ped.side *= -1;
        }
        return;
      }

      const dirX = remX / remDist;
      const dirZ = remZ / remDist;
      const step = Math.min(remDist, ped.speed * dt);
      const nextX = ped.group.position.x + dirX * step;
      const nextZ = ped.group.position.z + dirZ * step;

      // Face walking direction
      ped.group.rotation.y = Math.atan2(dirX, dirZ);

      // Enforce traffic light compliance before stepping off the sidewalk curb
      if (!canPedestrianCrossAt(nextX, nextZ, dirX, dirZ)) {
        ped.waitingAtLight = true;
        ped.leftLeg.rotation.x = 0;
        ped.rightLeg.rotation.x = 0;
        return;
      }

      ped.waitingAtLight = false;
      ped.group.position.x = nextX;
      ped.group.position.z = nextZ;

      // Animate walking stride
      ped.walkPhase += dt * ped.speed * 4.2;
      const swing = Math.sin(ped.walkPhase) * 0.55;
      ped.leftLeg.rotation.x = swing;
      ped.rightLeg.rotation.x = -swing;
    });
  }

  // --------------------------------------------------------------------------
  // 5. Dynamic 3D Vehicles, Traffic Lights, Incidents & Detour Ribbons
  // --------------------------------------------------------------------------
  function updateTrafficLightsVisuals(signals) {
    if (!signals) return;
    signals.forEach((sig) => {
      state.signalsMap[sig.intersection_id] = sig;
      const rig = state.signalMeshes[sig.intersection_id];
      if (!rig) return;

      const applyState = (bulbs, lightState) => {
        bulbs.forEach((b) => {
          b.redMat.color.setHex(lightState === "RED" ? 0xef4444 : 0x334155);
          b.yelMat.color.setHex(lightState === "YELLOW" ? 0xfacc15 : 0x334155);
          b.grnMat.color.setHex(lightState === "GREEN" ? 0x22c55e : 0x334155);
        });
      };

      applyState(rig.nsBulbs, sig.ns_state);
      applyState(rig.ewBulbs, sig.ew_state);
    });
  }

  function updateVehiclesVisuals(vehicles) {
    if (!vehicles) return;
    const activeIds = new Set();

    vehicles.forEach((v) => {
      const id = v.vehicle_id;
      activeIds.add(id);
      const pos = geoToWorld(v.lat, v.lon);

      let mesh = state.vehicleMeshes[id];
      if (!mesh) {
        mesh = createVehicleMesh(v);
        state.scene.add(mesh);
        state.vehicleMeshes[id] = mesh;
      }

      // Smoothly interpolate position & heading
      const targetPos = new THREE.Vector3(pos.x, 0.25, pos.z);
      if (mesh.position.distanceTo(targetPos) > 40) {
        mesh.position.copy(targetPos);
      } else {
        mesh.userData.targetPos = targetPos;
      }

      const dx = pos.x - mesh.position.x;
      const dz = pos.z - mesh.position.z;
      if (Math.hypot(dx, dz) > 0.08) {
        mesh.userData.targetRotY = Math.atan2(dx, dz);
      }

      // Flash emergency light bar on ambulances
      if (v.type === "AMBULANCE" && mesh.userData.beacon) {
        const flash = Math.floor(Date.now() / 180) % 2 === 0;
        mesh.userData.beacon.material.color.setHex(flash ? 0xef4444 : 0x38bdf8);
      }
    });

    // Remove despawned vehicles
    Object.keys(state.vehicleMeshes).forEach((id) => {
      if (!activeIds.has(id)) {
        state.scene.remove(state.vehicleMeshes[id]);
        delete state.vehicleMeshes[id];
      }
    });
  }

  function createVehicleMesh(v) {
    const group = new THREE.Group();
    const isAmbulance = v.type === "AMBULANCE";
    const isBus = v.type === "BUS";

    const bodyColors = [0xf8fafc, 0xfacc15, 0x38bdf8, 0xf43f5e, 0x94a3b8, 0x34d399];
    const hash = (v.vehicle_id || "").split("").reduce((a, c) => a + c.charCodeAt(0), 0);
    const bodyColor = isAmbulance
      ? 0xffffff
      : isBus
      ? 0xf59e0b
      : bodyColors[hash % bodyColors.length];

    const w = isBus ? 2.2 : 1.85;
    const h = isBus ? 2.1 : isAmbulance ? 1.65 : 1.15;
    const l = isBus ? 5.6 : isAmbulance ? 4.3 : 3.6;

    const chassis = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, l),
      new THREE.MeshStandardMaterial({ color: bodyColor, roughness: 0.35, metalness: 0.3 })
    );
    chassis.position.y = h / 2 + 0.25;
    chassis.castShadow = true;
    group.add(chassis);

    if (!isBus) {
      const cabin = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.84, 0.72, l * 0.52),
        new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.2 })
      );
      cabin.position.set(0, h + 0.55, -0.15);
      group.add(cabin);
    }

    if (isAmbulance) {
      const beacon = new THREE.Mesh(
        new THREE.BoxGeometry(0.9, 0.28, 0.35),
        new THREE.MeshBasicMaterial({ color: 0xef4444 })
      );
      beacon.position.set(0, h + 1.0, 0.2);
      group.add(beacon);
      group.userData.beacon = beacon;
    }

    return group;
  }

  function updateIncidentsAndDetoursVisuals(incidents, detourPlans) {
    state.incidentMeshes.forEach((m) => state.scene.remove(m));
    state.incidentMeshes = [];

    state.detourMeshes.forEach((m) => state.scene.remove(m));
    state.detourMeshes = [];

    // Render pulsing red incident markers on blocked segments
    (incidents || []).forEach((inc) => {
      const seg = state.segmentsList.find((s) => s.segment_id === inc.segment_id);
      if (!seg) return;
      const a = state.nodesMap[seg.from_node];
      const b = state.nodesMap[seg.to_node];
      if (!a || !b) return;

      const ring = new THREE.Mesh(
        new THREE.RingGeometry(2.2, 3.6, 24),
        new THREE.MeshBasicMaterial({ color: 0xef4444, side: THREE.DoubleSide })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set((a.x + b.x) / 2, 0.35, (a.z + b.z) / 2);
      state.scene.add(ring);
      state.incidentMeshes.push(ring);
    });

    // Render glowing cyan AI detour corridors
    (detourPlans || []).forEach((plan) => {
      const coords = plan.detour_coordinates || [];
      if (coords.length < 2) return;

      const points = coords.map((c) => {
        const w = geoToWorld(c[0], c[1]);
        return new THREE.Vector3(w.x, 0.45, w.z);
      });
      const curve = new THREE.CatmullRomCurve3(points);
      const tube = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 24, 0.55, 8, false),
        new THREE.MeshBasicMaterial({ color: 0x22d3ee })
      );
      state.scene.add(tube);
      state.detourMeshes.push(tube);
    });
  }

  // --------------------------------------------------------------------------
  // 6. Floating 3D-to-2D HUD Labels (Intersection Names & Signal Queues)
  // --------------------------------------------------------------------------
  function getLabelOverlayContainer() {
    let overlay = $("hud-labels-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "hud-labels-overlay";
      overlay.style.cssText =
        "position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:15;";
      document.body.appendChild(overlay);
    }
    return overlay;
  }

  function createNodeLabel(node) {
    const overlay = getLabelOverlayContainer();

    const nameEl = document.createElement("div");
    nameEl.style.cssText =
      "position:absolute;transform:translate(-50%,-50%);background:rgba(15,23,42,0.85);" +
      "border:1px solid rgba(56,189,248,0.45);color:#e2e8f0;font-size:11px;font-weight:600;" +
      "padding:2px 8px;border-radius:999px;white-space:nowrap;backdrop-filter:blur(4px);";
    nameEl.textContent = `◆ ${node.name}`;
    overlay.appendChild(nameEl);
    state.nodeBadges[node.node_id] = nameEl;

    const sigEl = document.createElement("div");
    sigEl.style.cssText =
      "position:absolute;transform:translate(-50%,-50%);background:rgba(2,6,23,0.9);" +
      "border:1px solid rgba(148,163,184,0.35);color:#f8fafc;font-size:10px;font-weight:700;" +
      "padding:2px 7px;border-radius:6px;white-space:nowrap;font-family:monospace;";
    overlay.appendChild(sigEl);
    state.signalBadges[node.node_id] = sigEl;
  }

  function updateProjectedLabels() {
    if (!state.camera || !state.renderer) return;
    const width = state.renderer.domElement.clientWidth;
    const height = state.renderer.domElement.clientHeight;

    Object.values(state.nodesMap).forEach((node) => {
      const nameEl = state.nodeBadges[node.node_id];
      const sigEl = state.signalBadges[node.node_id];
      const sig = state.signalsMap[node.node_id];

      if (!state.showLabels) {
        if (nameEl) nameEl.style.display = "none";
        if (sigEl) sigEl.style.display = "none";
        return;
      }

      const vec = new THREE.Vector3(node.x, 8.5, node.z).project(state.camera);
      const visible = vec.z < 1 && vec.x >= -1.1 && vec.x <= 1.1 && vec.y >= -1.1 && vec.y <= 1.1;
      const sx = (vec.x * 0.5 + 0.5) * width;
      const sy = (-vec.y * 0.5 + 0.5) * height;

      if (nameEl) {
        nameEl.style.display = visible ? "block" : "none";
        nameEl.style.left = `${sx}px`;
        nameEl.style.top = `${sy - 20}px`;
      }

      if (sigEl && sig) {
        sigEl.style.display = visible ? "block" : "none";
        sigEl.style.left = `${sx}px`;
        sigEl.style.top = `${sy + 4}px`;
        const nsDot = sig.ns_state === "GREEN" ? "🟢" : sig.ns_state === "YELLOW" ? "🟡" : "🔴";
        const ewDot = sig.ew_state === "GREEN" ? "🟢" : sig.ew_state === "YELLOW" ? "🟡" : "🔴";
        sigEl.textContent = `NS ${nsDot} Q:${sig.queue_ns ?? 0} | EW ${ewDot} Q:${sig.queue_ew ?? 0} (${sig.remaining_seconds ?? 0}s)`;
      }
    });
  }

  // --------------------------------------------------------------------------
  // 7. Day/Night Lighting & Camera Presets
  // --------------------------------------------------------------------------
  function updateSkyLighting(virtualTime) {
    if (!virtualTime || !state.sunLight) return;
    const hour = parseInt(virtualTime.split(":")[0], 10) || 12;
    const isNight = hour < 6 || hour >= 19;
    const isSunset = hour >= 17 && hour < 19;

    if (isNight) {
      state.scene.background.setHex(0x060b19);
      state.scene.fog.color.setHex(0x060b19);
      state.sunLight.intensity = 0.25;
      state.sunLight.color.setHex(0x60a5fa);
      state.hemiLight.intensity = 0.35;
      state.buildingWindows.forEach((m) => (m.opacity = 0.65));
    } else if (isSunset) {
      state.scene.background.setHex(0x1e1b4b);
      state.scene.fog.color.setHex(0x1e1b4b);
      state.sunLight.intensity = 0.85;
      state.sunLight.color.setHex(0xfb923c);
      state.hemiLight.intensity = 0.55;
      state.buildingWindows.forEach((m) => (m.opacity = 0.4));
    } else {
      state.scene.background.setHex(0x0f172a);
      state.scene.fog.color.setHex(0x0f172a);
      state.sunLight.intensity = 1.15;
      state.sunLight.color.setHex(0xfffbeb);
      state.hemiLight.intensity = 0.75;
      state.buildingWindows.forEach((m) => (m.opacity = 0.22));
    }
  }

  function focusCameraOnPreset(preset) {
    state.followedEntity = null;
    state.autoOrbit = false;

    const nodes = Object.values(state.nodesMap);
    if (!nodes.length) return;

    if (preset === "CITY") {
      state.camera.position.set(0, 120, 140);
      if (state.controls) state.controls.target.set(0, 0, 0);
      return;
    }

    let targetNode = nodes[0];
    if (preset === "CAFE") {
      targetNode = nodes.find((n) => /cafe/i.test(n.name)) || nodes[0];
    } else if (preset === "SQUARE") {
      targetNode = nodes.find((n) => /square|republic|central/i.test(n.name)) || nodes[Math.floor(nodes.length / 2)];
    } else if (preset === "HOSPITAL") {
      targetNode = nodes.find((n) => /hospital/i.test(n.name)) || nodes[nodes.length - 1];
    }

    state.camera.position.set(targetNode.x + 36, 38, targetNode.z + 44);
    if (state.controls) state.controls.target.set(targetNode.x, 0, targetNode.z);
  }

  // --------------------------------------------------------------------------
  // 8. Dashboard UI Sync & Control Event Bindings
  // --------------------------------------------------------------------------
  function updateDashboardUI(data) {
    const sim = data.simulation || data;
    const traffic = data.traffic || {};
    const incident = data.incident || {};

    // Time & Period
    const timeEl = $("city-time") || $("virtual-time");
    if (timeEl && sim.virtual_time) timeEl.textContent = sim.virtual_time;

    const periodEl = $("day-period");
    if (periodEl && sim.day_period) periodEl.textContent = sim.day_period.replace(/_/g, " ");

    // Average Speed & Mobility Index
    const segs = sim.segments || [];
    if (segs.length) {
      const avgSpd =
        segs.reduce((acc, s) => acc + (s.current_speed_kmh || 0), 0) / segs.length;
      const spdEl = $("avg-speed") || $("city-speed");
      if (spdEl) spdEl.textContent = `${avgSpd.toFixed(1)} km/h`;
    }

    const mobEl = $("mobility-index");
    if (mobEl && traffic.mobility_index_percent !== undefined) {
      mobEl.textContent = `${traffic.mobility_index_percent}%`;
    }

    // Incidents & Smart Detours List
    const incContainer = $("incidents-list") || $("incident-alerts");
    if (incContainer) {
      const alerts = incident.alerts || [];
      if (!alerts.length) {
        incContainer.innerHTML =
          '<div style="color:#94a3b8;font-size:12px;padding:8px;">No active incidents. All corridors flowing smoothly.</div>';
      } else {
        incContainer.innerHTML = alerts
          .map(
            (a) => `
            <div style="background:rgba(239,68,68,0.12);border-left:3px solid #ef4444;padding:8px 10px;border-radius:6px;margin-bottom:8px;">
              <div style="color:#fca5a5;font-weight:700;font-size:12px;">⚠ ${a.title || "Traffic Alert"}</div>
              <div style="color:#cbd5e1;font-size:11px;margin-top:3px;">${a.description || ""}</div>
            </div>`
          )
          .join("");
      }
    }

    // Signal Optimization & ML Actions List
    const sigContainer = $("signal-recommendations") || $("ai-actions-list");
    if (sigContainer) {
      const recs = traffic.signal_recommendations || [];
      if (!recs.length) {
        sigContainer.innerHTML =
          '<div style="color:#94a3b8;font-size:12px;padding:8px;">ML Signal Optimizer monitoring queues...</div>';
      } else {
        sigContainer.innerHTML = recs
          .map(
            (r) => `
            <div style="background:rgba(245,158,11,0.12);border-left:3px solid #f59e0b;padding:8px 10px;border-radius:6px;margin-bottom:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span style="color:#fcd34d;font-weight:700;font-size:12px;">⚡ ${r.intersection_name || r.intersection_id}</span>
                <span style="color:#34d399;font-weight:700;font-size:11px;">+${r.extra_green_seconds}s ${r.direction}</span>
              </div>
              <div style="color:#cbd5e1;font-size:11px;margin-top:3px;">${r.reason || ""}</div>
            </div>`
          )
          .join("");
      }
    }
  }

  function bindUIControls() {
    // Camera View Buttons
    const btnCity = $("btn-city") || findButtonByText(["City 3D"]);
    const btnCafe = $("btn-cafe") || findButtonByText(["Cafe Street"]);
    const btnSquare = $("btn-square") || findButtonByText(["Central Square"]);
    const btnHospital = $("btn-hospital") || findButtonByText(["Hospital Ave"]);
    const btnOrbit = $("btn-orbit") || findButtonByText(["Auto-Orbit"]);
    const btnLabels = $("btn-labels") || findButtonByText(["Labels"]);

    if (btnCity) btnCity.addEventListener("click", () => focusCameraOnPreset("CITY"));
    if (btnCafe) btnCafe.addEventListener("click", () => focusCameraOnPreset("CAFE"));
    if (btnSquare) btnSquare.addEventListener("click", () => focusCameraOnPreset("SQUARE"));
    if (btnHospital) btnHospital.addEventListener("click", () => focusCameraOnPreset("HOSPITAL"));
    if (btnOrbit) {
      btnOrbit.addEventListener("click", () => {
        state.autoOrbit = !state.autoOrbit;
        state.followedEntity = null;
      });
    }
    if (btnLabels) {
      btnLabels.addEventListener("click", () => {
        state.showLabels = !state.showLabels;
      });
    }

    // Simulation Speed Controls
    const speedMap = [
      { keys: ["||", "pause"], speed: 1, paused: true },
      { keys: ["1x"], speed: 1, paused: false },
      { keys: ["3x"], speed: 3, paused: false },
      { keys: ["8x"], speed: 8, paused: false },
    ];
    speedMap.forEach((cfg) => {
      const btn = findButtonByText(cfg.keys);
      if (btn) {
        btn.addEventListener("click", () =>
          apiPostWithFallback(["/api/control/speed", "/api/simulation/speed"], {
            speed: cfg.speed,
            speed_multiplier: cfg.speed,
            paused: cfg.paused,
          })
        );
      }
    });

    // Time Jump Buttons
    const timeMap = [
      { keys: ["07:30", "Morning"], hour: 7, minute: 30, time: "07:30" },
      { keys: ["12:00", "Noon"], hour: 12, minute: 0, time: "12:00" },
      { keys: ["17:30", "Sunset"], hour: 17, minute: 30, time: "17:30" },
      { keys: ["21:00", "Night"], hour: 21, minute: 0, time: "21:00" },
    ];
    timeMap.forEach((cfg) => {
      const btn = findButtonByText(cfg.keys);
      if (btn) {
        btn.addEventListener("click", () =>
          apiPostWithFallback(["/api/control/time", "/api/simulation/time"], cfg)
        );
      }
    });

    // AI Auto-Pilot Toggle
    const autoToggle = $("autopilot-toggle") || document.querySelector('input[type="checkbox"]');
    if (autoToggle) {
      autoToggle.addEventListener("change", (e) =>
        apiPostWithFallback(["/api/control/autopilot", "/api/simulation/autopilot"], {
          enabled: e.target.checked,
          auto_pilot: e.target.checked,
        })
      );
    }

    // Incident & Emergency Action Buttons
    const btnAccident = $("btn-accident") || findButtonByText(["Inject Road Accident"]);
    const btnAmbulance = $("btn-ambulance") || findButtonByText(["Dispatch Ambulance"]);
    const btnClear = $("btn-clear") || findButtonByText(["Clear All Incidents"]);

    if (btnAccident) {
      btnAccident.addEventListener("click", () =>
        apiPostWithFallback(["/api/incidents/inject", "/api/control/accident", "/api/simulation/accident"])
      );
    }
    if (btnAmbulance) {
      btnAmbulance.addEventListener("click", () =>
        apiPostWithFallback(["/api/incidents/ambulance", "/api/control/ambulance", "/api/simulation/ambulance"])
      );
    }
    if (btnClear) {
      btnClear.addEventListener("click", () =>
        apiPostWithFallback(["/api/incidents/clear", "/api/control/clear", "/api/simulation/clear"])
      );
    }
  }

  // --------------------------------------------------------------------------
  // 9. Polling Loop & 60 FPS Render Loop
  // --------------------------------------------------------------------------
  async function pollDashboard() {
    try {
      const data = await apiGet("/api/dashboard");
      state.latestData = data;

      const sim = data.simulation || data;
      const nodes = sim.nodes || [];
      const segments = sim.segments || [];
      state.segmentsList = segments;

      if (!state.cityBuilt && nodes.length) {
        buildCityEnvironment(nodes, segments);
      }

      updateTrafficLightsVisuals(sim.signals || []);
      updateVehiclesVisuals(sim.vehicles || []);
      updateIncidentsAndDetoursVisuals(
        sim.incidents || [],
        (data.incident && data.incident.detour_plans) || []
      );
      updateSkyLighting(sim.virtual_time);
      updateDashboardUI(data);
    } catch (err) {
      console.warn("[RoadPulse] Waiting for Gateway API...", err.message);
    }
  }

  function animate() {
    requestAnimationFrame(animate);
    const dt = Math.min(state.clock.getDelta(), 0.1);

    // Smooth vehicle interpolation
    Object.values(state.vehicleMeshes).forEach((mesh) => {
      if (mesh.userData.targetPos) {
        mesh.position.lerp(mesh.userData.targetPos, Math.min(1, dt * 10));
      }
      if (mesh.userData.targetRotY !== undefined) {
        mesh.rotation.y = mesh.userData.targetRotY;
      }
    });

    // Update signal-compliant pedestrians
    updatePedestrians(dt);

    // Camera follow or auto-orbit
    if (state.followedEntity && state.controls) {
      const p = state.followedEntity.position;
      state.controls.target.lerp(new THREE.Vector3(p.x, 1.5, p.z), 0.1);
    } else if (state.autoOrbit && state.controls) {
      state.controls.autoRotate = true;
      state.controls.autoRotateSpeed = 1.2;
    } else if (state.controls) {
      state.controls.autoRotate = false;
    }

    if (state.controls) state.controls.update();
    updateProjectedLabels();

    if (state.renderer && state.scene && state.camera) {
      state.renderer.render(state.scene, state.camera);
    }
  }

  // Boot Application
  window.addEventListener("DOMContentLoaded", () => {
    initThreeScene();
    bindUIControls();
    pollDashboard();
    setInterval(pollDashboard, 500);
    animate();
  });
})();