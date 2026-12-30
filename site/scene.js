/* The ground is the captured machine's memory, all 32,768 pages in order: a
 * column for each page in use, as tall as the page is full, and bare floor for
 * each empty one. Orange columns hold the evidence.
 * motion.js moves the values in `world.at`; this file only draws them. */
window.makeWorld = (canvas, calm) => {
  const { THREE, Reflector, RoomEnvironment, RoundedBoxGeometry } = V;
  const small = Math.min(innerWidth, innerHeight) < 600;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.NeutralToneMapping;
  const BG = new THREE.Color("#fafafa"), CORAL = new THREE.Color("#ff5a26"), BLUE = new THREE.Color("#5ea6ff");
  const scene = new THREE.Scene();
  scene.background = BG;
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.62;
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 80);

  const at = { x: -0.6, y: 3.5, z: 11.4, tx: 0.1, ty: 1.2, tz: 0, open: 0, slip: 0, rise: 0, trays: 0, cord: 0, under: 0, fill: 0, copy: 0, rx: 3, rz: 1.1, wave: 0, shock: 0 };
  const U = { uOpen: { value: 0 }, uSlip: { value: 0 }, uRise: { value: 0 }, uTime: { value: 0 }, uMouse: { value: new THREE.Vector3(99, 0, 99) }, uRift: { value: new THREE.Vector2() }, uTrays: { value: 0 }, uBg: { value: BG }, uSplit: { value: 0 } };

  /* ---- the fault: one zigzag, shared by the shaders and the script -------- */
  const CELL = 0.125, COLS = 256, ROWS = 128;
  const COMMON = `
    uniform float uOpen, uSlip, uRise, uTime, uTrays; uniform vec3 uMouse, uBg; uniform vec2 uRift;
    float tri(float x) { return abs(fract(x) - .5) * 4. - 1.; }
    float fault(float z) { return .42 * tri(z * .21) + .16 * tri(z * .63 + .3); }
    vec2 cell(vec2 p) { return (floor(p / ${CELL}) + .5) * ${CELL}; }
    float sideOf(vec2 p) { return p.x > fault(p.y) ? 1. : -1.; }
    bool onGround(vec2 w) {
      return sideOf(cell(w - vec2(uOpen, uSlip))) > 0. || sideOf(cell(w + vec2(uOpen, uSlip))) < 0.;
    }`;
  const tri = (x) => Math.abs(((x % 1) + 1) % 1 - 0.5) * 4 - 1;
  const fault = (z) => 0.42 * tri(z * 0.21) + 0.16 * tri(z * 0.63 + 0.3);
  // Distance dissolves into the page, so the ground has no edge.
  const FADE = `{ float f = smoothstep(7., 14., length((vW.xz - vec2(0., -1.)) * vec2(.82, 1.)));
      gl_FragColor.rgb = mix(gl_FragColor.rgb, linearToOutputTexel(vec4(uBg, 1.)).rgb, f); }`;

  /* ---- columns ------------------------------------------------------------- */
  const ram = FAULTLINE.ram, hot = new Set(FAULTLINE.evidence_pages);
  // Empty pages lie under the floor and are only built where the fault exposes them.
  const cells = [];
  // Nearest first, so that hidden columns are rejected before they are shaded.
  for (let i = COLS * ROWS - 1; i >= 0; i--) {
    const level = parseInt(ram[i], 16), c = i % COLS, r = Math.floor(i / COLS);
    const x = (c - COLS / 2 + 0.5) * CELL, z = (r - ROWS * 0.62 + 0.5) * CELL, edge = x - fault(z);
    if ((!level && Math.abs(edge) > 0.7) || Math.hypot(x * 0.82, z + 1) > 13) continue;
    cells.push(x, z, hot.has(i) ? 0.85 : level ? 0.03 + level * 0.024 : -0.02, (hot.has(i) ? 2 : 1) * (edge > 0 ? 1 : -1));
  }
  const box = new THREE.BoxGeometry(1, 1, 1), columns = new THREE.InstancedBufferGeometry();
  // Undersides and backs are never seen, so leave those faces out.
  columns.setIndex([...box.index.array.slice(0, 18), ...box.index.array.slice(24, 30)]); columns.attributes.position = box.attributes.position; columns.attributes.normal = box.attributes.normal;
  columns.setAttribute("aCell", new THREE.InstancedBufferAttribute(new Float32Array(cells), 4));
  columns.instanceCount = cells.length / 4;
  const VERT = `
    vec2 home = aCell.xy; float side = sign(aCell.w);
    float h = aCell.z;
    float used = step(0., h);
    h *= smoothstep(0., 1., uRise * 2.4 - length(home) * .11);
    float md = length(home - uMouse.xz);
    h += used * .3 * exp(-md * md * 1.6) * (.75 + .25 * sin(uTime * 3. - md * 5.));
    float rooms = smoothstep(.75, 1.25, length(home - uRift));
    rooms = min(rooms, mix(1., smoothstep(1.35, 1.8, length((home - vec2(-3., 1.)) * vec2(1., 1.1))), uTrays));
    rooms = min(rooms, mix(1., smoothstep(1.35, 1.8, length((home - vec2(3., 1.)) * vec2(1., 1.1))), uTrays));
    h = mix(-.02, h, rooms);
    vec3 transformed = vec3(home.x + position.x * ${(CELL * 0.9).toFixed(4)}, position.y > 0. ? h : (abs(home.x - fault(home.y)) < .8 ? -2.6 : -.06), home.y + position.z * ${(CELL * 0.9).toFixed(4)});
    transformed.xz += side * vec2(uOpen, uSlip);
    vW = transformed; vHot = (abs(aCell.w) - 1.) * rooms;`;
  const patchColumns = (m) => {
    m.onBeforeCompile = (s) => {
      Object.assign(s.uniforms, U);
      s.vertexShader = s.vertexShader.replace("#include <common>", `#include <common>\nattribute vec4 aCell; varying vec3 vW; varying float vHot; ${COMMON}`).replace("#include <begin_vertex>", VERT);
      s.fragmentShader = s.fragmentShader.replace("#include <common>", `#include <common>\nvarying vec3 vW; varying float vHot; ${COMMON}`)
        .replace("#include <emissivemap_fragment>", `
          float deep = (1. - smoothstep(-2.3, -.03, vW.y)) * smoothstep(.02, .35, uOpen);
          totalEmissiveRadiance += mix(vec3(1., .22, .05), vec3(1., .72, .25), deep) * deep * 1.5;
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1., .16, .035), vHot);
          totalEmissiveRadiance += vHot * vec3(1., .17, .03) * (.5 + .2 * sin(uTime * 2.));`)
        .replace("#include <dithering_fragment>", `#include <dithering_fragment>\n${FADE}`);
    };
    return m;
  };
  const ground = new THREE.Mesh(columns, patchColumns(new THREE.MeshStandardMaterial({ color: "#f3f3f4", roughness: 0.42 })));
  ground.frustumCulled = false; ground.receiveShadow = true;
  scene.add(ground);

  /* ---- polished floor: a planar reflection, with shadows laid over it ------ */
  const mirror = new Reflector(new THREE.PlaneGeometry(40, 64), {
    textureWidth: small ? 384 : 768, textureHeight: small ? 384 : 512, multisample: 0, clipBias: 0.002,
    shader: {
      name: "Floor", uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null } },
      vertexShader: "uniform mat4 textureMatrix; varying vec4 vUv; varying vec3 vW; void main() { vUv = textureMatrix * vec4(position, 1.); vec4 w = modelMatrix * vec4(position, 1.); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }",
      fragmentShader: `uniform sampler2D tDiffuse; varying vec4 vUv; varying vec3 vW; ${COMMON}
        void main() {
          if (!onGround(vW.xz)) discard;
          vec2 uv = vUv.xy / vUv.w; vec3 c = vec3(0.); float n = 0.;
          for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) { float w = 1. / (1. + float(i * i + j * j)); c += w * texture2D(tDiffuse, uv + vec2(i, j) * .0021).rgb; n += w; }
          float view = 1. - normalize(cameraPosition - vW).y;
          gl_FragColor = vec4(mix(vec3(.93, .93, .94), c / n, .16 + .5 * view * view), 1.);
          #include <colorspace_fragment>
          ${FADE}
        }`,
    },
  });
  Object.assign(mirror.material.uniforms, U);
  mirror.rotation.x = -Math.PI / 2;
  scene.add(mirror);
  const shade = new THREE.ShadowMaterial({ color: "#2a2440", opacity: 0.2 });
  shade.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, U);
    s.vertexShader = s.vertexShader.replace("void main() {", "varying vec3 vW; void main() { vW = (modelMatrix * vec4(position, 1.)).xyz;");
    s.fragmentShader = s.fragmentShader.replace("void main() {", `varying vec3 vW; ${COMMON} void main() { if (!onGround(vW.xz)) discard;`)
      .replace(/}\s*$/, "gl_FragColor.a *= 1. - smoothstep(6., 12., length(vW.xz)); }");
  };
  const catcher = new THREE.Mesh(new THREE.PlaneGeometry(40, 64), shade);
  catcher.rotation.x = -Math.PI / 2; catcher.position.y = 0.004; catcher.receiveShadow = true;
  scene.add(catcher);

  /* ---- light --------------------------------------------------------------- */
  const sun = new THREE.DirectionalLight("#fff6ec", 2.1);
  sun.position.set(5, 9, 5); sun.castShadow = true; sun.shadow.mapSize.setScalar(small ? 1024 : 2048);
  Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 7, bottom: -7, near: 1, far: 24 });
  sun.shadow.bias = -0.0006; sun.shadow.normalBias = 0.02; sun.shadow.radius = 5;
  scene.add(sun, new THREE.HemisphereLight("#ffffff", "#dfe3f5", 0.55));
  const ember = new THREE.PointLight("#ff6a2a", 0, 9, 1.6);
  scene.add(ember);

  const molten = new THREE.ShaderMaterial({
    side: THREE.DoubleSide, uniforms: U,
    vertexShader: "varying vec3 vW; varying float vAcross; void main() { vAcross = uv.y * 2. - 1.; vW = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
    fragmentShader: `uniform float uTime; uniform vec3 uBg; varying vec3 vW; varying float vAcross;
      void main() { vec2 p = vW.xz * 1.3; float t = uTime * .22, n = 0., a = .5;
        for (int i = 0; i < 4; i++) { p += vec2(sin(p.y * 1.7 + t * 2.), cos(p.x * 1.5 - t)) * .55; n += a * (.5 + .5 * sin(p.x * 1.6 + p.y * 1.2 + t)); p *= 1.8; a *= .55; }
        float heat = clamp(n * .85 + .5 * (1. - abs(vAcross)) - .12, 0., 1.);
        vec3 c = mix(vec3(.98, .27, .08), vec3(1., .62, .2), smoothstep(.25, .7, heat)); c = mix(c, vec3(1., .9, .62), smoothstep(.72, 1., heat));
        gl_FragColor = vec4(mix(c, vec3(.98), smoothstep(6., 11., -vW.z)), 1.); }`,
  });

  // What lies under the ground, and the light that stands in the opening.
  const ribbon = (y0, y1, flat) => {
    // The lava runs further forward than the walls, because a tall phone sees more floor.
    const pos = [], uv = [], index = [], n = flat ? 320 : 160;
    for (let i = 0; i <= n; i++) {
      const z = -9 + (i / n) * (flat ? 30 : 15), x = fault(z);
      flat ? pos.push(x - 2.4, y0, z, x + 2.4, y0, z) : pos.push(x, y0, z, x, y1, z);
      uv.push(i / n, 0, i / n, 1);
      if (i < n) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(index);
    return g;
  };
  scene.add(new THREE.Mesh(ribbon(-2.5, 0, true), molten));
  const glowMaterial = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, uniforms: U,
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
    fragmentShader: `uniform float uTime, uOpen; varying vec2 vUv;
      float n(float x) { return .5 + .5 * sin(x * 31. + uTime * .5) * sin(x * 13. - uTime * .37); }
      void main() { float a = pow(clamp(1. - vUv.y, 0., 1.), 1.8) * (.35 + .65 * n(vUv.x)) * smoothstep(0., .5, uOpen) * .17 * smoothstep(0., .2, vUv.x) * smoothstep(1., .72, vUv.x);
        gl_FragColor = vec4(mix(vec3(1., .42, .16), vec3(1., .82, .5), vUv.y), a); }`,
  });
  const curtains = Array.from({ length: 7 }, (_, i) => { const m = new THREE.Mesh(ribbon(-2.3, 2.1), glowMaterial); m.userData.k = i / 3 - 1; scene.add(m); return m; });

  /* ---- the two programs ----------------------------------------------------- */
  const shiny = (color, more) => new THREE.MeshPhysicalMaterial({ color, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.18, ...more });
  const shadowed = (mesh) => { mesh.castShadow = mesh.receiveShadow = true; return mesh; };
  const tileShape = new RoundedBoxGeometry(0.42, 0.2, 0.42, 4, 0.06);
  const tray = (color) => {
    const g = new THREE.Group();
    g.add(shadowed(new THREE.Mesh(new RoundedBoxGeometry(2.2, 0.26, 2.2, 6, 0.13), shiny("#ffffff"))));
    g.children[0].position.y = 0.13;
    g.userData.tiles = Array.from({ length: 16 }, (_, i) => {
      const t = shadowed(new THREE.Mesh(tileShape, shiny(color)));
      t.position.set((i % 4 - 1.5) * 0.5, 0.33, (Math.floor(i / 4) - 1.5) * 0.5);
      g.add(t);
      return t;
    });
    scene.add(g);
    return g;
  };
  const A = tray("#e9e9ec"), B = tray("#ff6a3d");
  B.userData.tiles.forEach((t) => { t.material.emissive = CORAL; t.material.emissiveIntensity = 0.12; });
  const flyer = shadowed(new THREE.Mesh(tileShape, shiny("#ff6a3d", { emissive: CORAL, emissiveIntensity: 0.5 })));
  scene.add(flyer);
  const EMPTY = new THREE.Color("#e4e4e8"), WAIT = new THREE.Color("#ff6a3d");

  const cordMaterial = new THREE.MeshStandardMaterial({ color: "#ff6a3d", emissive: CORAL, emissiveIntensity: 1.1, roughness: 0.4, transparent: true });
  const cord = new THREE.Mesh(new THREE.BufferGeometry(), cordMaterial), root = new THREE.Mesh(new THREE.BufferGeometry(), cordMaterial.clone());
  root.material.color.set("#1b1b1f"); root.material.emissive.set("#000000");
  const bead = new THREE.Mesh(new THREE.SphereGeometry(0.11, 24, 16), new THREE.MeshBasicMaterial({ color: "#ffffff", toneMapped: false }));
  scene.add(bead);
  scene.add(cord, root);
  const lay = (mesh, points, radius) => { mesh.geometry.dispose(); mesh.geometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 90, radius, 10); };
  const vec = (x, y, z) => new THREE.Vector3(x, y, z);

  /* ---- Rift, who is split by a fault of their own --------------------------- */
  const rift = new THREE.Group(), body = new THREE.Group(), halves = [-1, 1].map((side) => { const g = new THREE.Group(); g.userData.side = side; body.add(g); return g; });
  rift.add(body); scene.add(rift);
  const shape = new THREE.SphereGeometry(1, 96, 64), p = shape.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const [x, y, z] = [p.getX(i), p.getY(i), p.getZ(i)], soft = (v, e) => Math.sign(v) * Math.abs(v) ** e;
    const r = (Math.abs(x) ** 2.7 + Math.abs(y) ** 2.7 + Math.abs(z) ** 2.7) ** (-1 / 2.7), wide = 1 - 0.1 * soft(y * r, 1);
    p.setXYZ(i, x * r * 0.72 * wide, y * r * 0.76, z * r * 0.62 * wide);
  }
  shape.computeVertexNormals();
  const CRACK = "float ct(float x) { return abs(fract(x) - .5) * 4. - 1.; } float crack(float y) { return .085 * ct(y * 1.15 + .1) + .03 * ct(y * 3.3 + .4); }";
  for (const half of halves) {
    const skin = shiny("#ff5c2b", { side: THREE.DoubleSide, sheen: 0.6, sheenColor: new THREE.Color("#ffd2bd"), roughness: 0.34 });
    skin.onBeforeCompile = (s) => {
      s.uniforms.uSplit = U.uSplit;
      s.vertexShader = s.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vL;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvL = position;");
      s.fragmentShader = s.fragmentShader.replace("#include <common>", `#include <common>\nvarying vec3 vL; uniform float uSplit; ${CRACK}`)
        .replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>\nfloat cd = (vL.x - crack(vL.y)) * ${half.userData.side.toFixed(1)}; if (cd < 0.) discard;`)
        .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1., .78, .4) * (smoothstep(.016, .006, cd) * 1.3 + smoothstep(.16, 0., cd) * uSplit * 1.6);\nif (!gl_FrontFacing) totalEmissiveRadiance += vec3(1., .42, .1);");
    };
    skin.customProgramCacheKey = () => `rift${half.userData.side}`;
    half.add(shadowed(new THREE.Mesh(shape, skin)));
    const eye = new THREE.Group(), ball = new THREE.Mesh(new THREE.SphereGeometry(0.135, 40, 32), shiny("#141318", { roughness: 0.08 }));
    ball.scale.set(0.86, 1.18, 0.5);
    const spark = new THREE.Mesh(new THREE.SphereGeometry(0.036, 16, 12), new THREE.MeshBasicMaterial({ color: "#fff" })), dot = spark.clone();
    spark.position.set(0.035, 0.065, 0.062); dot.scale.setScalar(0.5); dot.position.set(-0.035, -0.05, 0.066);
    eye.add(ball, spark, dot); eye.position.set(half.userData.side * 0.27, 0.16, 0.585);
    half.userData.eye = eye; half.add(eye);
    const cheek = new THREE.Mesh(new THREE.SphereGeometry(0.075, 24, 16), new THREE.MeshStandardMaterial({ color: "#ff9c86", roughness: 0.7 }));
    cheek.scale.set(1.15, 0.62, 0.2); cheek.position.set(half.userData.side * 0.46, -0.05, 0.545); cheek.rotation.y = half.userData.side * 0.35; half.add(cheek);
    const arm = new THREE.Group(), limb = shadowed(new THREE.Mesh(new THREE.CapsuleGeometry(0.095, 0.2, 8, 20), shiny("#ff5c2b")));
    limb.position.y = -0.17; arm.add(limb); arm.position.set(half.userData.side * 0.7, -0.06, 0.08); half.userData.arm = arm; half.add(arm);
    const foot = shadowed(new THREE.Mesh(new THREE.SphereGeometry(0.2, 32, 20), shiny("#e2440f")));
    foot.scale.set(1, 0.62, 1.25); foot.position.set(half.userData.side * 0.32, 0.12, 0.1); half.userData.foot = foot; rift.add(foot);
  }
  const core = new THREE.Mesh(shape, new THREE.MeshBasicMaterial({ color: "#ffc861", toneMapped: false }));
  core.scale.setScalar(0.8); body.add(core);

  /* ---- drawing --------------------------------------------------------------- */
  const mouse = { x: 0, y: 0, sx: 0, sy: 0, live: false }, ray = new THREE.Raycaster(), plane = new THREE.Plane(vec(0, 1, 0), 0), hit = vec(99, 0, 99);
  addEventListener("pointermove", (e) => { mouse.x = (e.clientX / innerWidth) * 2 - 1; mouse.y = 1 - (e.clientY / innerHeight) * 2; mouse.live = e.pointerType !== "touch"; }, { passive: true });
  let ratio = Math.min(devicePixelRatio || 1, small ? 1.5 : 1.4), far = 1;
  const size = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    renderer.setPixelRatio(ratio); renderer.setSize(w, h, false);
    camera.aspect = w / h; far = Math.max(1, 1.45 / Math.max(camera.aspect, 0.72)); camera.updateProjectionMatrix();
  };
  addEventListener("resize", size); size();

  let blink = 2, jump = 0, split = 0, splitV = 0, slow = 0, last = performance.now(), running = true;
  const born = last;
  const tagA = document.getElementById("tag-a"), tagB = document.getElementById("tag-b"), spot = vec(0, 0, 0);
  const pin = (tag, x, y, z, show) => { spot.set(x, y, z).project(camera); tag.style.opacity = show; tag.style.transform = `translate(${((spot.x + 1) / 2) * innerWidth}px, ${((1 - spot.y) / 2) * innerHeight}px) translate(-50%, -100%)`; };
  const draw = () => {
    const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000), t = calm ? 1 : now / 1000;
    // If this machine can't keep up, draw fewer pixels rather than fewer frames.
    slow = slow * 0.96 + (now - last > 21 ? 1 : 0) * 0.04; last = now;
    if (now - born < 3000) slow = 0; // shaders are still compiling
    if (slow > 0.5 && ratio > 0.75) { ratio *= 0.82; slow = 0; size(); }
    const ease = 1 - Math.exp(-dt * 5);
    mouse.sx += (mouse.x - mouse.sx) * ease; mouse.sy += (mouse.y - mouse.sy) * ease;

    camera.position.set(at.x * 1 + mouse.sx * 0.35, at.y * (0.6 + far * 0.4) + mouse.sy * 0.18, at.tz + (at.z - at.tz) * far);
    camera.lookAt(at.tx, at.ty + (far > 1.2 ? 1.9 * (1 - at.trays) * (1 - (at.name || 0)) : 0), at.tz);
    U.uTime.value = t; U.uOpen.value = at.open; U.uSlip.value = at.slip; U.uRise.value = at.rise; U.uTrays.value = at.trays;
    if (mouse.live && !calm) { ray.setFromCamera({ x: mouse.sx, y: mouse.sy }, camera); if (ray.ray.intersectPlane(plane, spot)) hit.lerp(spot, hit.x > 90 ? 1 : ease); }
    U.uMouse.value.copy(hit);
    for (const c of curtains) { c.visible = at.open > 0.02; c.position.x = c.userData.k * at.open * 0.8; }
    ember.intensity = Math.min(1, at.open) * 13; ember.position.set(fault(0.6), -0.5, 0.6);

    // programs
    const s = at.trays, ax = -3 - at.open, bx = 3 + at.open;
    A.visible = B.visible = s > 0.01;
    A.position.set(ax, (s - 1) * 0.9, 1 - at.slip); B.position.set(bx, (s - 1) * 0.9, 1 + at.slip);
    A.userData.tiles.forEach((tile, i) => {
      const full = Math.min(1, Math.max(0, at.fill * 4 - i)), waiting = i === Math.min(3, Math.floor(at.fill * 4)) && at.fill > 0;
      tile.material.color.copy(EMPTY).lerp(BLUE, full);
      tile.position.y = 0.27 + full * 0.08;
      if (waiting && full < 1) { tile.material.color.lerp(WAIT, 0.55 + 0.45 * Math.sin(t * 5)); tile.position.y += 0.03 * Math.sin(t * 5); }
    });
    const f = at.copy % 1, going = at.copy > 0.001 && at.copy < 2.999, from = B.userData.tiles[Math.floor(at.copy) % 16], to = A.userData.tiles[Math.floor(at.copy) % 16];
    flyer.visible = going && s > 0.5;
    if (going) {
      const e = f * f * (3 - 2 * f);
      flyer.position.set(bx + from.position.x + (ax + to.position.x - bx - from.position.x) * e, 0.45 + Math.sin(f * Math.PI) * 2, 1 + from.position.z + (to.position.z - from.position.z) * e);
      flyer.rotation.z = f * Math.PI * 2;
    }
    cord.visible = at.cord > 0.01; root.visible = at.under > 0.01;
    if (cord.visible) { lay(cord, [vec(ax + 0.9, 0.3, 1), vec(ax * 0.5, 1.65, 0.6), vec(0, 2.12, 0.3), vec(bx * 0.5, 1.65, 0.6), vec(bx - 0.9, 0.3, 1)], 0.035); cordMaterial.opacity = at.cord; }
    if (root.visible) { lay(root, [vec(ax, -0.2, 2 - at.slip), vec(ax * 0.5, -0.45, 2.2), vec(0, -0.3 + Math.sin(t * 1.4) * 0.05, 2.3), vec(bx * 0.5, -0.45, 2.2), vec(bx, -0.2, 2 + at.slip)], 0.055); root.geometry.setDrawRange(0, Math.floor(root.geometry.index.count * at.under)); }
    bead.visible = at.under > 0.99;
    if (bead.visible) root.geometry.parameters.path.getPointAt((t * 0.22) % 1, bead.position);

    // Rift
    const target = Math.max(at.shock, jump > 0 ? 0.35 : 0);
    splitV += ((target - split) * 120 - splitV * 11) * dt; split += splitV * dt;
    const gap = Math.max(0, split), breathe = Math.sin(t * 2.1) * 0.014, rx = at.rx * (far > 1.2 ? 0.42 : 1);
    jump = Math.max(0, jump - dt * 1.5);
    const hop = Math.sin(jump * Math.PI) * 0.55;
    rift.position.set(rx, hop, at.rz); U.uRift.value.set(rx, at.rz); U.uSplit.value = gap;
    const look = Math.atan2(mouse.sx * 3 - (rx - at.tx) * 0.35, 3.4);
    body.rotation.set(-mouse.sy * 0.14, look * 0.75, Math.sin(t * 1.3) * 0.02);
    body.position.y = 0.92 + breathe * 2; body.scale.set(1 - breathe, 1 + breathe + hop * 0.08, 1 - breathe);
    blink -= dt; if (blink < 0) blink = 2.4 + Math.random() * 3;
    const lid = calm ? 1 : Math.min(1, Math.abs(blink - 0.09) / 0.09 + 0.06), wide = 1 + gap * 0.35;
    halves.forEach((half) => {
      const d = half.userData.side;
      half.position.set(d * gap * 0.28, d * gap * 0.1, 0); half.rotation.z = -d * gap * 0.12;
      half.userData.eye.scale.set(wide, lid * wide, 1);
      half.userData.eye.position.x = d * 0.27 + look * 0.05; half.userData.eye.position.y = 0.16 + mouse.sy * 0.03;
      half.userData.arm.rotation.z = d * (0.3 + gap * 1.5) + (d > 0 ? at.wave * (2.1 + Math.sin(t * 7) * 0.28) : 0);
      half.userData.foot.position.x = d * (0.32 + gap * 0.28);
    });
    core.scale.setScalar(0.8 + Math.sin(t * 5) * 0.01);

    const labels = Math.max(0, s * 2 - 1) * (1 - Math.min(1, at.name || 0));
    pin(tagA, ax, 1.02, 1, labels); pin(tagB, bx, 1.02, 1, labels);
    renderer.render(scene, camera);
  };
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); running = false; });
  const loop = () => { if (running && world.on && !document.hidden) draw(); else last = performance.now(); requestAnimationFrame(loop); };
  const world = { at, on: true, draw, start: () => requestAnimationFrame(loop), poke: () => { jump = 1; },
    over: (x, y) => { ray.setFromCamera({ x: (x / innerWidth) * 2 - 1, y: 1 - (y / innerHeight) * 2 }, camera); return ray.intersectObject(rift, true).length > 0; } };
  return world;
};
