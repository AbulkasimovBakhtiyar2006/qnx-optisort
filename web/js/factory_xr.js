/**
 * QNX // OPTISORT XR — High-Fidelity 3D Industrial Sorting Cell & Meta Quest 3S VR Rig
 *
 * - ACES Filmic PBR rendering with soft shadows, industrial hall trusses, epoxy floor,
 *   OSHA hazard perimeter markings, motorized belt drums, optical scanner hood,
 *   pressurized pneumatic manifold, and stencil-marked steel hoppers.
 * - Proper WebXR operator rig (xrRig positioned on the operator catwalk at Z = +1.52m)
 *   with dual Quest 3S laser pointers, 3D hover reticles, and controller haptics.
 * - Isolated top-down Orthographic machine-vision sensor (160x100 RGBA) for zero-cheat CV.
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";

// CC0 HDRI "Industrial Workshop Foundry" by Dimitrios Savva & Jarod Guest, Poly Haven
// (https://polyhaven.com/a/industrial_workshop_foundry). The 1k HDR lights the scene,
// the 4k tone-mapped JPG is the visible hall around the operator.
const HALL_HDR_URL = "./assets/hdri/industrial_workshop_foundry_1k.hdr";
const HALL_JPG_URL = "./assets/hdri/industrial_workshop_foundry_4k.jpg";

// Opt-in: ?xrlayer=1 shows the telemetry wall as a WebXR quad layer, composited by the
// headset at native resolution (sharpest text). Default is the regular in-scene mesh.
const USE_XR_WALL_LAYER = new URLSearchParams(location.search).has("xrlayer");

// Sphere whose lower half is flattened into a floor at `height` below its centre, so an
// equirect photo reads as a room with a real ground instead of an infinite backdrop.
// Same construction as three.js GroundedSkybox (r161+), which our pinned r160 lacks.
function makeGroundedSkybox(map, height, radius, resolution = 96) {
  const geometry = new THREE.SphereGeometry(radius, 2 * resolution, resolution);
  geometry.scale(1, 1, -1);
  const pos = geometry.getAttribute("position");
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    if (v.y < 0) {
      const y1 = (-height * 3) / 2;
      const f = v.y < y1 ? -height / v.y : 1 - (v.y * v.y) / (3 * y1 * y1);
      v.multiplyScalar(f);
      v.toArray(pos.array, 3 * i);
    }
  }
  pos.needsUpdate = true;
  const mesh = new THREE.Mesh(
    geometry,
    // The JPG is already tone-mapped: show it as-is, unfogged
    new THREE.MeshBasicMaterial({ map, depthWrite: false, toneMapped: false, fog: false })
  );
  mesh.position.y = height - 0.01;
  mesh.renderOrder = -1;
  return mesh;
}

// Canvas UI shown in the headset: crisp, true-colour and unaffected by tone mapping or fog.
function makeUiTexture(canvas, renderer) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}

function makeUiMaterial(tex) {
  return new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, fog: false });
}

export class FactoryXR {
  constructor(containerEl, cvOutputCanvas, scopeCanvas, callbacks = {}) {
    this.container = containerEl;
    this.cvOutputCanvas = cvOutputCanvas;
    this.scopeCanvas = scopeCanvas;
    this.callbacks = callbacks;

    this.beltSpeed = 2.4; // m/s
    this.nozzlePositionsX = {
      1: 0.15, // CHUTE 01: METAL
      2: 0.68, // CHUTE 02: POLYMER
      3: 1.21, // CHUTE 03: LI-ION
    };
    this.nozzleApertureHalfM = 0.014; // +-14 mm physical blast window

    this.items = [];
    this.particles = [];
    this.drums = [];
    this.pendingJobs = new Map();
    this.nextSpawnTimer = 0.15;
    this.spawnSeq = 1;

    this.counts = { metal: 0, plastic: 0, hazard: 0, missed: 0 };
    this.vrInteractiveButtons = [];
    this._savedViewport = new THREE.Vector4();

    this._initScene();
    this._buildIndustrialHall();
    this._buildConveyorMachine();
    this._buildOverheadOpticalCamera();
    this._buildVRTelemetryWall();
    this._initXRControllers();

    this.clock = new THREE.Clock();
    window.addEventListener("resize", () => this._onResize());
    if (typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(() => this._onResize());
      this._ro.observe(this.container);
    }
  }

  _initScene() {
    const w = this.container.clientWidth || 720;
    const h = this.container.clientHeight || 420;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x232a35);
    this.scene.fog = new THREE.FogExp2(0x232a35, 0.035);

    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.05, 80);
    this.camera.position.set(0.6, 2.4, 3.35);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = false;
    this.renderer.xr.enabled = true;
    // three.js defaults to maximum fixed foveation, which blurs everything off-centre on Quest.
    this.renderer.xr.setFoveation(0.3);
    // three.js renders WebXR below the Quest's native resolution; 1.35 is the value reported
    // on the three.js forum to make text crisp on Quest 3. Must be set before a session starts.
    this.renderer.xr.setFramebufferScaleFactor(1.35);
    this.container.appendChild(this.renderer.domElement);

    // Image-based lighting so metal reflects a room instead of rendering near-black.
    // It is switched off while the overhead CV sensor renders (see captureOverheadSensorCanvas).
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envMap = pmrem.fromScene(new RoomEnvironment(this.renderer), 0.04).texture;
    this.scene.environment = this.envMap;
    this._loadHallEnvironment(pmrem);

    // Dedicated XR Operator Rig positioned on the catwalk facing the sorting line
    this.xrRig = new THREE.Group();
    this.xrRig.position.set(0.15, 0.0, 1.48);
    this.scene.add(this.xrRig);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0.3, 0.86, 0.0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.maxPolarAngle = Math.PI * 0.485;
    this.controls.minDistance = 1.1;
    this.controls.maxDistance = 6.5;

    // Industrial High-Bay Lighting
    const ambient = new THREE.HemisphereLight(0xdbe6f5, 0x1a1e26, 0.75);
    this.scene.add(ambient);

    // Main overhead inspection spotlight (creates crisp metallic specular peaks for optical sensor)
    const gantrySpot = new THREE.DirectionalLight(0xffffff, 2.6);
    gantrySpot.position.set(-0.65, 4.2, 0.9);
    gantrySpot.castShadow = false;
    this.scene.add(gantrySpot);

    // Warm industrial sodium rim light + cool steel fill
    const warmBay = new THREE.PointLight(0xffb478, 3.2, 9.0);
    warmBay.position.set(1.6, 3.1, 1.2);
    this.scene.add(warmBay);

    const coolBay = new THREE.PointLight(0x8ec5ff, 2.4, 9.0);
    coolBay.position.set(-1.6, 3.0, -1.2);
    this.scene.add(coolBay);
  }

  _loadHallEnvironment(pmrem) {
    new RGBELoader().load(
      HALL_HDR_URL,
      (hdr) => {
        const env = pmrem.fromEquirectangular(hdr).texture;
        hdr.dispose();
        pmrem.dispose();
        this.envMap = env;
        // captureOverheadSensorCanvas clears it during the CV render and restores this.envMap
        this.scene.environment = env;
      },
      undefined,
      () => pmrem.dispose() // keep RoomEnvironment if the HDR is missing
    );

    new THREE.TextureLoader().load(HALL_JPG_URL, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      // Photo taken ~1.7 m above the floor; centred on the workcell, aisle turned to face the rig
      this.skybox = makeGroundedSkybox(tex, 1.7, 30);
      this.skybox.position.x = 0.15;
      this.skybox.position.z = 0.3;
      this.skybox.rotation.y = -Math.PI / 2; // yellow-lined aisle runs away behind the belt
      this.scene.add(this.skybox);
    });
  }

  _makeFloorTexture() {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const ctx = c.getContext("2d");

    ctx.fillStyle = "#12151a";
    ctx.fillRect(0, 0, 512, 512);

    // Subtle concrete aggregate speckle
    for (let i = 0; i < 1400; i++) {
      const v = 16 + ((Math.random() * 16) | 0);
      ctx.fillStyle = `rgb(${v},${v + 2},${v + 5})`;
      ctx.fillRect(Math.random() * 512, Math.random() * 512, 2, 2);
    }

    // Precision expansion joints
    ctx.strokeStyle = "#1c2129";
    ctx.lineWidth = 2;
    for (let p = 0; p <= 512; p += 128) {
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, 512);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(512, p);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(7, 7);
    return tex;
  }

  _makeHazardStripeTexture() {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 32;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#15171a";
    ctx.fillRect(0, 0, 256, 32);
    ctx.fillStyle = "#d99b16";
    for (let x = -32; x < 288; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, 32);
      ctx.lineTo(x + 16, 0);
      ctx.lineTo(x + 30, 0);
      ctx.lineTo(x + 14, 32);
      ctx.closePath();
      ctx.fill();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.repeat.set(8, 1);
    return tex;
  }

  _makeBeltTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 64;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#171a20";
    ctx.fillRect(0, 0, 128, 64);
    // Transverse cleats across the belt, with a faint highlight edge
    for (let x = 0; x < 128; x += 32) {
      ctx.fillStyle = "#23272f";
      ctx.fillRect(x, 0, 6, 64);
      ctx.fillStyle = "#2d323c";
      ctx.fillRect(x, 0, 1, 64);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(12, 1);
    return tex;
  }

  _buildIndustrialHall() {
    this.facilityGroup = new THREE.Group();
    this.scene.add(this.facilityGroup);

    // Sealed epoxy concrete floor
    // Epoxy slab under the workcell only; the HDRI hall supplies the floor beyond it
    const floorTex = this._makeFloorTexture();
    floorTex.repeat.set(2.6, 1.85);
    floorTex.colorSpace = THREE.SRGBColorSpace; // dark epoxy, as painted
    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(8.2, 0.03, 5.8),
      new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: 0.78,
        metalness: 0.12,
      })
    );
    floor.position.set(0.15, -0.016, 0); // top face just below the hazard stripes
    floor.receiveShadow = true;
    this.facilityGroup.add(floor);

    // OSHA safety perimeter hazard border around conveyor workcell
    const stripeMat = new THREE.MeshBasicMaterial({ map: this._makeHazardStripeTexture() });
    const frontLine = new THREE.Mesh(new THREE.PlaneGeometry(4.8, 0.08), stripeMat);
    frontLine.rotation.x = -Math.PI / 2;
    frontLine.position.set(0.15, 0.003, 1.05);
    const backLine = frontLine.clone();
    backLine.position.set(0.15, 0.003, -0.85);
    this.facilityGroup.add(frontLine, backLine);

    // Operator standing platform mat (where Quest 3S user stands in VR)
    const pad = new THREE.Mesh(
      new THREE.BoxGeometry(1.4, 0.025, 0.85),
      new THREE.MeshStandardMaterial({ color: 0x1c2028, metalness: 0.4, roughness: 0.65 })
    );
    pad.position.set(0.15, 0.012, 1.48);
    this.facilityGroup.add(pad);

    // Structural steel H-columns & overhead hall trusses (back wall + far sides only — never occluding front/orbit view)
    const steelColumnMat = new THREE.MeshStandardMaterial({
      color: 0x3b4452,
      metalness: 0.65,
      roughness: 0.42,
    });
    const colGeo = new THREE.BoxGeometry(0.18, 4.4, 0.18);

    // Back-wall columns only at cz = -2.6
    for (const cx of [-3.2, 0.15, 3.5]) {
      const col = new THREE.Mesh(colGeo, steelColumnMat);
      col.position.set(cx, 2.2, -2.6);
      this.facilityGroup.add(col);
    }

    // Far-side columns only at cz = 2.6 (wide clear span across entire front of conveyor & hoppers)
    for (const cx of [-3.6, 3.9]) {
      const col = new THREE.Mesh(colGeo, steelColumnMat);
      col.position.set(cx, 2.2, 2.6);
      this.facilityGroup.add(col);

      // Overhead side cross-beam connecting front-to-back high above workcell
      const sideBeam = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.22, 5.4), steelColumnMat);
      sideBeam.position.set(cx, 4.3, 0.0);
      this.facilityGroup.add(sideBeam);
    }

    // Overhead lateral clear-span roof girders & high-bay LED fixtures
    for (const bz of [-2.6, 0.0, 2.6]) {
      const girder = new THREE.Mesh(new THREE.BoxGeometry(7.68, 0.20, 0.14), steelColumnMat);
      girder.position.set(0.15, 4.3, bz);
      this.facilityGroup.add(girder);
    }
    for (const lx of [-2.4, 0.15, 2.7]) {
      const lamp = new THREE.Mesh(
        new THREE.BoxGeometry(0.55, 0.04, 0.16),
        new THREE.MeshBasicMaterial({ color: 0xfff3e0 })
      );
      lamp.position.set(lx, 4.18, 0.0);
      this.facilityGroup.add(lamp);
    }
  }

  _buildConveyorMachine() {
    const darkSteel = new THREE.MeshStandardMaterial({ color: 0x20252e, metalness: 0.72, roughness: 0.34 });
    const brushedAlum = new THREE.MeshStandardMaterial({ color: 0x6e7887, metalness: 0.82, roughness: 0.26 });
    const safetyOrange = new THREE.MeshStandardMaterial({ color: 0xff5500, metalness: 0.35, roughness: 0.4 });

    // Heavy conveyor chassis & side rails
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(3.76, 0.15, 0.54), darkSteel);
    chassis.position.set(0.0, 0.70, 0);
    chassis.castShadow = true;
    chassis.receiveShadow = true;
    this.facilityGroup.add(chassis);

    const railGeo = new THREE.BoxGeometry(3.80, 0.065, 0.028);
    const railF = new THREE.Mesh(railGeo, brushedAlum);
    railF.position.set(0.0, 0.80, 0.255);
    const railB = new THREE.Mesh(railGeo, brushedAlum);
    railB.position.set(0.0, 0.80, -0.255);
    this.facilityGroup.add(railF, railB);

    // Stanchion legs with floor footplates
    const legGeo = new THREE.BoxGeometry(0.1, 0.68, 0.48);
    const footGeo = new THREE.BoxGeometry(0.18, 0.025, 0.56);
    for (const lx of [-1.68, -0.56, 0.56, 1.68]) {
      const leg = new THREE.Mesh(legGeo, darkSteel);
      leg.position.set(lx, 0.34, 0);
      leg.castShadow = true;
      const foot = new THREE.Mesh(footGeo, brushedAlum);
      foot.position.set(lx, 0.012, 0);
      this.facilityGroup.add(leg, foot);
    }

    // Rotating motorized end drums
    const drumGeo = new THREE.CylinderGeometry(0.085, 0.085, 0.48, 20);
    for (const dx of [-1.86, 1.86]) {
      const drum = new THREE.Mesh(drumGeo, brushedAlum);
      drum.rotation.x = Math.PI / 2;
      drum.position.set(dx, 0.73, 0);
      this.facilityGroup.add(drum);
      this.drums.push(drum);
    }

    // Matte dark rubber belt surface (neutral dark luma ~34 for clean optical contrast)
    const beltMat = new THREE.MeshStandardMaterial({
      color: 0x171a20,
      metalness: 0.04,
      roughness: 0.92,
    });
    // The headset/desktop view gets a scrolling ribbed rubber texture so the belt visibly moves;
    // the CV sensor still sees the plain material its thresholds were tuned on.
    this.beltPlainMat = beltMat;
    this.beltTex = this._makeBeltTexture();
    this.beltViewMat = new THREE.MeshStandardMaterial({
      map: this.beltTex,
      metalness: 0.04,
      roughness: 0.92,
    });
    this.beltMesh = new THREE.Mesh(new THREE.BoxGeometry(3.74, 0.036, 0.46), this.beltViewMat);
    this.beltMesh.position.set(0.0, 0.79, 0);
    this.beltMesh.receiveShadow = true;
    this.facilityGroup.add(this.beltMesh);

    // Edge belt drive teeth (outside central Z optical zone)
    this.beltChevrons = [];
    const toothMat = new THREE.MeshBasicMaterial({ color: 0x363e4c });
    const toothGeo = new THREE.BoxGeometry(0.022, 0.04, 0.028);
    for (let i = 0; i < 20; i++) {
      const x = -1.85 + i * 0.195;
      const t1 = new THREE.Mesh(toothGeo, toothMat);
      const t2 = new THREE.Mesh(toothGeo, toothMat);
      t1.position.set(x, 0.792, -0.215);
      t2.position.set(x, 0.792, 0.215);
      this.facilityGroup.add(t1, t2);
      this.beltChevrons.push(t1, t2);
    }

    // Optical Machine-Vision Scanner Hood at X = -0.70m
    const hoodGroup = new THREE.Group();
    const postGeo = new THREE.BoxGeometry(0.075, 0.86, 0.075);
    const p1 = new THREE.Mesh(postGeo, darkSteel);
    p1.position.set(-0.70, 1.18, -0.30);
    const p2 = new THREE.Mesh(postGeo, darkSteel);
    p2.position.set(-0.70, 1.18, 0.30);
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.11, 0.68), darkSteel);
    bridge.position.set(-0.70, 1.62, 0);
    const accent = new THREE.Mesh(new THREE.BoxGeometry(0.35, 0.022, 0.69), safetyOrange);
    accent.position.set(-0.70, 1.68, 0);

    // Industrial camera body & lens pointing down
    const camBody = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.14, 0.13), brushedAlum);
    camBody.position.set(-0.70, 1.50, 0);
    const camLens = new THREE.Mesh(
      new THREE.CylinderGeometry(0.04, 0.048, 0.06, 16),
      new THREE.MeshStandardMaterial({ color: 0x0d1015, metalness: 0.9, roughness: 0.15 })
    );
    camLens.position.set(-0.70, 1.41, 0);

    // Smoked acrylic side shields
    const shieldMat = new THREE.MeshStandardMaterial({
      color: 0x101820,
      transparent: true,
      opacity: 0.32,
      roughness: 0.1,
    });
    const shield = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.42, 0.012), shieldMat);
    shield.position.set(-0.70, 1.05, 0.28);
    hoodGroup.add(p1, p2, bridge, accent, camBody, camLens, shield);
    this.hoodGroup = hoodGroup;
    this.facilityGroup.add(hoodGroup);

    // Volumetric Optical Trigger Laser Sheet & Belt Line at X = -0.61m
    this.laserLine = new THREE.Mesh(
      new THREE.BoxGeometry(0.007, 0.005, 0.45),
      new THREE.MeshBasicMaterial({ color: 0xff5500 })
    );
    this.laserLine.position.set(-0.61, 0.812, 0);
    this.laserSheet = new THREE.Mesh(
      new THREE.PlaneGeometry(0.44, 0.60),
      new THREE.MeshBasicMaterial({
        color: 0xff5500,
        transparent: true,
        opacity: 0.09,
        side: THREE.DoubleSide,
      })
    );
    this.laserSheet.rotation.y = Math.PI / 2;
    this.laserSheet.position.set(-0.61, 1.11, 0);
    this.facilityGroup.add(this.laserLine, this.laserSheet);

    // Compressed-Air Header Pipe along -Z rail
    const airPipe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.028, 0.028, 1.55, 16),
      brushedAlum
    );
    airPipe.rotation.z = Math.PI / 2;
    airPipe.position.set(0.68, 0.92, -0.35);
    this.facilityGroup.add(airPipe);

    // 3 Pneumatic Solenoid Nozzles + Industrial Steel Recovery Hoppers
    this.nozzleBeacons = {};
    const stations = [
      { id: 1, x: this.nozzlePositionsX[1], color: 0x66b3ff, code: "01 // METAL" },
      { id: 2, x: this.nozzlePositionsX[2], color: 0x2ee59d, code: "02 // POLYMER" },
      { id: 3, x: this.nozzlePositionsX[3], color: 0xff5500, code: "03 // LI-ION" },
    ];

    for (const st of stations) {
      const valve = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.11, 0.12), darkSteel);
      valve.position.set(st.x, 0.89, -0.32);
      const jetTip = new THREE.Mesh(
        new THREE.CylinderGeometry(0.018, 0.026, 0.09, 14),
        brushedAlum
      );
      jetTip.rotation.x = Math.PI / 2;
      jetTip.position.set(st.x, 0.87, -0.25);
      this.facilityGroup.add(valve, jetTip);

      const beacon = new THREE.Mesh(
        new THREE.BoxGeometry(0.042, 0.032, 0.042),
        new THREE.MeshBasicMaterial({ color: st.color })
      );
      beacon.position.set(st.x, 0.97, -0.32);
      this.facilityGroup.add(beacon);
      this.nozzleBeacons[st.id] = { mesh: beacon, baseColor: st.color, resetAt: 0 };

      // Angled galvanized chute & industrial steel hopper at Z = +0.56m
      const chute = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.02, 0.24), brushedAlum);
      chute.rotation.x = 0.42;
      chute.position.set(st.x, 0.68, 0.34);
      this.facilityGroup.add(chute);

      this._createIndustrialHopper(st.x, 0.58, st.color, st.code, false);
    }

    // End-of-line REJECT hopper at X = +2.10m
    this._createIndustrialHopper(2.10, 0.0, 0xff3344, "REJECT // MISS", true);
  }

  _makeStencilLabel(text, accentHex) {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 64;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#14181f";
    ctx.fillRect(0, 0, 256, 64);
    const hex = "#" + accentHex.toString(16).padStart(6, "0");
    ctx.fillStyle = hex;
    ctx.fillRect(0, 0, 10, 64);
    ctx.strokeStyle = "#2c3340";
    ctx.lineWidth = 3;
    ctx.strokeRect(1, 1, 254, 62);
    ctx.fillStyle = "#eef2f8";
    ctx.font = "bold 21px monospace";
    ctx.fillText(text, 22, 40);
    return makeUiTexture(c, this.renderer);
  }

  _createIndustrialHopper(x, z, accentHex, labelText, isReject) {
    const g = new THREE.Group();
    g.position.set(x, 0.27, z);

    const w = isReject ? 0.42 : 0.38;
    const d = isReject ? 0.54 : 0.42;
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x1a1e26,
      metalness: 0.58,
      roughness: 0.46,
    });
    const body = new THREE.Mesh(new THREE.BoxGeometry(w, 0.52, d), bodyMat);
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);

    // Colored top rim
    const rim = new THREE.Mesh(
      new THREE.BoxGeometry(w + 0.02, 0.035, d + 0.02),
      new THREE.MeshStandardMaterial({ color: accentHex, metalness: 0.3, roughness: 0.4 })
    );
    rim.position.y = 0.26;
    g.add(rim);

    // Dark interior cavity
    const cavity = new THREE.Mesh(
      new THREE.PlaneGeometry(w - 0.04, d - 0.04),
      new THREE.MeshBasicMaterial({ color: 0x07080b })
    );
    cavity.rotation.x = -Math.PI / 2;
    cavity.position.y = 0.279;
    g.add(cavity);

    // Front stencil placard facing operator (+Z)
    const placard = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 0.88, 0.11),
      makeUiMaterial(this._makeStencilLabel(labelText, accentHex))
    );
    placard.position.set(0, 0.04, d / 2 + 0.012);
    g.add(placard);

    this.facilityGroup.add(g);
  }

  _buildOverheadOpticalCamera() {
    this.overheadW = 160;
    this.overheadH = 100;

    // Positioned right below camLens (y = 1.36) so the gantry bridge/roof never blocks the belt view
    this.overheadCam = new THREE.OrthographicCamera(-0.40, 0.40, 0.25, -0.25, 0.05, 1.2);
    this.overheadCam.position.set(-0.70, 1.36, 0.0);
    this.overheadCam.up.set(0, 0, -1);
    this.overheadCam.lookAt(-0.70, 0.80, 0.0);

    this.overheadRT = new THREE.WebGLRenderTarget(this.overheadW, this.overheadH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
    });
    this.overheadPixelBuf = new Uint8Array(this.overheadW * this.overheadH * 4);

    this.sensor2DCanvas = document.createElement("canvas");
    this.sensor2DCanvas.width = this.overheadW;
    this.sensor2DCanvas.height = this.overheadH;
    this.sensor2DCtx = this.sensor2DCanvas.getContext("2d");
    this.sensorImgData = this.sensor2DCtx.createImageData(this.overheadW, this.overheadH);
  }

  captureOverheadSensorCanvas() {
    const W = this.overheadW;
    const H = this.overheadH;
    const prevTarget = this.renderer.getRenderTarget();
    const prevXrEnabled = this.renderer.xr.enabled;
    this.renderer.getViewport(this._savedViewport);

    // Hide gantry hood & volumetric laser overlay during raw optical sensor capture
    if (this.hoodGroup) this.hoodGroup.visible = false;
    if (this.laserSheet) this.laserSheet.visible = false;
    if (this.laserLine) this.laserLine.visible = false;
    // Render exactly what the CV thresholds were tuned on: no IBL, plain belt
    this.scene.environment = null;
    this.beltMesh.material = this.beltPlainMat;
    if (this.skybox) this.skybox.visible = false;

    this.renderer.xr.enabled = false;
    this.renderer.setRenderTarget(this.overheadRT);
    this.renderer.render(this.scene, this.overheadCam);
    this.renderer.readRenderTargetPixels(this.overheadRT, 0, 0, W, H, this.overheadPixelBuf);

    if (this.hoodGroup) this.hoodGroup.visible = true;
    if (this.laserSheet) this.laserSheet.visible = true;
    if (this.laserLine) this.laserLine.visible = true;
    this.scene.environment = this.envMap;
    this.beltMesh.material = this.beltViewMat;
    if (this.skybox) this.skybox.visible = true;

    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setViewport(this._savedViewport);
    this.renderer.xr.enabled = prevXrEnabled;

    const dst = this.sensorImgData.data;
    const rowBytes = W * 4;
    for (let y = 0; y < H; y++) {
      const srcOff = (H - 1 - y) * rowBytes;
      const dstOff = y * rowBytes;
      dst.set(this.overheadPixelBuf.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
    this.sensor2DCtx.putImageData(this.sensorImgData, 0, 0);
    return this.sensor2DCanvas;
  }

  _buildVRTelemetryWall() {
    // SCADA screen for the headset. The canvas is painted in 512x256 logical units and
    // rasterised at 3x so text stays sharp at ~2 m in a Quest 3S.
    this.vrWallScale = 3;
    this.vrWallCanvas = document.createElement("canvas");
    this.vrWallCanvas.width = 512 * this.vrWallScale;
    this.vrWallCanvas.height = 256 * this.vrWallScale;
    this.vrWallCtx = this.vrWallCanvas.getContext("2d");
    this._lastVrWallUpdateTs = 0;

    this.vrWallTex = makeUiTexture(this.vrWallCanvas, this.renderer);
    this._paintVRWallCanvas("QNX 8.0 // ENTER VR FOR LIVE HEADSET TELEMETRY", this.counts, false);

    // Just behind the air manifold (2.1 m from the operator rig), tilted toward eye level and
    // offset right so the scanner hood at X = -0.70 does not hide its left edge from the rig.
    const wall = new THREE.Group();
    wall.position.set(0.6, 1.95, -0.62);
    wall.rotation.set(0.1, -0.12, 0, "YXZ");
    this.facilityGroup.add(wall);

    const backing = new THREE.Mesh(
      new THREE.BoxGeometry(2.58, 1.30, 0.05),
      new THREE.MeshStandardMaterial({ color: 0x15181f, metalness: 0.7, roughness: 0.35 })
    );
    backing.position.z = -0.03;
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(2.50, 1.24), makeUiMaterial(this.vrWallTex));
    wall.add(backing, screen);
    this.wallGroup = wall;
    this.wallScreen = screen;
    this.wallScreenMat = screen.material;
    // With ?xrlayer=1 the screen mesh instead writes transparent black, punching a hole in the
    // projection layer so the quad layer composited underneath shows through. It still writes
    // depth, so anything in front of the wall correctly covers the layer.
    this.wallHoleMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.ZeroFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.ZeroFactor,
      toneMapped: false,
      fog: false,
    });
    this.wallLayer = null;
    this._wallLayerDirty = false;

    // Tactile 3D VR Console Buttons (point & click with Meta Quest 3S triggers!)
    const btnDefs = [
      { id: "RESET_STATS", x: -0.34, label: "RESET COUNTERS", accent: "#ff5500" },
      { id: "CYCLE_SPEED", x: 0.29, label: "BELT: 1.5 / 2.4 / 3.4 M/S", accent: "#2ee59d" },
      { id: "CYCLE_STRESS", x: 0.92, label: "CPU LOAD: 0 / 4 / 12", accent: "#f5a623" },
      { id: "CYCLE_FILTER", x: 1.55, label: "OPTICAL FILTER MODE", accent: "#66b3ff" },
    ];

    for (const bd of btnDefs) {
      const c = document.createElement("canvas");
      c.width = 768;
      c.height = 176;
      const ctx = c.getContext("2d");
      ctx.scale(2, 2);
      ctx.fillStyle = "#161a22";
      ctx.fillRect(0, 0, 384, 88);
      ctx.fillStyle = bd.accent;
      ctx.fillRect(0, 0, 12, 88);
      ctx.strokeStyle = "#465065";
      ctx.lineWidth = 4;
      ctx.strokeRect(2, 2, 380, 84);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 22px monospace";
      ctx.fillText(bd.label, 26, 53);

      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(0.59, 0.14),
        makeUiMaterial(makeUiTexture(c, this.renderer))
      );
      mesh.position.set(bd.x, 1.2, -0.6);
      mesh.rotation.set(-0.15, -0.12, 0, "YXZ");
      mesh.userData.vrAction = bd.id;
      this.facilityGroup.add(mesh);
      this.vrInteractiveButtons.push(mesh);
    }
  }

  _paintVRWallCanvas(statusText, counts, includeCanvases = true) {
    const ctx = this.vrWallCtx;
    const S = this.vrWallScale;
    ctx.setTransform(S, 0, 0, S, 0, 0);
    ctx.imageSmoothingQuality = "high";

    ctx.fillStyle = "#0e1118";
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = "#ff5500";
    ctx.fillRect(0, 0, 512, 4);

    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 15px monospace";
    ctx.fillText("QNX 8.0 // OPTISORT XR TELEMETRY", 12, 23);
    ctx.fillStyle = "#c9d1de";
    ctx.font = "12px monospace";
    ctx.fillText(statusText.slice(0, 66), 12, 41);

    ctx.strokeStyle = "#3a4252";
    ctx.lineWidth = 1;
    ctx.strokeRect(11.5, 49.5, 236, 148);
    ctx.strokeRect(259.5, 49.5, 242, 148);

    if (includeCanvases && this.cvOutputCanvas && this.scopeCanvas) {
      ctx.drawImage(this.cvOutputCanvas, 12, 50, 235, 147);
      ctx.drawImage(this.scopeCanvas, 260, 50, 241, 147);
    } else {
      ctx.fillStyle = "#151a24";
      ctx.fillRect(12, 50, 235, 147);
      ctx.fillRect(260, 50, 241, 147);
      ctx.fillStyle = "#9aa4b6";
      ctx.font = "12px monospace";
      ctx.fillText("OPTICAL SENSOR FEED", 58, 128);
      ctx.fillText("KERNEL JITTER SCOPE", 314, 128);
    }

    ctx.font = "bold 13px monospace";
    ctx.fillStyle = "#7cc0ff";
    ctx.fillText(`01 METAL: ${counts.metal}`, 12, 230);
    ctx.fillStyle = "#3ff2a8";
    ctx.fillText(`02 POLYMER: ${counts.plastic}`, 135, 230);
    ctx.fillStyle = "#ff7a33";
    ctx.fillText(`03 LI-ION: ${counts.hazard}`, 268, 230);
    ctx.fillStyle = "#ff5566";
    ctx.fillText(`REJECT: ${counts.missed}`, 400, 230);

    if (this.wallLayer) this._wallLayerDirty = true;
    else this.vrWallTex.needsUpdate = true;
  }

  // WebXR quad layer for the telemetry wall (opt-in via ?xrlayer=1). Called on sessionstart.
  _setupWallLayer() {
    if (!USE_XR_WALL_LAYER) return;
    const xr = this.renderer.xr;
    const session = xr.getSession();
    const binding = xr.getBinding();
    if (!session || !binding || !binding.createQuadLayer || !session.enabledFeatures?.includes("layers")) {
      console.warn("[OptiSort] WebXR layers unavailable, telemetry wall stays an in-scene mesh");
      return;
    }

    // The reference space origin is the xrRig (the XR camera is parented to it)
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    this.wallGroup.updateMatrixWorld(true);
    this.wallGroup.getWorldPosition(p).sub(this.xrRig.position);
    this.wallGroup.getWorldQuaternion(q);

    try {
      this.wallLayer = binding.createQuadLayer({
        space: xr.getReferenceSpace(),
        viewPixelWidth: this.vrWallCanvas.width,
        viewPixelHeight: this.vrWallCanvas.height,
        layout: "mono",
        // Half-extents, as in three.js webxr_vr_layers: the quad spans [-width, width]
        width: 2.5 / 2,
        height: 1.24 / 2,
        transform: new XRRigidTransform(
          { x: p.x, y: p.y, z: p.z },
          { x: q.x, y: q.y, z: q.z, w: q.w }
        ),
      });
      // Layers are composited in order: ours first, three's projection layer on top
      session.updateRenderState({ layers: [this.wallLayer, ...session.renderState.layers] });
    } catch (err) {
      console.warn("[OptiSort] quad layer failed, keeping mesh wall:", err);
      this.wallLayer = null;
      return;
    }
    this.wallScreen.material = this.wallHoleMat;
    this._wallLayerDirty = true;
  }

  _uploadWallLayer() {
    const layer = this.wallLayer;
    if (!layer || !this.renderer.xr.isPresenting) return;
    if (!this._wallLayerDirty && !layer.needsRedraw) return;
    const frame = this.renderer.xr.getFrame();
    if (!frame) return;

    const gl = this.renderer.getContext();
    const sub = this.renderer.xr.getBinding().getSubImage(layer, frame);
    this.renderer.state.bindTexture(gl.TEXTURE_2D, sub.colorTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(
      gl.TEXTURE_2D, 0, sub.viewport.x, sub.viewport.y,
      this.vrWallCanvas.width, this.vrWallCanvas.height,
      gl.RGBA, gl.UNSIGNED_BYTE, this.vrWallCanvas
    );
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.renderer.state.bindTexture(gl.TEXTURE_2D, null);
    this._wallLayerDirty = false;
  }

  updateVRWallOverlay(statusText, counts) {
    if (!this.renderer.xr.isPresenting) return;
    const now = performance.now();
    if (now - this._lastVrWallUpdateTs < 200) return;
    this._lastVrWallUpdateTs = now;
    this._paintVRWallCanvas(statusText, counts, true);
  }

  _initXRControllers() {
    this.raycaster = new THREE.Raycaster();
    this.tempMatrix = new THREE.Matrix4();

    for (let i = 0; i < 2; i++) {
      const ctrl = this.renderer.xr.getController(i);

      // Sleek physical wand housing + precision orange laser pointer ray
      const handle = new THREE.Mesh(
        new THREE.CylinderGeometry(0.016, 0.022, 0.13, 12),
        new THREE.MeshStandardMaterial({ color: 0x222730, metalness: 0.6, roughness: 0.35 })
      );
      handle.rotation.x = Math.PI / 2;
      handle.position.z = 0.05;
      ctrl.add(handle);

      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -2.8),
      ]);
      const rayLine = new THREE.Line(
        lineGeo,
        new THREE.LineBasicMaterial({ color: 0xff5500 })
      );
      ctrl.add(rayLine);

      ctrl.addEventListener("connected", (e) => {
        ctrl.userData.inputSource = e.data;
      });

      ctrl.addEventListener("selectstart", () => {
        this.tempMatrix.identity().extractRotation(ctrl.matrixWorld);
        this.raycaster.ray.origin.setFromMatrixPosition(ctrl.matrixWorld);
        this.raycaster.ray.direction.set(0, 0, -1).applyMatrix4(this.tempMatrix);
        const hits = this.raycaster.intersectObjects(this.vrInteractiveButtons, false);
        if (hits.length > 0 && this.callbacks.onVRButton) {
          // Trigger Meta Quest 3S controller haptic pulse
          const src = ctrl.userData.inputSource;
          if (src && src.gamepad && src.gamepad.hapticActuators && src.gamepad.hapticActuators[0]) {
            try {
              src.gamepad.hapticActuators[0].pulse(0.75, 40);
            } catch (_) {}
          }
          this.callbacks.onVRButton(hits[0].object.userData.vrAction);
        }
      });

      this.xrRig.add(ctrl);
    }

    // Attach camera to xrRig ONLY while presenting in VR so desktop OrbitControls stay unaffected
    this.renderer.xr.addEventListener("sessionstart", () => {
      this.xrRig.add(this.camera);
      this._setupWallLayer();
    });
    this.renderer.xr.addEventListener("sessionend", () => {
      if (this.wallLayer) {
        this.wallLayer = null; // layers die with the session
        this.wallScreen.material = this.wallScreenMat;
        this.vrWallTex.needsUpdate = true;
      }
      this.scene.add(this.camera);
      this.camera.position.set(0.18, 2.05, 2.55);
      this.controls.target.set(0.15, 0.82, 0.05);
      this.controls.update();
    });
  }

  async enterVRSession() {
    if (!navigator.xr) {
      alert(
        "Meta Quest 3S WebXR requires HTTPS! Open https://<MAC_IP>:8443 inside Meta Quest Browser."
      );
      return;
    }
    try {
      const supported = await navigator.xr.isSessionSupported("immersive-vr");
      if (!supported) {
        alert("Immersive VR not detected on this browser. Open https://<MAC_IP>:8443 in Meta Quest 3S Browser.");
        return;
      }
      const session = await navigator.xr.requestSession("immersive-vr", {
        optionalFeatures: ["local-floor", "bounded-floor", ...(USE_XR_WALL_LAYER ? ["layers"] : [])],
      });
      await this.renderer.xr.setSession(session);
    } catch (err) {
      alert("VR session error: " + err.message);
    }
  }

  setBeltSpeed(speedMs) {
    this.beltSpeed = Math.max(1.2, Math.min(3.8, Number(speedMs) || 2.4));
  }

  getDeadlineWindowMs() {
    return (this.nozzleApertureHalfM / this.beltSpeed) * 1000.0;
  }

  resetCounts() {
    this.counts = { metal: 0, plastic: 0, hazard: 0, missed: 0 };
  }

  _disposeItemMesh(obj) {
    obj.traverse((child) => {
      if (child.isMesh) {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      }
    });
  }

  _spawnWasteObject() {
    const r = Math.random();
    let trueType = "PLASTIC";
    const group = new THREE.Group();

    if (r < 0.38) {
      // Sculpted Brushed-Aluminum Can / Steel Rotor (neutral silver + sharp specular sheen)
      trueType = "METAL";
      const alumMat = new THREE.MeshStandardMaterial({
        color: 0xdce2ec,
        metalness: 0.9,
        roughness: 0.13,
      });
      const rimMat = new THREE.MeshStandardMaterial({
        color: 0xf4f7fb,
        metalness: 0.95,
        roughness: 0.08,
      });
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.039, 0.039, 0.105, 20), alumMat);
      body.rotation.z = Math.PI / 2;
      body.castShadow = true;

      const rimL = new THREE.Mesh(new THREE.CylinderGeometry(0.041, 0.041, 0.008, 20), rimMat);
      rimL.rotation.z = Math.PI / 2;
      rimL.position.x = -0.052;
      const rimR = rimL.clone();
      rimR.position.x = 0.052;

      group.add(body, rimL, rimR);
    } else if (r < 0.76) {
      // Sculpted PET Polymer Bottle (translucent body + tapered neck + cap)
      trueType = "PLASTIC";
      const petColor = Math.random() < 0.5 ? 0x0ca6ff : 0x12d67e;
      const petMat = new THREE.MeshStandardMaterial({
        color: petColor,
        metalness: 0.05,
        roughness: 0.22,
      });
      const capMat = new THREE.MeshStandardMaterial({
        color: 0x0b5285,
        metalness: 0.1,
        roughness: 0.4,
      });

      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.038, 0.095, 16), petMat);
      body.rotation.z = Math.PI / 2;
      body.castShadow = true;

      const shoulder = new THREE.Mesh(new THREE.ConeGeometry(0.038, 0.032, 16), petMat);
      shoulder.rotation.z = -Math.PI / 2;
      shoulder.position.x = 0.063;

      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.016, 12), capMat);
      cap.rotation.z = Math.PI / 2;
      cap.position.x = 0.084;

      group.add(body, shoulder, cap);
    } else {
      // Industrial Lithium-Ion Battery Cell Module (high-contrast safety orange casing + dark terminals)
      trueType = "HAZARD";
      const cellMat = new THREE.MeshStandardMaterial({
        color: 0xff4612,
        metalness: 0.2,
        roughness: 0.34,
      });
      const termMat = new THREE.MeshStandardMaterial({
        color: 0x1e222a,
        metalness: 0.8,
        roughness: 0.25,
      });

      const pack = new THREE.Mesh(new THREE.BoxGeometry(0.102, 0.052, 0.074), cellMat);
      pack.castShadow = true;
      const capEnd = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.054, 0.076), termMat);
      capEnd.position.x = 0.048;

      group.add(pack, capEnd);
    }

    const zJitter = (Math.random() - 0.5) * 0.15;
    group.position.set(-1.76, 0.852, zJitter);
    this.facilityGroup.add(group);

    this.items.push({
      uid: this.spawnSeq++,
      trueType,
      mesh: group,
      state: "ON_BELT",
      vx: this.beltSpeed,
      vy: 0,
      vz: 0,
      scheduledJobId: null,
    });
  }

  computeScheduleFromOpticalTrigger(cvTrigger) {
    const nozzleX = this.nozzlePositionsX[cvTrigger.nozzle] || 0.68;
    const distanceM = Math.max(0.05, nozzleX - cvTrigger.measuredBeltX_m);
    const delayUs = Math.round((distanceM / this.beltSpeed) * 1_000_000);

    let nearest = null;
    let bestDx = 0.25;
    for (const it of this.items) {
      if (it.state !== "ON_BELT" || it.scheduledJobId !== null) continue;
      const dx = Math.abs(it.mesh.position.x - cvTrigger.measuredBeltX_m);
      if (dx < bestDx) {
        bestDx = dx;
        nearest = it;
      }
    }

    const jobId = cvTrigger.trackId;
    if (nearest) {
      nearest.scheduledJobId = jobId;
      const opticalErrM = nearest.mesh.position.x - cvTrigger.measuredBeltX_m;
      this.pendingJobs.set(jobId, {
        beltItem: nearest,
        opticalErrM,
        nozzle: cvTrigger.nozzle,
      });
    }

    return {
      item_id: jobId,
      material: cvTrigger.material,
      nozzle: cvTrigger.nozzle,
      delay_us: delayUs,
    };
  }

  /** Belt positions at the moment a frame is captured (for sorts scheduled later by QNX vision). */
  snapshotBeltItems() {
    const out = [];
    for (const it of this.items) {
      if (it.state === "ON_BELT") out.push({ uid: it.uid, x: it.mesh.position.x });
    }
    return out;
  }

  /**
   * A sort decided by the on-target QNX vision: QNX measured the object at measuredX in the frame
   * whose belt snapshot is given, and scheduled the valve for the moment that object reaches the
   * nozzle (frame capture time + travel). Link it to the real belt item so FIRE_NOZZLE can be judged.
   */
  associateRemoteSort(itemId, snapshot, measuredX, nozzle) {
    let best = null;
    let bestDx = 0.25;
    for (const s of snapshot || []) {
      const it = this.items.find((i) => i.uid === s.uid);
      if (!it || it.state !== "ON_BELT" || it.scheduledJobId !== null) continue;
      const dx = Math.abs(s.x - measuredX);
      if (dx < bestDx) {
        bestDx = dx;
        best = { it, x: s.x };
      }
    }
    if (!best) return false;
    best.it.scheduledJobId = itemId;
    this.pendingJobs.set(itemId, {
      beltItem: best.it,
      opticalErrM: best.x - measuredX,
      nozzle,
    });
    return true;
  }

  handleNozzleFire(fireMsg) {
    const nozzleId = fireMsg.nozzle || 1;
    const nozzleX = this.nozzlePositionsX[nozzleId] || 0.15;
    const jitterS = (Number(fireMsg.jitter_us) || 0) * 1e-6;

    this._spawnAirBlast(nozzleX, nozzleId);

    const job = this.pendingJobs.get(fireMsg.item_id);
    this.pendingJobs.delete(fireMsg.item_id);

    let hit = false;
    let missOffsetMm = 0;

    if (job && job.beltItem && job.beltItem.state === "ON_BELT") {
      const offsetM = job.opticalErrM + this.beltSpeed * jitterS;
      missOffsetMm = offsetM * 1000.0;

      if (Math.abs(offsetM) <= this.nozzleApertureHalfM) {
        hit = true;
        const item = job.beltItem;
        item.state = "EJECTING";
        item.mesh.position.x = nozzleX;
        item.vx = this.beltSpeed * 0.14;
        item.vy = 1.42;
        item.vz = 2.35;

        if (nozzleId === 1) this.counts.metal++;
        else if (nozzleId === 2) this.counts.plastic++;
        else this.counts.hazard++;
      }
    }

    const beacon = this.nozzleBeacons[nozzleId];
    if (beacon) {
      beacon.mesh.material.color.setHex(hit ? 0x2ee59d : 0xff3344);
      beacon.resetAt = performance.now() + 250;
    }

    return { hit, missOffsetMm };
  }

  _spawnAirBlast(nozzleX, nozzleId) {
    const color = nozzleId === 1 ? 0x66b3ff : nozzleId === 2 ? 0x2ee59d : 0xff5500;
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(0.075, 0.48, 12, 1, true),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.55,
        side: THREE.DoubleSide,
      })
    );
    cone.rotation.x = Math.PI / 2;
    cone.position.set(nozzleX, 0.87, -0.02);
    this.facilityGroup.add(cone);
    this.particles.push({ mesh: cone, life: 0.16 });
  }

  stepSimulation() {
    const dt = Math.min(this.clock.getDelta(), 0.05);

    for (const d of this.drums) {
      d.rotation.z -= (this.beltSpeed / 0.085) * dt;
    }

    // Belt top face maps U along X: one texture repeat spans 3.74 / repeat.x metres
    this.beltTex.offset.x -= (this.beltSpeed * dt * this.beltTex.repeat.x) / 3.74;
    this.beltTex.offset.x %= 1;

    for (const c of this.beltChevrons) {
      c.position.x += this.beltSpeed * dt;
      if (c.position.x > 1.88) c.position.x -= 3.76;
    }

    this.nextSpawnTimer -= dt;
    if (this.nextSpawnTimer <= 0) {
      this._spawnWasteObject();
      this.nextSpawnTimer = Math.max(0.36, 1.05 / (this.beltSpeed * 0.95));
    }

    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.state === "ON_BELT") {
        it.mesh.position.x += this.beltSpeed * dt;
        if (it.mesh.position.x >= 1.94) {
          it.state = "EJECTING";
          it.vx = this.beltSpeed * 0.34;
          it.vy = 0.18;
          it.vz = 0;
          this.counts.missed++;
        }
      } else if (it.state === "EJECTING") {
        it.vy -= 9.8 * dt;
        it.mesh.position.x += it.vx * dt;
        it.mesh.position.y += it.vy * dt;
        it.mesh.position.z += it.vz * dt;
        it.mesh.rotation.x += 5.2 * dt;
        it.mesh.rotation.y += 3.4 * dt;

        if (it.mesh.position.y < 0.22) {
          this.facilityGroup.remove(it.mesh);
          this._disposeItemMesh(it.mesh);
          this.items.splice(i, 1);
        }
      }
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      p.mesh.material.opacity = Math.max(0, p.life * 3.2);
      p.mesh.scale.setScalar(1.0 + (0.16 - p.life) * 2.4);
      if (p.life <= 0) {
        this.facilityGroup.remove(p.mesh);
        p.mesh.geometry.dispose();
        p.mesh.material.dispose();
        this.particles.splice(i, 1);
      }
    }

    const now = performance.now();
    for (const id of [1, 2, 3]) {
      const b = this.nozzleBeacons[id];
      if (b.resetAt > 0 && now >= b.resetAt) {
        b.mesh.material.color.setHex(b.baseColor);
        b.resetAt = 0;
      }
    }

    if (!this.renderer.xr.isPresenting) {
      this.controls.update();
    }
    this._uploadWallLayer();
    this.renderer.render(this.scene, this.camera);
  }

  // Paused belt: keep the camera usable and the frame fresh without moving anything.
  renderOnly() {
    this.clock.getDelta();
    if (!this.renderer.xr.isPresenting) this.controls.update();
    this._uploadWallLayer();
    this.renderer.render(this.scene, this.camera);
  }

  _onResize() {
    if (this.renderer.xr.isPresenting) return;
    const w = this.container.clientWidth || 720;
    const h = this.container.clientHeight || 420;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }
}
