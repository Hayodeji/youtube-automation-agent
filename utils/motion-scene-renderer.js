const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { getFFmpegPath } = require('./ffmpeg');
const { Logger } = require('./logger');
const { launchLocalChromium, runReadcheck } = require('./readcheck-qa');

const VALID_SCENE_TEMPLATES = new Set([
  'stat_rise_fall',
  'map_route',
  'split_contrast',
  'timeline_flow',
  'monument_scale',
  'doodle_callout'
]);

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Build a deterministic, self-contained HTML5 HiDPI Canvas motion scene matching
 * Physical-World editorial rules (daylight parchment or noir lighting, radical typographic
 * restraint, progressive stroke/motion build, continuous camera drift, and Readcheck QA hooks).
 */
function compactHeadline(text, maxWords = 6, maxChars = 44) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Key Turning Point';
  const words = clean.split(' ');
  const sliced = words.slice(0, maxWords).join(' ');
  if (sliced.length <= maxChars) return sliced.replace(/[.,;:!?]+$/, '');
  return sliced.slice(0, maxChars - 1).trimEnd().replace(/[.,;:!?]+$/, '') + '…';
}

function buildMotionSceneHtml(spec = {}, options = {}) {
  const aspectRatio = options.aspectRatio === '9:16' ? '9:16' : '16:9';
  const duration = Math.max(2.5, Math.min(12, Number(options.duration || spec.duration || 5.0)));
  const template = VALID_SCENE_TEMPLATES.has(spec.template) ? spec.template : 'timeline_flow';
  const dark = spec.dark !== false;
  const rawTitle = compactHeadline(spec.title || spec.headline || 'Key Turning Point');
  const title = escapeHtml(rawTitle);
  const subtitle = escapeHtml(spec.subtitle || '');
  const payloadJson = JSON.stringify({
    template,
    aspectRatio,
    duration,
    dark,
    title: rawTitle,
    subtitle: String(spec.subtitle || ''),
    metricStart: Number(spec.metricStart ?? 9),
    metricEnd: Number(spec.metricEnd ?? 2000000000),
    metricLabel: String(spec.metricLabel || ''),
    leftLabel: String(spec.leftLabel || 'Before'),
    rightLabel: String(spec.rightLabel || 'After'),
    leftValue: String(spec.leftValue || ''),
    rightValue: String(spec.rightValue || ''),
    accent: String(spec.accent || '#D91B22'),
    points: Array.isArray(spec.points) && spec.points.length ? spec.points : [0.12, 0.22, 0.45, 0.34, 0.78, 0.94],
    nodes: Array.isArray(spec.nodes) && spec.nodes.length ? spec.nodes : ['Origin', 'Shift', 'Breakthrough', 'Scale'],
    glyph: String(spec.glyph || (/bottle|soda|cola|drink|tonic/i.test(`${rawTitle} ${spec.subtitle || ''} ${spec.rightValue || ''} ${spec.metricLabel || ''}`) ? 'bottle' : 'mechanism'))
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${title || subtitle}</title>
<style>
  html, body { margin: 0; padding: 0; overflow: hidden; background: ${dark ? '#0D131F' : '#F4EBDD'}; }
  canvas { display: block; width: 100vw; height: 100vh; }
</style>
</head>
<body>
<canvas id="stage"></canvas>
<script>
const SPEC = ${payloadJson};
const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const W = SPEC.aspectRatio === '9:16' ? 1080 : 1920;
const H = SPEC.aspectRatio === '9:16' ? 1920 : 1080;
canvas.width = W;
canvas.height = H;
const IS_PORTRAIT = SPEC.aspectRatio === '9:16';
const DUR = SPEC.duration;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, u) => a + (b - a) * u;
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
const easeOutBack = (x) => {
  const c1 = 1.70158, c3 = c1 + 1;
  const u = clamp(x, 0, 1);
  return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2);
};

let frameTexts = [];
function drawRegisteredText(text, x, y, opts = {}) {
  const str = String(text || '').trim();
  if (!str) return;
  const {
    font = '700 44px Inter, Segoe UI, system-ui, sans-serif',
    color = SPEC.dark ? '#F8FAFC' : '#1E1B18',
    align = 'left',
    baseline = 'alphabetic',
    alpha = 1,
    maxWidth = W * 0.85,
    role = 'label'
  } = opts;
  ctx.save();
  ctx.globalAlpha *= clamp(alpha, 0, 1);
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(str, x, y, maxWidth);
  const m = ctx.measureText(str);
  const width = Math.min(m.width, maxWidth);
  const sizeMatch = font.match(/(\\d+)px/);
  const h = sizeMatch ? Number(sizeMatch[1]) : 40;
  let x0 = x;
  if (align === 'center') x0 = x - width / 2;
  else if (align === 'right') x0 = x - width;
  const y0 = baseline === 'top' ? y : y - h * 0.85;
  frameTexts.push({ text: str, role, x0, x1: x0 + width, y0, y1: y0 + h, alpha: ctx.globalAlpha });
  ctx.restore();
}

function drawPaperBackground(t) {
  const accent = SPEC.accent || '#D91B22';
  const grad = ctx.createRadialGradient(W * 0.28, H * 0.18, 60, W * 0.5, H * 0.5, Math.max(W, H) * 0.88);
  if (SPEC.dark) {
    grad.addColorStop(0, '#182238');
    grad.addColorStop(0.55, '#0D1322');
    grad.addColorStop(1, '#060911');
  } else {
    grad.addColorStop(0, '#FCF6EC');
    grad.addColorStop(0.65, '#F2E7D3');
    grad.addColorStop(1, '#E3D1B4');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Atmospheric accent volumetric bloom drifting gently behind focal content
  const glowX = W * (0.62 + Math.sin(t * 0.4) * 0.06);
  const glowY = H * (0.48 + Math.cos(t * 0.35) * 0.05);
  const bloom = ctx.createRadialGradient(glowX, glowY, 10, glowX, glowY, Math.max(W, H) * 0.46);
  bloom.addColorStop(0, SPEC.dark ? accent + '26' : accent + '14');
  bloom.addColorStop(1, accent + '00');
  ctx.fillStyle = bloom;
  ctx.fillRect(0, 0, W, H);

  // Precision studio coordinate grid + subtle vignette border
  const driftX = Math.sin(t * 0.45) * 16;
  const driftY = Math.cos(t * 0.35) * 10;
  ctx.save();
  ctx.strokeStyle = SPEC.dark ? 'rgba(255,255,255,0.038)' : 'rgba(30,27,24,0.045)';
  ctx.lineWidth = 1;
  const step = 80;
  for (let gx = (driftX % step) - step; gx < W + step; gx += step) {
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke();
  }
  for (let gy = (driftY % step) - step; gy < H + step; gy += step) {
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke();
  }
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawGlassPanel(x, y, w, h, opts = {}) {
  const { radius = 24, border = 'rgba(255,255,255,0.14)', fill = 'rgba(19, 28, 46, 0.72)', glow = null } = opts;
  ctx.save();
  if (glow) {
    ctx.shadowColor = glow;
    ctx.shadowBlur = 38;
  } else {
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 14;
  }
  roundRect(x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundRect(x, y, w, h, radius);
  ctx.strokeStyle = border;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

function renderTemplate(t) {
  const u = clamp(t / DUR, 0, 1);
  const titleAlpha = easeOutCubic(t / 0.45);
  const fg = SPEC.dark ? '#F8FAFC' : '#1E1B18';
  const muted = SPEC.dark ? '#94A3B8' : '#645A4F';
  const accent = SPEC.accent || '#E11D48';
  const safeX = IS_PORTRAIT ? 84 : 120;
  const headY = IS_PORTRAIT ? 200 : 122;

  // Broadcast category eyebrow accent bar + short editorial headline
  ctx.save();
  ctx.globalAlpha = titleAlpha;
  ctx.fillStyle = accent;
  roundRect(safeX, headY - 68, 56, 6, 3);
  ctx.fill();
  ctx.restore();

  drawRegisteredText(SPEC.title, safeX, headY, {
    font: '800 ' + (IS_PORTRAIT ? 60 : 62) + 'px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
    color: fg,
    alpha: titleAlpha,
    maxWidth: W - safeX * 2,
    role: 'headline'
  });
  if (SPEC.subtitle) {
    drawRegisteredText(SPEC.subtitle, safeX, headY + 52, {
      font: '500 28px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: muted,
      alpha: easeOutCubic((t - 0.12) / 0.45),
      maxWidth: W - safeX * 2,
      role: 'subtitle'
    });
  }

  // Gentle camera drift container for focal geometry
  ctx.save();
  const camZoom = lerp(1.0, 1.035, u);
  const camDx = Math.sin(u * Math.PI) * -12;
  ctx.translate(W * 0.5 + camDx, H * 0.55);
  ctx.scale(camZoom, camZoom);
  ctx.translate(-W * 0.5, -H * 0.55);

  const areaX = safeX;
  const areaY = IS_PORTRAIT ? 360 : 250;
  const areaW = W - safeX * 2;
  const areaH = IS_PORTRAIT ? 1040 : 675;

  if (SPEC.template === 'stat_rise_fall') {
    drawGlassPanel(areaX, areaY, areaW, areaH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255,255,255,0.68)',
      border: SPEC.dark ? 'rgba(255,255,255,0.1)' : 'rgba(30,27,24,0.12)'
    });
    const padX = 72;
    const padTop = 76;
    const padBot = 92;
    const gx0 = areaX + padX;
    const gy0 = areaY + padTop;
    const gw = areaW - padX * 2;
    const gh = areaH - padTop - padBot;

    // Subtle horizontal reference grid lines inside chart card
    ctx.save();
    ctx.strokeStyle = SPEC.dark ? 'rgba(148,163,184,0.12)' : 'rgba(30,27,24,0.1)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([8, 8]);
    for (let r = 0; r <= 4; r++) {
      const ry = gy0 + (gh * r) / 4;
      ctx.beginPath(); ctx.moveTo(gx0, ry); ctx.lineTo(gx0 + gw, ry); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    const pts = SPEC.points;
    const progress = easeOutCubic((t - 0.18) / (DUR * 0.72));
    const coords = pts.map((v, i) => ({
      x: gx0 + (i / Math.max(1, pts.length - 1)) * gw,
      y: gy0 + gh - clamp(v, 0.06, 0.94) * (gh - 40)
    }));

    const totalSegs = coords.length - 1;
    const exactSeg = progress * totalSegs;
    const fullSeg = Math.floor(exactSeg);
    const frac = exactSeg - fullSeg;
    const drawn = coords.slice(0, fullSeg + 1);
    if (fullSeg < totalSegs) {
      const a = coords[fullSeg], b = coords[fullSeg + 1];
      drawn.push({ x: lerp(a.x, b.x, frac), y: lerp(a.y, b.y, frac) });
    }

    if (drawn.length > 1) {
      const fillGrad = ctx.createLinearGradient(0, gy0, 0, gy0 + gh);
      fillGrad.addColorStop(0, accent + '66');
      fillGrad.addColorStop(1, accent + '04');
      ctx.beginPath();
      ctx.moveTo(drawn[0].x, gy0 + gh);
      drawn.forEach(p => ctx.lineTo(p.x, p.y));
      ctx.lineTo(drawn[drawn.length - 1].x, gy0 + gh);
      ctx.closePath();
      ctx.fillStyle = fillGrad;
      ctx.fill();

      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = 20;
      ctx.beginPath();
      drawn.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
      ctx.strokeStyle = accent;
      ctx.lineWidth = 9;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.restore();

      const tip = drawn[drawn.length - 1];
      ctx.beginPath(); ctx.arc(tip.x, tip.y, 26, 0, Math.PI * 2);
      ctx.fillStyle = accent + '35'; ctx.fill();
      ctx.beginPath(); ctx.arc(tip.x, tip.y, 12, 0, Math.PI * 2);
      ctx.fillStyle = '#FFFFFF'; ctx.fill();
      ctx.lineWidth = 5; ctx.strokeStyle = accent; ctx.stroke();

      if (SPEC.metricLabel) {
        const lbl = String(SPEC.metricLabel);
        const pillW = Math.min(340, Math.max(180, lbl.length * 22 + 54));
        const pillX = clamp(tip.x - pillW * 0.5, gx0 + 10, gx0 + gw - pillW - 10);
        const pillY = Math.max(areaY + 18, tip.y - 84);
        drawGlassPanel(pillX, pillY, pillW, 54, {
          radius: 14,
          fill: SPEC.dark ? '#0B1220' : '#FFFFFF',
          border: accent,
          glow: accent + '44'
        });
        drawRegisteredText(lbl, pillX + pillW * 0.5, pillY + 38, {
          font: '800 30px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
          color: SPEC.dark ? '#FFFFFF' : accent,
          align: 'center',
          maxWidth: pillW - 24,
          alpha: easeOutCubic((progress - 0.12) / 0.35),
          role: 'stamp'
        });
      }
    }
  } else if (SPEC.template === 'map_route') {
    drawGlassPanel(areaX, areaY, areaW, areaH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(13, 21, 38, 0.85)' : 'rgba(255,255,255,0.65)',
      border: SPEC.dark ? 'rgba(148,163,184,0.16)' : 'rgba(30,27,24,0.12)'
    });
    const mapX = areaX + 46;
    const mapY = areaY + 46;
    const mapW = areaW - 92;
    const mapH = areaH - 92;

    // Stylized dark landmass relief + rim illumination
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 24;
    ctx.fillStyle = SPEC.dark ? '#1B2842' : '#E7D4B8';
    ctx.strokeStyle = SPEC.dark ? 'rgba(148,163,184,0.35)' : '#1E1B18';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(mapX + mapW * 0.06, mapY + mapH * 0.24);
    ctx.lineTo(mapX + mapW * 0.34, mapY + mapH * 0.10);
    ctx.lineTo(mapX + mapW * 0.68, mapY + mapH * 0.14);
    ctx.lineTo(mapX + mapW * 0.94, mapY + mapH * 0.08);
    ctx.lineTo(mapX + mapW * 0.88, mapY + mapH * 0.58);
    ctx.lineTo(mapX + mapW * 0.72, mapY + mapH * 0.90);
    ctx.lineTo(mapX + mapW * 0.46, mapY + mapH * 0.78);
    ctx.lineTo(mapX + mapW * 0.22, mapY + mapH * 0.86);
    ctx.lineTo(mapX + mapW * 0.05, mapY + mapH * 0.55);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    const pins = SPEC.nodes.slice(0, 5);
    const pinPts = pins.map((label, idx) => ({
      label,
      x: mapX + mapW * (0.16 + idx * (0.68 / Math.max(1, pins.length - 1))),
      y: mapY + mapH * (idx % 2 === 0 ? 0.58 : 0.34)
    }));

    const routeU = easeOutCubic((t - 0.2) / (DUR * 0.7));
    for (let i = 0; i < pinPts.length - 1; i++) {
      const segU = clamp(routeU * (pinPts.length - 1) - i, 0, 1);
      if (segU <= 0) continue;
      const p1 = pinPts[i], p2 = pinPts[i + 1];
      const cx = (p1.x + p2.x) * 0.5;
      const cy = Math.min(p1.y, p2.y) - 105;
      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = 16;
      ctx.beginPath();
      const steps = 32;
      for (let s = 0; s <= Math.floor(steps * segU); s++) {
        const k = s / steps;
        const px = (1 - k) * (1 - k) * p1.x + 2 * (1 - k) * k * cx + k * k * p2.x;
        const py = (1 - k) * (1 - k) * p1.y + 2 * (1 - k) * k * cy + k * k * p2.y;
        if (s === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = accent;
      ctx.lineWidth = 6;
      ctx.setLineDash([14, 9]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    pinPts.forEach((pt, idx) => {
      const pop = easeOutBack((t - 0.12 - idx * 0.32) / 0.45);
      if (pop <= 0.02) return;
      const pulseR = 24 + Math.sin(t * 4.5 + idx) * 5;
      ctx.beginPath(); ctx.arc(pt.x, pt.y, pulseR * pop, 0, Math.PI * 2);
      ctx.fillStyle = accent + '38'; ctx.fill();
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 12 * pop, 0, Math.PI * 2);
      ctx.fillStyle = accent; ctx.fill();
      ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 4; ctx.stroke();

      const tagW = Math.min(260, Math.max(130, String(pt.label).length * 16 + 40));
      drawGlassPanel(pt.x - tagW * 0.5, pt.y + 26, tagW, 44, {
        radius: 12,
        fill: SPEC.dark ? 'rgba(9,14,26,0.9)' : '#FFFFFF',
        border: 'rgba(255,255,255,0.2)'
      });
      drawRegisteredText(pt.label, pt.x, pt.y + 56, {
        font: '700 24px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
        color: fg,
        align: 'center',
        maxWidth: tagW - 18,
        alpha: clamp(pop, 0, 1)
      });
    });
  } else if (SPEC.template === 'split_contrast') {
    const gap = IS_PORTRAIT ? 44 : 76;
    const cardW = IS_PORTRAIT ? areaW : (areaW - gap) * 0.5;
    const cardH = IS_PORTRAIT ? (areaH - gap) * 0.5 : areaH - 20;
    const lx0 = areaX;
    const ly0 = areaY + (IS_PORTRAIT ? 0 : 10);
    const rx0 = IS_PORTRAIT ? areaX : areaX + cardW + gap;
    const ry0 = IS_PORTRAIT ? areaY + cardH + gap : areaY + 10;
    const lx = lx0 + cardW * 0.5;
    const ly = ly0 + cardH * 0.48;
    const rx = rx0 + cardW * 0.5;
    const ry = ry0 + cardH * 0.48;
    const p1 = easeOutCubic(t / 0.5);
    const p2 = easeOutBack((t - 0.5) / 0.65);
    const strike = easeOutCubic((t - 0.85) / 0.45);
    const arcU = easeOutCubic((t - 0.55) / (DUR * 0.55));

    // Left muted comparison card
    ctx.save();
    ctx.globalAlpha = p1;
    drawGlassPanel(lx0, ly0, cardW, cardH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(18, 25, 42, 0.72)' : 'rgba(255,255,255,0.62)',
      border: SPEC.dark ? 'rgba(148,163,184,0.16)' : 'rgba(30,27,24,0.14)'
    });
    ctx.beginPath(); ctx.arc(lx, ly - 16, 148, 0, Math.PI * 2);
    ctx.fillStyle = SPEC.dark ? 'rgba(255,255,255,0.035)' : 'rgba(30,27,24,0.05)'; ctx.fill();
    ctx.strokeStyle = SPEC.dark ? 'rgba(148,163,184,0.22)' : 'rgba(30,27,24,0.2)';
    ctx.lineWidth = 4; ctx.stroke();

    const leftValStr = String(SPEC.leftValue || '—');
    const leftValPx = leftValStr.length <= 4 ? 86 : leftValStr.length <= 9 ? 58 : 42;
    drawRegisteredText(leftValStr, lx, ly + 2, {
      font: '800 ' + leftValPx + 'px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: muted,
      align: 'center',
      maxWidth: cardW - 60
    });
    drawRegisteredText(SPEC.leftLabel, lx, ly + 185, {
      font: '700 32px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: muted,
      align: 'center',
      maxWidth: cardW - 60
    });
    if (strike > 0.02) {
      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = 12;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 9;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(lx - 135, ly - 58);
      ctx.lineTo(lerp(lx - 135, lx + 135, strike), lerp(ly - 58, ly + 32, strike));
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // Right illuminated winner card with kinetic ring arc
    ctx.save();
    ctx.globalAlpha = clamp(p2, 0, 1);
    drawGlassPanel(rx0, ry0, cardW, cardH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(26, 17, 29, 0.85)' : 'rgba(255,250,245,0.9)',
      border: accent,
      glow: accent + '40'
    });
    const ringR = 165 * clamp(p2, 0.7, 1.02);
    ctx.beginPath(); ctx.arc(rx, ry - 16, ringR, 0, Math.PI * 2);
    ctx.fillStyle = accent + '1A'; ctx.fill();
    ctx.strokeStyle = accent + '35'; ctx.lineWidth = 8; ctx.stroke();

    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(rx, ry - 16, ringR, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * arcU);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 9;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();

    const rightValStr = String(SPEC.rightValue || '★');
    const rightValPx = rightValStr.length <= 4 ? 92 : rightValStr.length <= 9 ? 62 : 46;
    drawRegisteredText(rightValStr, rx, ly + 4, {
      font: '800 ' + rightValPx + 'px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: SPEC.dark ? '#FFFFFF' : accent,
      align: 'center',
      maxWidth: cardW - 60
    });
    drawRegisteredText(SPEC.rightLabel, rx, ry + 185, {
      font: '800 34px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: fg,
      align: 'center',
      maxWidth: cardW - 60
    });
    ctx.restore();

    // Center "VS" studio badge
    const vsX = areaX + areaW * 0.5;
    const vsY = areaY + areaH * 0.5;
    drawGlassPanel(vsX - 38, vsY - 38, 76, 76, {
      radius: 38,
      fill: '#0A0F1D',
      border: accent,
      glow: accent + '60'
    });
    drawRegisteredText('VS', vsX, vsY + 11, {
      font: '800 28px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: '#FFFFFF',
      align: 'center',
      maxWidth: 64
    });
  } else if (SPEC.template === 'monument_scale') {
    drawGlassPanel(areaX, areaY, areaW, areaH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255,255,255,0.68)',
      border: SPEC.dark ? 'rgba(255,255,255,0.1)' : 'rgba(30,27,24,0.12)'
    });
    const progress = easeOutCubic((t - 0.15) / (DUR * 0.72));
    const floorY = areaY + areaH - 86;
    ctx.strokeStyle = SPEC.dark ? 'rgba(148,163,184,0.35)' : '#1E1B18';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(areaX + 60, floorY); ctx.lineTo(areaX + areaW - 60, floorY); ctx.stroke();

    // Left 3D extruded baseline block
    const bx = areaX + areaW * 0.24 - 44;
    const bh = 52;
    ctx.fillStyle = SPEC.dark ? '#334155' : '#A8A29E';
    ctx.fillRect(bx, floorY - bh, 88, bh);
    ctx.fillStyle = SPEC.dark ? '#475569' : '#D6D3D1';
    ctx.beginPath(); ctx.moveTo(bx, floorY - bh); ctx.lineTo(bx + 26, floorY - bh - 16); ctx.lineTo(bx + 114, floorY - bh - 16); ctx.lineTo(bx + 88, floorY - bh); ctx.closePath(); ctx.fill();
    drawRegisteredText(SPEC.leftValue || '1x', bx + 44, floorY - bh - 34, {
      font: '800 34px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: muted,
      align: 'center'
    });

    // Right 3D extruded luminous monument pillar
    const maxPillarH = areaH - 220;
    const pillarH = Math.max(40, maxPillarH * progress);
    const pw = 210;
    const px = areaX + areaW * 0.66 - pw * 0.5;
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 28;
    const pGrad = ctx.createLinearGradient(px, floorY - pillarH, px, floorY);
    pGrad.addColorStop(0, accent);
    pGrad.addColorStop(1, '#7F1D1D');
    ctx.fillStyle = pGrad;
    ctx.fillRect(px, floorY - pillarH, pw, pillarH);
    ctx.restore();

    // 3D right side bevel & lit top cap
    ctx.fillStyle = '#450A0A';
    ctx.beginPath();
    ctx.moveTo(px + pw, floorY - pillarH);
    ctx.lineTo(px + pw + 36, floorY - pillarH - 22);
    ctx.lineTo(px + pw + 36, floorY - 22);
    ctx.lineTo(px + pw, floorY);
    ctx.closePath(); ctx.fill();

    ctx.fillStyle = '#FB7185';
    ctx.beginPath();
    ctx.moveTo(px, floorY - pillarH);
    ctx.lineTo(px + 36, floorY - pillarH - 22);
    ctx.lineTo(px + pw + 36, floorY - pillarH - 22);
    ctx.lineTo(px + pw, floorY - pillarH);
    ctx.closePath(); ctx.fill();

    const liveVal = Math.round(lerp(SPEC.metricStart || 1, SPEC.metricEnd || 1000, progress));
    const monStr = String(SPEC.rightValue || liveVal.toLocaleString());
    const monPx = monStr.length <= 6 ? 64 : monStr.length <= 10 ? 52 : 42;
    drawRegisteredText(monStr, px + pw * 0.5 + 16, floorY - pillarH - 42, {
      font: '800 ' + monPx + 'px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
      color: SPEC.dark ? '#FFFFFF' : accent,
      align: 'center',
      maxWidth: areaW * 0.44,
      role: 'headline'
    });
  } else if (SPEC.template === 'doodle_callout') {
    drawGlassPanel(areaX, areaY, areaW, areaH, {
      radius: 28,
      fill: 'rgba(8, 19, 38, 0.88)',
      border: 'rgba(56, 189, 248, 0.25)'
    });
    const drawU = easeOutCubic((t - 0.15) / (DUR * 0.65));
    const cx = areaX + areaW * 0.44;
    const cy = areaY + areaH * 0.51;
    if (SPEC.glyph === 'bottle') {
      const bottlePath = new Path2D('M -24 -195 L 24 -195 L 30 -105 C 62 -56 72 -4 54 62 C 40 116 52 192 60 250 C 62 270 38 278 0 278 C -38 278 -62 270 -60 250 C -52 192 -40 116 -54 62 C -72 -4 -62 -56 -30 -105 Z');
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(IS_PORTRAIT ? 1.35 : 1.08, IS_PORTRAIT ? 1.35 : 1.08);
      ctx.globalAlpha = easeOutCubic((drawU - 0.45) / 0.5);
      ctx.fillStyle = accent + '2E';
      ctx.fill(bottlePath);
      ctx.globalAlpha = 1;
      ctx.shadowColor = '#38BDF8';
      ctx.shadowBlur = 16;
      ctx.strokeStyle = '#F8FAFC';
      ctx.lineWidth = 6;
      ctx.lineJoin = 'round';
      ctx.setLineDash([1400]);
      ctx.lineDashOffset = 1400 * (1 - drawU);
      ctx.stroke(bottlePath);
      if (drawU > 0.55) {
        ctx.globalAlpha = easeOutCubic((drawU - 0.55) / 0.45);
        ctx.setLineDash([]);
        ctx.lineWidth = 4;
        ctx.strokeStyle = accent;
        for (const fx of [-22, 0, 22]) {
          ctx.beginPath(); ctx.moveTo(fx, -78); ctx.lineTo(fx * 1.1, 245); ctx.stroke();
        }
      }
      ctx.restore();
    } else {
      // Precision mechanical gearwheel + astrolabe dial blueprint for non-bottle subjects
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(IS_PORTRAIT ? 1.25 : 1.05, IS_PORTRAIT ? 1.25 : 1.05);
      ctx.rotate(drawU * 0.28);
      const outerR = 175;
      const rootR = 148;
      const innerR = 104;
      const teeth = 16;
      ctx.beginPath();
      for (let i = 0; i < teeth; i++) {
        const a0 = (i / teeth) * Math.PI * 2;
        const a1 = ((i + 0.22) / teeth) * Math.PI * 2;
        const a2 = ((i + 0.52) / teeth) * Math.PI * 2;
        const a3 = ((i + 0.74) / teeth) * Math.PI * 2;
        if (i === 0) ctx.moveTo(Math.cos(a0) * rootR, Math.sin(a0) * rootR);
        else ctx.lineTo(Math.cos(a0) * rootR, Math.sin(a0) * rootR);
        ctx.lineTo(Math.cos(a1) * outerR, Math.sin(a1) * outerR);
        ctx.lineTo(Math.cos(a2) * outerR, Math.sin(a2) * outerR);
        ctx.lineTo(Math.cos(a3) * rootR, Math.sin(a3) * rootR);
      }
      ctx.closePath();
      ctx.globalAlpha = easeOutCubic((drawU - 0.35) / 0.55);
      ctx.fillStyle = accent + '24';
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.shadowColor = '#38BDF8';
      ctx.shadowBlur = 16;
      ctx.strokeStyle = '#F8FAFC';
      ctx.lineWidth = 5;
      ctx.lineJoin = 'round';
      ctx.setLineDash([1600]);
      ctx.lineDashOffset = 1600 * (1 - drawU);
      ctx.stroke();

      if (drawU > 0.35) {
        const spokeA = easeOutCubic((drawU - 0.35) / 0.55);
        ctx.globalAlpha = spokeA;
        ctx.setLineDash([]);
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#38BDF8';
        ctx.beginPath(); ctx.arc(0, 0, innerR, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.arc(0, 0, 42, 0, Math.PI * 2); ctx.stroke();
        for (let s = 0; s < 4; s++) {
          const sa = (s / 4) * Math.PI * 2;
          ctx.beginPath();
          ctx.moveTo(Math.cos(sa) * 42, Math.sin(sa) * 42);
          ctx.lineTo(Math.cos(sa) * innerR, Math.sin(sa) * innerR);
          ctx.stroke();
        }
        ctx.strokeStyle = accent;
        ctx.beginPath(); ctx.arc(0, 0, 18, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }

    if (SPEC.metricLabel && drawU > 0.6) {
      const a = easeOutCubic((drawU - 0.6) / 0.35);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.strokeStyle = '#38BDF8';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx + 125, cy - 34); ctx.lineTo(cx + 215, cy - 92); ctx.stroke();
      const callStr = String(SPEC.metricLabel);
      const cw = Math.min(340, Math.max(190, callStr.length * 18 + 44));
      drawGlassPanel(cx + 215, cy - 122, cw, 56, { radius: 14, fill: '#0F172A', border: '#38BDF8' });
      drawRegisteredText(callStr, cx + 215 + cw * 0.5, cy - 84, {
        font: '800 28px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
        color: '#FFFFFF',
        align: 'center',
        maxWidth: cw - 20
      });
      ctx.restore();
    }
  } else {
    // timeline_flow: Illuminated studio rail + stepped frosted milestone cards
    drawGlassPanel(areaX, areaY, areaW, areaH, {
      radius: 28,
      fill: SPEC.dark ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255,255,255,0.68)',
      border: SPEC.dark ? 'rgba(255,255,255,0.1)' : 'rgba(30,27,24,0.12)'
    });
    const nodes = SPEC.nodes.slice(0, 5);
    const cy = areaY + areaH * 0.5;
    const xStart = areaX + 120;
    const xEnd = areaX + areaW - 120;
    const lineU = easeOutCubic((t - 0.14) / (DUR * 0.72));

    ctx.strokeStyle = SPEC.dark ? 'rgba(148,163,184,0.18)' : 'rgba(30,27,24,0.16)';
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(xStart, cy); ctx.lineTo(xEnd, cy); ctx.stroke();

    const curEnd = lerp(xStart, xEnd, lineU);
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 18;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 10;
    ctx.beginPath(); ctx.moveTo(xStart, cy); ctx.lineTo(curEnd, cy); ctx.stroke();
    ctx.beginPath(); ctx.arc(curEnd, cy, 18, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF'; ctx.fill();
    ctx.lineWidth = 6; ctx.strokeStyle = accent; ctx.stroke();
    ctx.restore();

    nodes.forEach((lbl, idx) => {
      const nx = lerp(xStart, xEnd, idx / Math.max(1, nodes.length - 1));
      const reached = curEnd >= nx - 6;
      const pop = easeOutBack((t - 0.1 - idx * 0.4) / 0.4);
      ctx.beginPath(); ctx.arc(nx, cy, 22 * clamp(pop, 0.5, 1), 0, Math.PI * 2);
      ctx.fillStyle = reached ? accent : (SPEC.dark ? '#1E293B' : '#E7D4B8');
      ctx.fill();
      ctx.strokeStyle = SPEC.dark ? '#0B1120' : '#FCF6EC';
      ctx.lineWidth = 5; ctx.stroke();

      const isTop = idx % 2 === 0;
      const cardY = isTop ? cy - 175 : cy + 72;
      const cardW = Math.min(340, Math.max(210, String(lbl).length * 16 + 70));
      const cardH = 98;
      ctx.strokeStyle = reached ? accent : 'rgba(148,163,184,0.28)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(nx, isTop ? cy - 22 : cy + 22);
      ctx.lineTo(nx, isTop ? cardY + cardH : cardY);
      ctx.stroke();

      ctx.save();
      ctx.globalAlpha = clamp(pop, 0.3, 1);
      drawGlassPanel(nx - cardW * 0.5, cardY, cardW, cardH, {
        radius: 18,
        fill: SPEC.dark ? (reached ? '#162036' : '#0E1525') : '#FFFFFF',
        border: reached ? accent : 'rgba(148,163,184,0.2)',
        glow: reached ? accent + '33' : null
      });
      drawRegisteredText('0' + (idx + 1), nx, cardY + 34, {
        font: '800 20px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
        color: reached ? accent : muted,
        align: 'center',
        maxWidth: cardW - 24
      });
      drawRegisteredText(lbl, nx, cardY + 74, {
        font: '800 28px "Liberation Sans", "DejaVu Sans", system-ui, sans-serif',
        color: reached ? fg : muted,
        align: 'center',
        maxWidth: cardW - 28
      });
      ctx.restore();
    });
  }

  ctx.restore();
}

window.seekTo = function(sec) {
  frameTexts = [];
  ctx.clearRect(0, 0, W, H);
  drawPaperBackground(sec);
  renderTemplate(sec);
  return true;
};

window.__EXPLAINER_READCHECK__ = function(sec) {
  window.seekTo(sec);
  return { width: W, height: H, texts: frameTexts };
};

window.seekTo(0);
window.READY = true;
</script>
</body>
</html>`;
}

class MotionSceneRenderer {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('MotionSceneRenderer');
  }

  /**
   * Render a parameterized code-driven motion scene (or custom seekTo HTML) into a 1080p MP4 clip
   * with automated Readcheck QA gate verification before full-frame encoding.
   */
  async renderSceneClip({
    spec = {},
    htmlContent = null,
    outputPath,
    aspectRatio = '16:9',
    fps = 30,
    duration = 5.0,
    skipQa = false,
    browser = null
  }) {
    const html = htmlContent || buildMotionSceneHtml(spec, { aspectRatio, duration });
    const ownBrowser = !browser;
    const activeBrowser = browser || (await launchLocalChromium());
    const normAspect = aspectRatio === '9:16' ? '9:16' : '16:9';
    const width = normAspect === '9:16' ? 1080 : 1920;
    const height = normAspect === '9:16' ? 1920 : 1080;
    const totalFrames = Math.max(15, Math.round(duration * fps));

    try {
      if (!skipQa) {
        const qa = await runReadcheck({ htmlContent: html, aspects: [normAspect], samples: 5, duration, browser: activeBrowser });
        if (!qa.passed) {
          throw new Error(`Motion scene Readcheck QA failed: ${JSON.stringify(qa.aspects[normAspect]?.issues || [])}`);
        }
      }

      await fsp.mkdir(path.dirname(outputPath), { recursive: true });
      const context = await activeBrowser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      await page.waitForFunction(() => window.READY === true && typeof window.seekTo === 'function', null, { timeout: 10000 });

      const ffmpegBin = getFFmpegPath();
      const ffArgs = [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        '-framerate', String(fps),
        '-i', 'pipe:0',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-preset', 'fast',
        '-crf', '18',
        '-movflags', '+faststart',
        outputPath
      ];

      await new Promise((resolve, reject) => {
        const ff = spawn(ffmpegBin, ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        ff.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        ff.on('error', reject);
        ff.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`FFmpeg motion encode failed (code ${code}): ${stderr.slice(-300)}`));
        });

        (async () => {
          try {
            for (let i = 0; i < totalFrames; i++) {
              const t = i / fps;
              await page.evaluate((sec) => window.seekTo(sec), t);
              const jpgBuf = await page.screenshot({ type: 'jpeg', quality: 92 });
              if (!ff.stdin.write(jpgBuf)) {
                await new Promise((res) => ff.stdin.once('drain', res));
              }
            }
            ff.stdin.end();
          } catch (loopErr) {
            ff.kill('SIGKILL');
            reject(loopErr);
          }
        })();
      });

      await context.close();
      this.logger.info(`Rendered motion clip (${spec.template || 'custom'}, ${duration.toFixed(1)}s, ${width}x${height}): ${path.basename(outputPath)}`);
      return outputPath;
    } finally {
      if (ownBrowser) await activeBrowser.close();
    }
  }
}

module.exports = {
  MotionSceneRenderer,
  buildMotionSceneHtml,
  VALID_SCENE_TEMPLATES
};
