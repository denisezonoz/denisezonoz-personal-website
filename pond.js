// Cherry Blossom Pond
// ------------------------------------------------------------------
// A light blue pond seen from above. The water ripples under the cursor
// and bends the pond floor beneath it, sunlight caustics shimmer on the
// bottom, cherry blossom branches hang over the edges, petals land and
// drift, and swans glide around. On the home page each swan carries one
// of the site's links.
//
// Two canvases:
//   #pond-water   (WebGL)  pond floor + refraction + caustics + sparkle
//   #pond-surface (2D)     petals, swans, overhanging branches
// The ripple simulation itself runs on the CPU on a small grid and is
// uploaded to the GPU as a texture every frame.

(function () {
  'use strict';

  var isHome = document.body.classList.contains('home');
  var ASSET_VERSION = '6'; // bump when images change so browsers don't show old cached copies
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- canvases ----------
  var waterCanvas = document.createElement('canvas');
  var surfaceCanvas = document.createElement('canvas');
  waterCanvas.id = 'pond-water';
  surfaceCanvas.id = 'pond-surface';
  [waterCanvas, surfaceCanvas].forEach(function (c) {
    c.className = 'pond-layer';
    c.setAttribute('aria-hidden', 'true');
  });
  document.body.prepend(surfaceCanvas);
  document.body.prepend(waterCanvas);
  var sctx = surfaceCanvas.getContext('2d');

  // ---------- ripple simulation settings ----------
  var CELL = 4;          // screen px per simulation cell
  var DAMPING = 0.984;   // closer to 1 = ripples last longer

  var W, H, dpr, waterScale, cols, rows;
  var cur, prev, waveBytes;
  var floorCanvas;
  // All shadows (branch + swans) are drawn at full strength into this small
  // layer, then laid over the pond once at low opacity. Drawing them straight
  // onto the pond would darken the spots where slices overlap (stripes), and
  // the low resolution softens the shadow edges for free.
  var shadowLayer = document.createElement('canvas');
  var shctx = shadowLayer.getContext('2d');
  var SHADOW_RES = 0.35;
  var blossomSpots = [];
  var petals = [], swans = [];
  var frame = 0;
  var pointer = { x: -9999, y: -9999, lastX: null, lastY: null };

  function rand(a, b) { return a + Math.random() * (b - a); }
  var seed = 11;
  function seeded() { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }

  // ==================================================================
  // WebGL water
  // ==================================================================

  var gl = null, prog, uni = {}, floorTex, waveTex;
  try {
    gl = waterCanvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false });
  } catch (e) { gl = null; }

  var VERT = [
    'attribute vec2 aPos;',
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'varying vec2 vUv;',
    'uniform sampler2D uFloor;',
    'uniform sampler2D uWave;',
    'uniform vec2 uRes;',
    'uniform vec2 uWaveScale;',
    'uniform vec2 uWaveOffset;',
    'uniform float uTime;',
    '',
    // sunlight caustics (iterated sine pattern)
    'float caustic(vec2 p, float time) {',
    '  vec2 i = p;',
    '  float c = 1.0;',
    '  float inten = 0.005;',
    '  for (int n = 0; n < 4; n++) {',
    '    float t = time * (1.0 - (3.5 / float(n + 1)));',
    '    i = p + vec2(cos(t - i.x) + sin(t + i.y), sin(t - i.y) + cos(t + i.x));',
    '    c += 1.0 / length(vec2(p.x / (sin(i.x + t) / inten), p.y / (cos(i.y + t) / inten)));',
    '  }',
    '  c /= 4.0;',
    '  c = 1.17 - pow(c, 1.4);',
    '  return pow(abs(c), 8.0);',
    '}',
    '',
    'void main() {',
    '  vec2 wuv = vUv * uWaveScale + uWaveOffset;',
    '  vec3 w = texture2D(uWave, wuv).rgb;',
    '  vec2 n = (w.rg * 255.0 - 128.0) / 127.0;',      // water slope, -1..1
    '',
    '  vec2 refr = n * 16.0 / uRes;',                    // bend the floor
    '  vec3 floorCol = texture2D(uFloor, vUv + refr).rgb;',
    '',
    '  float aspect = uRes.x / uRes.y;',
    '  vec2 cp = vec2(vUv.x * aspect, vUv.y) * 7.0 - 250.0 + n * 0.35;',
    '  float c = caustic(cp, uTime * 0.35 + 23.0);',
    '  vec3 col = floorCol + c * vec3(0.55, 0.78, 0.85) * 0.16;',
    '',
    '  // light blue water over the floor, a touch deeper towards the bottom',
    '  vec3 tint = mix(vec3(0.74, 0.92, 0.98), vec3(0.56, 0.82, 0.93), vUv.y);',
    '  col = mix(col, tint, 0.34);',
    '',
    '  // light from the top-left: slopes facing it brighten, others darken',
    '  float shade = -(n.x + n.y) * 0.18;',
    '  float spec = pow(clamp(-(n.x * 0.6 + n.y * 0.8), 0.0, 1.0), 2.2) * 0.85;',
    '  col += shade + spec;',
    '',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

  function compile(type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(s));
    }
    return s;
  }

  function makeTexture() {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  function initGL() {
    prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);

    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    ['uFloor', 'uWave', 'uRes', 'uWaveScale', 'uWaveOffset', 'uTime'].forEach(function (name) {
      uni[name] = gl.getUniformLocation(prog, name);
    });
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    floorTex = makeTexture();
    waveTex = makeTexture();
    gl.uniform1i(uni.uFloor, 0);
    gl.uniform1i(uni.uWave, 1);
  }

  if (gl) {
    try { initGL(); } catch (e) { gl = null; }
  }
  var wctx = gl ? null : waterCanvas.getContext('2d'); // fallback: flat floor, no refraction

  // ==================================================================
  // Setup / resize
  // ==================================================================

  function resize() {
    W = window.innerWidth;
    H = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    waterScale = Math.min(dpr, 1.25); // the water is soft anyway; keep the GPU work light

    waterCanvas.width = Math.round(W * waterScale);
    waterCanvas.height = Math.round(H * waterScale);
    surfaceCanvas.width = Math.round(W * dpr);
    surfaceCanvas.height = Math.round(H * dpr);
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    shadowLayer.width = Math.max(1, Math.round(W * SHADOW_RES));
    shadowLayer.height = Math.max(1, Math.round(H * SHADOW_RES));

    cols = Math.ceil(W / CELL) + 2;
    rows = Math.ceil(H / CELL) + 2;
    cur = new Float32Array(cols * rows);
    prev = new Float32Array(cols * rows);
    waveBytes = new Uint8Array(cols * rows * 4);
    waveBytes.fill(128); // 128 = flat water

    buildBranches();
    buildFloor();
    placeSwans();

    if (gl) {
      gl.viewport(0, 0, waterCanvas.width, waterCanvas.height);
      uploadFloor();
      gl.uniform2f(uni.uRes, W, H);
      gl.uniform2f(uni.uWaveScale, (W / CELL) / cols, (H / CELL) / rows);
      gl.uniform2f(uni.uWaveOffset, 1 / cols, 1 / rows);
    }
  }

  // When the page is opened straight from disk (file://), browsers won't let
  // WebGL read a canvas that has images drawn into it. In that case the floor
  // is redrawn without the image-based details (branch shadow, sunken petals).
  var floorImagesBlocked = false;
  function uploadFloor() {
    if (!gl) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, floorTex);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, floorCanvas);
    } catch (e) {
      if (floorImagesBlocked) return;
      floorImagesBlocked = true;
      floorCanvas = null; // a blocked canvas stays blocked, so start a fresh one
      buildFloor();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, floorCanvas);
    }
  }

  // ==================================================================
  // Ripples
  // ==================================================================

  function disturb(x, y, radius, strength) {
    var cx = Math.round(x / CELL) + 1;
    var cy = Math.round(y / CELL) + 1;
    for (var dy = -radius; dy <= radius; dy++) {
      for (var dx = -radius; dx <= radius; dx++) {
        var px = cx + dx, py = cy + dy;
        if (px < 1 || py < 1 || px >= cols - 1 || py >= rows - 1) continue;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d > radius) continue;
        cur[py * cols + px] += strength * (1 - d / (radius + 1));
      }
    }
  }

  function stepWater() {
    for (var y = 1; y < rows - 1; y++) {
      var row = y * cols;
      for (var x = 1; x < cols - 1; x++) {
        var i = row + x;
        prev[i] = ((cur[i - 1] + cur[i + 1] + cur[i - cols] + cur[i + cols]) * 0.5 - prev[i]) * DAMPING;
      }
    }
    var t = cur; cur = prev; prev = t;
  }

  // pack the water slopes into a texture for the shader
  function uploadWave() {
    var b = waveBytes;
    for (var y = 1; y < rows - 1; y++) {
      var row = y * cols;
      for (var x = 1; x < cols - 1; x++) {
        var i = row + x, p = i * 4;
        var sx = (cur[i + 1] - cur[i - 1]) * 0.9;
        var sy = (cur[i + cols] - cur[i - cols]) * 0.9;
        b[p] = sx > 127 ? 255 : sx < -128 ? 0 : 128 + sx;
        b[p + 1] = sy > 127 ? 255 : sy < -128 ? 0 : 128 + sy;
      }
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, waveTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, b);
  }

  function slopeAt(x, y) {
    var cx = Math.round(x / CELL) + 1;
    var cy = Math.round(y / CELL) + 1;
    if (cx < 2 || cy < 2 || cx >= cols - 2 || cy >= rows - 2) return { x: 0, y: 0 };
    var i = cy * cols + cx;
    return { x: cur[i + 1] - cur[i - 1], y: cur[i + cols] - cur[i - cols] };
  }

  function drawWater(time) {
    if (gl) {
      uploadWave();
      gl.uniform1f(uni.uTime, time * 0.001);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      wctx.setTransform(1, 0, 0, 1, 0, 0);
      wctx.drawImage(floorCanvas, 0, 0, waterCanvas.width, waterCanvas.height);
      wctx.fillStyle = 'rgba(190, 234, 248, 0.38)';
      wctx.fillRect(0, 0, waterCanvas.width, waterCanvas.height);
    }
  }

  // ==================================================================
  // The pond floor (drawn once per resize, then refracted by the shader)
  // ==================================================================

  function buildFloor() {
    floorCanvas = floorCanvas || document.createElement('canvas');
    floorCanvas.width = W;
    floorCanvas.height = H;
    var f = floorCanvas.getContext('2d');
    seed = 3;

    if (imgReady(floorImg) && !floorImagesBlocked) {
      // the pond floor image, scaled to cover the screen
      var k = Math.max(W / floorImg.naturalWidth, H / floorImg.naturalHeight);
      var fw = floorImg.naturalWidth * k, fh = floorImg.naturalHeight * k;
      f.drawImage(floorImg, (W - fw) / 2, (H - fh) / 2, fw, fh);
    } else {
      // stand-in until the image arrives: pale sandy aqua
      var g = f.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, '#e3f2f1');
      g.addColorStop(1, '#cfe6ea');
      f.fillStyle = g;
      f.fillRect(0, 0, W, H);
    }

    // sunken petals resting on the bottom
    for (var q = 0; q < 14; q++) {
      f.save();
      f.translate(seeded() * W, seeded() * H);
      f.rotate(seeded() * Math.PI * 2);
      f.globalAlpha = 0.45 + seeded() * 0.3;
      var ps = 4 + seeded() * 3, pq = Math.floor(seeded() * 4);
      if (imgReady(petalImg) && !floorImagesBlocked) {
        drawPetalSprite(f, pq, ps);
      } else {
        f.fillStyle = ['#f6c9d6', '#f1b9ca', '#f8dbe3'][pq % 3];
        petalPath(f, 0, 0, ps);
        f.fill();
      }
      f.restore();
    }

    // the branch casts a soft, deep shadow onto the floor (which the ripples then bend)
    if (treeShadow && !floorImagesBlocked) {
      f.save();
      f.globalAlpha = 0.2;
      f.imageSmoothingEnabled = true;
      f.translate(W * 0.035, H * 0.07); // offset = sun from the top-left
      treeTransform(f);
      f.drawImage(treeShadow, 0, 0, tree.w, tree.h);
      f.restore();
    }
  }

  // ==================================================================
  // The cherry blossom branch hanging over the pond
  // ------------------------------------------------------------------
  // The branch and petals are images made with Figma AI
  // (images/cherry-branch.png, images/petals.png). To make the branch
  // move like something alive rather than a stiff picture, it's drawn in
  // thin vertical slices: slices near the trunk barely move, slices near
  // the tips move the most, and a slow wave travels out along the branch,
  // the same way a fish's body bends towards its tail.
  // ==================================================================

  var treeImg = new Image();
  var petalImg = new Image();
  var floorImg = new Image();
  var swanImg = new Image();
  var treeShadow = null, petalShadow = null, swanShadow = null;
  var swanParts = null, swanShadowParts = null;
  var tree = null;
  var TREE_SLICES = 32;
  // where the branch is inside the image, as fractions of its width/height
  var BRANCH_BASE = [0.99, 0.03];  // thick end, top-right
  var BRANCH_TIP = [0.02, 0.93];   // thinnest twig, bottom-left

  function imgReady(img) { return img.complete && img.naturalWidth > 0; }

  function buildBranches() {
    blossomSpots = [];
    var small = W < 700;
    var aspect = imgReady(treeImg) ? treeImg.naturalHeight / treeImg.naturalWidth : 2 / 3;
    var w = small ? W * 1.05 : Math.min(W * (isHome ? 0.52 : 0.42), 840);
    tree = {
      w: w,
      h: w * aspect,
      ax: W + w * 0.02,                  // the thick end sits just past the top-right corner
      ay: w * aspect * 0.05,
      angle: small ? 0.16 : 0.3,         // tilted so the branch runs along the top of the pond
      amp: small ? 5 : 8                 // how far the tips sway, in px
    };

    // petals fall from points along the branch
    seed = 17;
    for (var k = 0; k < 28; k++) {
      var t = 0.12 + (k / 28) * 0.88;
      var ix = (BRANCH_BASE[0] + (BRANCH_TIP[0] - BRANCH_BASE[0]) * t + (seeded() - 0.5) * 0.12) * tree.w;
      var iy = (BRANCH_BASE[1] + (BRANCH_TIP[1] - BRANCH_BASE[1]) * t + (seeded() - 0.5) * 0.16) * tree.h;
      blossomSpots.push(treeToScreen(ix, iy));
    }

    treeShadow = imgReady(treeImg) ? silhouette(treeImg, 1 / 6, 'rgb(20, 72, 102)') : null;
    petalShadow = imgReady(petalImg) ? silhouette(petalImg, 1, 'rgb(20, 72, 102)') : null;
    if (imgReady(swanImg)) {
      swanParts = splitSwan(swanImg);
      var sil = silhouette(swanImg, 1 / 5, 'rgb(20, 72, 102)');
      swanShadowParts = splitSwan(sil);
      swanShadow = sil;
    } else {
      swanParts = swanShadowParts = swanShadow = null;
    }
  }

  // a dark, soft copy of an image, used for shadows
  function silhouette(img, scale, color) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    var g = c.getContext('2d');
    g.drawImage(img, 0, 0, c.width, c.height);
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = color;
    g.fillRect(0, 0, c.width, c.height);
    return c;
  }

  // position the drawing context so (0,0) is the top-left of the branch image
  function treeTransform(ctx) {
    ctx.translate(tree.ax, tree.ay);
    ctx.rotate(tree.angle);
    ctx.translate(-BRANCH_BASE[0] * tree.w, -BRANCH_BASE[1] * tree.h);
  }

  function treeToScreen(ix, iy) {
    var dx = ix - BRANCH_BASE[0] * tree.w, dy = iy - BRANCH_BASE[1] * tree.h;
    var c = Math.cos(tree.angle), s = Math.sin(tree.angle);
    return { x: tree.ax + dx * c - dy * s, y: tree.ay + dx * s + dy * c };
  }

  // how far each slice is pushed at a given moment
  function bendOffsets(time, lag) {
    var t = time * 0.001 - lag;
    var gust = 0.65 + 0.35 * Math.sin(t * 0.21) * Math.sin(t * 0.13 + 1.3); // breeze rises and falls
    var out = [];
    for (var i = 0; i < TREE_SLICES; i++) {
      var u = (i + 0.5) / TREE_SLICES;
      var d = (BRANCH_BASE[0] - u) / (BRANCH_BASE[0] - BRANCH_TIP[0]); // 0 at the trunk, 1 at the tip
      d = Math.max(0, Math.min(1, d));
      var reach = Math.pow(d, 1.7) * tree.amp * gust;
      out.push({
        x: reach * 0.35 * Math.sin(t * 0.7 - d * 1.6),
        y: reach * (Math.sin(t * 0.9 - d * 2.4) + 0.3 * Math.sin(t * 2.3 - d * 5.0))
      });
    }
    return out;
  }

  function drawSliced(ctx, img, offsets) {
    var iw = img.width, ih = img.height;
    var sw = iw / TREE_SLICES, dw = tree.w / TREE_SLICES;
    for (var i = 0; i < TREE_SLICES; i++) {
      var sx = i * sw;
      var w = Math.min(sw + 1, iw - sx);  // 1px overlap hides the seams
      ctx.drawImage(img, sx, 0, w, ih, i * dw + offsets[i].x, offsets[i].y, dw * (w / sw), tree.h);
    }
  }

  function drawTree(time) {
    if (!tree || !imgReady(treeImg)) return;
    var still = reduceMotion ? 0 : time;

    sctx.save();
    treeTransform(sctx);
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    drawSliced(sctx, treeImg, bendOffsets(still, 0));
    sctx.restore();
  }

  // shadow on the water: offset away from the sun, and it trails the branch slightly
  function drawTreeShadow(time) {
    if (!tree || !treeShadow) return;
    shctx.save();
    shctx.translate(W * 0.014, H * 0.03);
    treeTransform(shctx);
    drawSliced(shctx, treeShadow, bendOffsets(reduceMotion ? 0 : time, 0.12));
    shctx.restore();
  }

  // one of the four photographed petals in images/petals.png (a 2x2 grid)
  function drawPetalSprite(ctx, index, size, source) {
    var img = source || petalImg;
    var cell = img.width / 2;
    var d = size * 3.4;
    ctx.drawImage(img, (index % 2) * cell, Math.floor(index / 2) * cell, cell, cell, -d / 2, -d / 2, d, d);
  }

  // cherry blossom petal: rounded, with a little notch at the tip
  function petalPath(c, x, y, s) {
    c.beginPath();
    c.moveTo(x, y + s);
    c.bezierCurveTo(x - s, y + s * 0.4, x - s * 0.85, y - s * 0.85, x - s * 0.22, y - s);
    c.lineTo(x, y - s * 0.72);
    c.lineTo(x + s * 0.22, y - s);
    c.bezierCurveTo(x + s * 0.85, y - s * 0.85, x + s, y + s * 0.4, x, y + s);
    c.closePath();
  }

  // ==================================================================
  // Petals on the water
  // ==================================================================

  var MAX_PETALS = 80;

  function spawnPetal(x, y, falling) {
    if (petals.length >= MAX_PETALS) return;
    if (x === undefined) {
      if (blossomSpots.length && Math.random() < 0.75) {
        var s = blossomSpots[Math.floor(Math.random() * blossomSpots.length)];
        x = s.x; y = s.y;
      } else { x = rand(0, W); y = -10; }
    }
    petals.push({
      x: x, y: y, vx: 0, vy: 0,
      rot: rand(0, Math.PI * 2), spin: rand(-0.03, 0.03),
      size: rand(4, 7), phase: rand(0, Math.PI * 2),
      falling: falling !== false, fallFor: rand(60, 200),
      life: rand(1000, 2200), age: 0,
      color: ['#ffc6d8', '#ffb3cb', '#ffe0ea', '#f7a8c2'][Math.floor(Math.random() * 4)],
      sprite: Math.floor(Math.random() * 4)
    });
  }

  function updatePetals() {
    for (var i = petals.length - 1; i >= 0; i--) {
      var p = petals[i];
      p.age++;
      if (p.falling && p.target) {
        // a reveal petal: drifts down on a swaying path and lands exactly on its letter
        var t = Math.min(1, p.age / p.fallFor);
        var e = 1 - Math.pow(1 - t, 2);
        var sway = Math.sin(t * Math.PI * 2.2 + p.phase) * 26 * (1 - t);
        p.x = p.sx + (p.target.x - p.sx) * e + sway;
        p.y = p.sy + (p.target.y - p.sy) * e;
        p.rot += p.spin * 2;
        if (t >= 1) {
          p.falling = false;
          disturb(p.x, p.y, 2, 70);
          if (p.onLand) p.onLand();
        }
      } else if (p.falling) {
        // drifting down through the air on the breeze
        p.x += Math.sin(frame * 0.02 + p.phase) * 0.6 + 0.45;
        p.y += 0.55;
        p.rot += p.spin * 2;
        if (p.age >= p.fallFor) { p.falling = false; disturb(p.x, p.y, 1, 45); }
      } else {
        var s = slopeAt(p.x, p.y);
        p.vx = (p.vx - s.x * 0.006 + 0.004) * 0.95;
        p.vy = (p.vy - s.y * 0.006) * 0.95;
        p.x += p.vx; p.y += p.vy;
        p.rot += p.spin * 0.3 + p.vx * 0.02;
        if (p.x > W + 20) p.x = -20;
        if (p.x < -20) p.x = W + 20;
        if (p.y > H + 20 || p.y < -20) p.age = p.life;
      }
      if (p.age >= p.life) petals.splice(i, 1);
    }
  }

  function drawPetals() {
    for (var i = 0; i < petals.length; i++) {
      var p = petals[i];
      var fade = Math.max(0, Math.min(1, (p.life - p.age) / 120, p.age / 20));
      var lift = p.falling ? (1 - p.age / p.fallFor) * 22 + 3 : 3; // shadow moves away while it's in the air
      sctx.save();
      sctx.globalAlpha = fade;
      sctx.translate(p.x, p.y);
      var sprites = imgReady(petalImg);
      sctx.save();
      sctx.translate(lift * 0.6, lift);
      sctx.rotate(p.rot);
      if (sprites && petalShadow) {
        sctx.globalAlpha = fade * 0.2;
        drawPetalSprite(sctx, p.sprite, p.size, petalShadow);
      } else {
        sctx.fillStyle = 'rgba(30, 90, 120, 0.18)';
        petalPath(sctx, 0, 0, p.size);
        sctx.fill();
      }
      sctx.restore();
      sctx.rotate(p.rot);
      // falling petals tumble: they turn edge-on and back as they flutter down
      if (p.falling) sctx.scale(Math.abs(Math.sin(frame * 0.04 + p.phase)) * 0.65 + 0.35, 1);
      if (sprites) {
        drawPetalSprite(sctx, p.sprite, p.size);
      } else {
        sctx.fillStyle = p.color;
        petalPath(sctx, 0, 0, p.size);
        sctx.fill();
      }
      sctx.restore();
    }
  }

  // ==================================================================
  // Name reveal (home page): a petal drifts down onto each letter of the
  // name, and the letter blooms into view as the petal lands on it.
  // ==================================================================

  var revealQueue = [];
  var revealLetters = [];

  function setupReveal() {
    var title = document.querySelector('.title');
    if (!title) return;
    // screen readers get the plain name; the letter spans are just decoration
    title.setAttribute('aria-label', title.textContent.replace(/\s+/g, ' ').trim());
    var pink = [[217, 84, 138], [238, 134, 169], [244, 161, 131]]; // the pink-to-peach gradient
    ['.first', '.name'].forEach(function (sel) {
      var el = title.querySelector(sel);
      if (!el) return;
      var text = el.textContent;
      el.textContent = '';
      el.setAttribute('aria-hidden', 'true');
      for (var i = 0; i < text.length; i++) {
        var ch = document.createElement('span');
        ch.className = 'ch';
        ch.textContent = text[i];
        if (sel === '.name') ch.style.color = gradientAt(pink, text.length > 1 ? i / (text.length - 1) : 0);
        el.appendChild(ch);
        revealLetters.push(ch);
      }
    });
  }

  function gradientAt(stops, t) {
    var x = t * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i;
    var a = stops[i], b = stops[i + 1];
    return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * f) + ',' + Math.round(a[1] + (b[1] - a[1]) * f) + ',' + Math.round(a[2] + (b[2] - a[2]) * f) + ')';
  }

  function revealAll() {
    revealLetters.forEach(function (ch) { ch.classList.add('shown'); });
    var sub = document.querySelector('.subtitle');
    if (sub) sub.classList.add('shown');
    revealQueue = [];
  }

  function startReveal(now) {
    if (!document.documentElement.classList.contains('reveal-pending')) return;
    revealLetters.forEach(function (ch, i) {
      revealQueue.push({ at: now + 400 + i * 230, el: ch, last: i === revealLetters.length - 1 });
    });
    setTimeout(revealAll, 9000); // safety net if the animation can't run (e.g. hidden tab)
  }

  function runRevealQueue(now) {
    while (revealQueue.length && revealQueue[0].at <= now) {
      var item = revealQueue.shift();
      dropPetalOnto(item.el, item.last);
    }
  }

  function dropPetalOnto(el, isLast) {
    var r = el.getBoundingClientRect();
    var tx = r.left + r.width * 0.5, ty = r.top + r.height * 0.55;
    var fallFor = Math.round(rand(105, 135));
    petals.push({
      x: tx, y: ty, vx: 0, vy: 0,
      sx: tx - rand(50, 110), sy: ty - rand(150, 230),
      target: { x: tx, y: ty },
      rot: rand(0, Math.PI * 2), spin: rand(-0.03, 0.03),
      size: rand(6.5, 8.5), phase: rand(0, Math.PI * 2),
      falling: true, fallFor: fallFor,
      life: fallFor + rand(220, 340), age: 0,
      color: '#ffc6d8', sprite: Math.floor(Math.random() * 4),
      onLand: function () {
        el.classList.add('shown');
        if (isLast) setTimeout(function () {
          var sub = document.querySelector('.subtitle');
          if (sub) sub.classList.add('shown');
        }, 350);
      }
    });
  }

  // ==================================================================
  // Swans (seen from above)
  // ==================================================================

  var tagLinks = [];
  var tagWrap = document.querySelector('.swan-links');
  if (isHome && tagWrap) tagLinks = Array.prototype.slice.call(tagWrap.querySelectorAll('a'));

  function placeSwans() {
    var count = isHome ? Math.max(tagLinks.length, 3) : 3;
    if (swans.length === count) {
      swans.forEach(function (s) { s.x = Math.min(s.x, W - 40); s.y = Math.min(s.y, H - 40); });
      return;
    }
    swans = [];
    var small = W < 600;
    for (var i = 0; i < count; i++) {
      // spread the swans around the pond, avoiding the very middle
      var a = (i / count) * Math.PI * 2 + rand(-0.3, 0.3);
      var ring = rand(0.28, 0.4);
      swans.push({
        x: W / 2 + Math.cos(a) * W * ring,
        y: H / 2 + Math.sin(a) * H * ring,
        angle: rand(0, Math.PI * 2),
        turn: 0,
        lean: 0,     // -1 turning left ... +1 turning right (smoothed)
        speed: 0.4,
        base: rand(0.32, 0.5),
        scale: (small ? 0.62 : 0.9) * rand(0.92, 1.08),
        phase: rand(0, Math.PI * 2),
        link: tagLinks[i] || null
      });
    }
  }

  function angleDiff(a, b) {
    var d = a - b;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  var hoveredSwan = null;

  function updateSwans() {
    hoveredSwan = null;
    var marginX = Math.min(140, W * 0.13), marginY = Math.min(120, H * 0.15);
    for (var i = 0; i < swans.length; i++) {
      var s = swans[i];
      var before = s.angle;

      // wander: small random changes in direction
      s.turn = (s.turn + rand(-0.0025, 0.0025)) * 0.985;
      s.turn = Math.max(-0.012, Math.min(0.012, s.turn));
      s.angle += s.turn;

      // stay inside the pond
      var steer = null;
      if (s.x < marginX || s.x > W - marginX || s.y < marginY || s.y > H - marginY) {
        steer = Math.atan2(H / 2 - s.y, W / 2 - s.x);
      }
      // keep a little distance from each other
      for (var j = 0; j < swans.length; j++) {
        if (j === i) continue;
        var o = swans[j];
        var dx = s.x - o.x, dy = s.y - o.y;
        if (dx * dx + dy * dy < 190 * 190) { steer = Math.atan2(dy, dx); break; }
      }
      if (steer !== null) s.angle += angleDiff(steer, s.angle) * 0.025;

      // slow down (almost stop) when the cursor is close, so links are easy to click
      var px = s.x - pointer.x, py = s.y - pointer.y;
      var near = px * px + py * py < Math.pow(swanSize(s).w * 0.45 + 10, 2);
      var tagHovered = s.link && (s.link.matches(':hover') || document.activeElement === s.link);
      if (near && s.link) hoveredSwan = s;
      var target = (near || tagHovered) ? 0.03 : s.base;
      s.speed += (target - s.speed) * 0.05;

      s.x += Math.cos(s.angle) * s.speed;
      s.y += Math.sin(s.angle) * s.speed;

      // how hard it's turning, smoothed, so the neck can lead into the turn
      var turning = Math.max(-1, Math.min(1, angleDiff(s.angle, before) / 0.01));
      s.lean += (turning - s.lean) * 0.03;

      // wake: little ripples off the chest and behind
      if ((frame + i * 3) % 6 === 0 && s.speed > 0.1) {
        var ca = Math.cos(s.angle), sa = Math.sin(s.angle);
        var sz = swanSize(s).w;
        disturb(s.x + ca * sz * 0.12, s.y + sa * sz * 0.12, 1, 24);  // chest pushing the water
        disturb(s.x - ca * sz * 0.38, s.y - sa * sz * 0.38, 1, 12);  // behind the tail
      }
    }
    document.body.style.cursor = hoveredSwan ? 'pointer' : '';
  }

  // The swan image (images/swan.png) is a symmetrical top-down swan facing
  // left, with its neck running straight along the body's centre line.
  // It's split into two pieces: the head + neck, and the body. The head and
  // neck turn together as one solid piece around the base of the neck, so the
  // face is never distorted. The body's front edge is faded out so the join
  // between the two pieces doesn't show.
  var SWAN_CENTER = 0.6;              // middle of the body, fraction of image width from the beak
  var NECK_SPLIT = 0.40;              // the head/neck piece covers the image up to here...
  var BODY_START = 0.29;              // ...and the body piece starts here (they overlap)
  var BODY_FEATHER = 0.05;            // width of the fade on the body's front edge (solid from 0.34 on)
  var NECK_PIVOT = [0.34, 0.5];       // base of the neck, where the head piece turns (fractions of w, h)
  var HEAD_TURN = 0.3;                // how far the head turns into a full turn, in radians (~17°)

  function splitSwan(img) {
    var iw = img.width, ih = img.height;
    var front = document.createElement('canvas');
    front.width = Math.ceil(iw * NECK_SPLIT);
    front.height = ih;
    var fg = front.getContext('2d');
    fg.drawImage(img, 0, 0);
    // fade out the chest end of the neck piece; it sits under the solid body,
    // so when the head turns no hard edge pokes out past the body's outline
    var f0 = iw * (BODY_START + BODY_FEATHER), f1 = iw * NECK_SPLIT;
    var fgrad = fg.createLinearGradient(f0, 0, f1, 0);
    fgrad.addColorStop(0, 'rgba(0,0,0,0)');
    fgrad.addColorStop(1, 'rgba(0,0,0,1)');
    fg.globalCompositeOperation = 'destination-out';
    fg.fillStyle = fgrad;
    fg.fillRect(f0, 0, front.width - f0, ih);

    var body = document.createElement('canvas');
    var bx = Math.floor(iw * BODY_START);
    body.width = iw - bx;
    body.height = ih;
    var g = body.getContext('2d');
    g.drawImage(img, -bx, 0);
    // fade the front edge so the neck piece shows through smoothly underneath
    var fw = iw * BODY_FEATHER;
    var grad = g.createLinearGradient(0, 0, fw, 0);
    grad.addColorStop(0, 'rgba(0,0,0,1)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = grad;
    g.fillRect(0, 0, fw, ih);
    return { front: front, body: body };
  }

  function swanSize(s) {
    var w = (W < 600 ? 105 : 150) * s.scale;
    var aspect = imgReady(swanImg) ? swanImg.naturalHeight / swanImg.naturalWidth : 0.41;
    return { w: w, h: w * aspect };
  }

  // the head's angle right now: leaning into the turn, plus a little idle looking around
  function headAngle(s, time) {
    var t = reduceMotion ? 0 : time * 0.001;
    var a = s.lean * HEAD_TURN + Math.sin(t * 0.7 + s.phase) * 0.06;
    // drawn mirrored, so a turn to the swan's right is a negative rotation here
    return -a;
  }

  // draw one swan (or its shadow) in swan space: origin at the middle of the body
  function drawSwanParts(ctx, parts, size, angle) {
    var w = size.w, h = size.h;
    var x0 = -SWAN_CENTER * w, y0 = -h / 2;
    var px = x0 + NECK_PIVOT[0] * w, py = y0 + NECK_PIVOT[1] * h;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    ctx.drawImage(parts.front, x0 - px, y0 - py, NECK_SPLIT * w, h);
    ctx.restore();
    ctx.drawImage(parts.body, x0 + BODY_START * w, y0, (1 - BODY_START) * w, h);
  }

  function drawSwanShadows(time) {
    if (!swanShadowParts) return;
    for (var i = 0; i < swans.length; i++) {
      var s = swans[i];
      var size = swanSize(s);
      shctx.save();
      shctx.translate(s.x + size.w * 0.07, s.y + size.w * 0.11); // offset away from the sun
      shctx.rotate(s.angle);
      shctx.scale(-1, 1);
      drawSwanParts(shctx, swanShadowParts, size, headAngle(s, time));
      shctx.restore();
    }
  }

  function drawSwans(time) {
    if (!swanParts) return;
    for (var i = 0; i < swans.length; i++) {
      var s = swans[i];
      var size = swanSize(s);
      var t = reduceMotion ? 0 : time * 0.001;
      var bob = 1 + Math.sin(t * 1.1 + s.phase) * 0.012; // a gentle bob on the water
      sctx.save();
      sctx.translate(s.x, s.y);
      sctx.rotate(s.angle);
      sctx.scale(-bob, bob);  // mirrored so the beak points along the swan's heading
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      drawSwanParts(sctx, swanParts, size, headAngle(s, time));
      sctx.restore();
    }
  }

  // keep each link floating just above its swan
  function positionTags() {
    for (var i = 0; i < swans.length; i++) {
      var s = swans[i];
      if (!s.link) continue;
      var x = Math.round(s.x), y = Math.round(s.y - swanSize(s).h * 0.75 - 6);
      s.link.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-50%, -100%)';
    }
  }

  // ==================================================================
  // Interaction
  // ==================================================================

  function onMove(x, y) {
    pointer.x = x; pointer.y = y;
    if (pointer.lastX !== null) {
      var speed = Math.hypot(x - pointer.lastX, y - pointer.lastY);
      if (speed > 1) disturb(x, y, 2, Math.min(150, 25 + speed * 4));
    }
    pointer.lastX = x; pointer.lastY = y;
  }

  window.addEventListener('pointermove', function (e) { onMove(e.clientX, e.clientY); }, { passive: true });
  document.addEventListener('mouseout', function (e) {
    if (e.relatedTarget) return; // only when the cursor leaves the window
    pointer.x = pointer.y = -9999;
    pointer.lastX = pointer.lastY = null;
  });

  window.addEventListener('pointerdown', function (e) {
    if (e.target.closest && e.target.closest('a, button, iframe')) return;
    disturb(e.clientX, e.clientY, 4, 380);
    // clicking (or tapping) a swan follows its link
    for (var j = 0; j < swans.length; j++) {
      var s = swans[j];
      if (s.link && Math.hypot(s.x - e.clientX, s.y - e.clientY) < swanSize(s).w * 0.45 + 10) {
        s.link.click();
        return;
      }
    }
    for (var k = 0; k < 3; k++) spawnPetal(e.clientX + rand(-40, 10), e.clientY - rand(30, 70), true);
  }, { passive: true });

  var resizeTimer;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resize();
      if (reduceMotion) render(0);
    }, 120);
  });

  // ==================================================================
  // Main loop
  // ==================================================================

  function render(time) {
    drawWater(time);
    sctx.clearRect(0, 0, W, H);

    shctx.setTransform(SHADOW_RES, 0, 0, SHADOW_RES, 0, 0);
    shctx.clearRect(0, 0, W, H);
    drawTreeShadow(time);
    drawSwanShadows(time);
    sctx.save();
    sctx.globalAlpha = 0.26;
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(shadowLayer, 0, 0, W, H);
    sctx.restore();

    drawPetals();
    drawSwans(time);
    drawTree(time);
    positionTags();
  }

  var last = 0;
  function loop(time) {
    requestAnimationFrame(loop);
    if (time - last < 15) return; // ~60fps even on 120Hz screens
    last = time;
    frame++;

    if (revealQueue.length) runRevealQueue(time);
    if (frame % 26 === 0) spawnPetal();
    if (frame % 150 === 0) disturb(rand(0, W), rand(0, H), 2, 60); // a stray drop

    stepWater();
    updatePetals();
    updateSwans();
    render(time);
  }

  resize();

  // once all the Figma images have loaded, redraw the parts that use them
  var pending = 4;
  function imageArrived() {
    if (--pending > 0) return;
    buildBranches();
    buildFloor();
    uploadFloor();
    if (reduceMotion) render(0);
  }
  [treeImg, petalImg, floorImg, swanImg].forEach(function (img) {
    img.onload = img.onerror = imageArrived;
  });
  treeImg.src = 'images/cherry-branch.png?v=' + ASSET_VERSION;
  petalImg.src = 'images/petals.png?v=' + ASSET_VERSION;
  floorImg.src = 'images/pond-floor.jpg?v=' + ASSET_VERSION;
  swanImg.src = 'images/swan.png?v=' + ASSET_VERSION;

  for (var i = 0; i < 22; i++) spawnPetal(rand(0, W), rand(0, H), false);
  petals.forEach(function (p) { p.age = 30; });

  if (isHome) {
    setupReveal();
    var begin = function () { requestAnimationFrame(function (t) { startReveal(t); }); };
    if (reduceMotion) revealAll();
    else if (document.fonts && document.fonts.ready) document.fonts.ready.then(begin, begin);
    else begin();
  }

  if (isHome && tagWrap) {
    tagWrap.classList.add('riding');
    requestAnimationFrame(function () { tagWrap.classList.add('ready'); });
  }

  if (reduceMotion) {
    render(0); // a calm still picture
  } else {
    requestAnimationFrame(loop);
  }
})();
