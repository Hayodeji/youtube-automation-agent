'use strict';

/**
 * Data-driven graphic templates for the slideshow renderer (blueprint step 5).
 *
 * Each template renders one beat as an HTML slide fragment for the existing
 * Playwright screenshot renderer. Inline CSS/SVG only — no external network
 * assets — large readable type, and every interpolated value is escaped.
 * Both 16:9 and 9:16 are supported via the aspect class; comparison splits
 * stack vertically in portrait so text stays readable on a phone.
 */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function aspectClass(aspectRatio) {
  return aspectRatio === '9:16' ? 'aspect-9-16' : 'aspect-16-9';
}

function graphicStyles() {
  return `
    .graphic-slide { background: radial-gradient(120% 120% at 50% 0%, #123a6d 0%, #07182f 70%); }
    .graphic { position: relative; z-index: 2; width: 88%; max-width: 1500px; color: #fff;
      font-family: Arial, Helvetica, sans-serif; text-align: center; }
    .aspect-9-16 .graphic { width: 92%; }
    .graphic h2 { font-size: 64px; margin: 0 0 36px; letter-spacing: 1px;
      text-shadow: 3px 3px 0 rgba(0,0,0,.55); }
    .aspect-9-16 .graphic h2 { font-size: 72px; }
    .graphic .note { font-size: 38px; line-height: 1.35; opacity: .92; }
    .graphic svg { width: 100%; height: auto; display: block; }
    .comparison { display: flex; gap: 36px; }
    .aspect-9-16 .comparison { flex-direction: column; }
    .comparison .side { flex: 1; border-radius: 28px; padding: 44px 30px;
      border: 4px solid rgba(255,255,255,.35); }
    .comparison .side.hot { background: linear-gradient(160deg, #7a1d08, #c73e14); }
    .comparison .side.cold { background: linear-gradient(160deg, #0a3560, #1d7fc4); }
    .comparison .side h3 { font-size: 76px; margin: 0 0 18px; }
    .comparison .side p { font-size: 38px; line-height: 1.35; margin: 0; }
    .timeline { display: flex; align-items: flex-start; gap: 0; margin-top: 30px; }
    .aspect-9-16 .timeline { flex-direction: column; align-items: stretch; gap: 28px; }
    .timeline .event { flex: 1; position: relative; padding: 34px 18px 0; }
    .timeline .event::before { content: ''; position: absolute; top: 0; left: 0; right: 0;
      height: 8px; background: #ffd23c; border-radius: 4px; }
    .timeline .event .when { font-size: 44px; font-weight: 700; color: #ffd23c; }
    .timeline .event .what { font-size: 36px; line-height: 1.3; margin-top: 10px; }
    .map-regions { display: flex; flex-wrap: wrap; gap: 28px; justify-content: center; }
    .map-regions .region { border: 4px dashed rgba(255,255,255,.55); border-radius: 24px;
      padding: 34px 40px; min-width: 300px; background: rgba(255,255,255,.07); }
    .map-regions .region h3 { font-size: 52px; margin: 0 0 12px; }
    .map-regions .region p { font-size: 34px; line-height: 1.3; margin: 0; opacity: .92; }
    .callout { border: 5px solid #ffd23c; border-radius: 30px; padding: 54px 48px;
      background: rgba(0,0,0,.35); }
    .callout h2 { margin-bottom: 20px; }
    .legend { display: flex; gap: 44px; justify-content: center; font-size: 38px; margin-top: 22px; }
    .legend .swatch { display: inline-block; width: 44px; height: 14px; border-radius: 7px;
      margin-right: 14px; vertical-align: middle; }
  `;
}

function graphSvg(data) {
  const series = (Array.isArray(data.series) ? data.series : []).filter(s => Array.isArray(s.points) && s.points.length > 1);
  const width = 1200;
  const height = 560;
  const pad = 70;
  const allPoints = series.flatMap(s => s.points.map(Number)).filter(Number.isFinite);
  const max = allPoints.length ? Math.max(...allPoints) : 100;
  const min = allPoints.length ? Math.min(0, ...allPoints) : 0;
  const span = (max - min) || 1;
  const lines = series.map(s => {
    const points = s.points.map((value, index) => {
      const x = pad + (index / (s.points.length - 1)) * (width - pad * 2);
      const y = height - pad - ((Number(value) - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    const color = /^#[0-9a-f]{3,8}$/i.test(String(s.color || '')) ? s.color : '#ffd23c';
    return `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>`;
  }).join('');
  const legend = series.map(s => {
    const color = /^#[0-9a-f]{3,8}$/i.test(String(s.color || '')) ? s.color : '#ffd23c';
    return `<span><span class="swatch" style="background:${color}"></span>${escapeHtml(s.label || '')}</span>`;
  }).join('');
  return `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(data.title || 'graph')}">
      <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="#ffffff" stroke-width="6"/>
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${height - pad}" stroke="#ffffff" stroke-width="6"/>
      ${lines}
    </svg>
    <div class="legend">${legend}</div>
    ${data.yLabel || data.xLabel ? `<p class="note">${escapeHtml(data.yLabel || '')}${data.yLabel && data.xLabel ? ' vs ' : ''}${escapeHtml(data.xLabel || '')}</p>` : ''}`;
}

const TEMPLATE_RENDERERS = {
  graph(data) {
    return `<div class="graphic"><h2>${escapeHtml(data.title || '')}</h2>${graphSvg(data)}</div>`;
  },
  timeline(data) {
    const events = (Array.isArray(data.events) ? data.events : []).slice(0, 5);
    return `<div class="graphic"><h2>${escapeHtml(data.title || '')}</h2>
      <div class="timeline">${events.map(event => `
        <div class="event"><div class="when">${escapeHtml(event.when || '')}</div>
        <div class="what">${escapeHtml(event.label || '')}</div></div>`).join('')}
      </div></div>`;
  },
  map(data) {
    const regions = (Array.isArray(data.regions) ? data.regions : []).slice(0, 6);
    return `<div class="graphic"><h2>${escapeHtml(data.title || '')}</h2>
      <div class="map-regions">${regions.map(region => `
        <div class="region"><h3>${escapeHtml(region.label || '')}</h3>
        ${region.note ? `<p>${escapeHtml(region.note)}</p>` : ''}</div>`).join('')}
      </div></div>`;
  },
  comparison(data) {
    const side = (value, cls, fallback) => `
      <div class="side ${cls}"><h3>${escapeHtml(value?.label || fallback)}</h3>
      ${value?.note ? `<p>${escapeHtml(value.note)}</p>` : ''}</div>`;
    return `<div class="graphic"><h2>${escapeHtml(data.title || '')}</h2>
      <div class="comparison">${side(data.left, 'hot', 'HOT')}${side(data.right, 'cold', 'COLD')}</div></div>`;
  },
  label(data) {
    return `<div class="graphic"><div class="callout"><h2>${escapeHtml(data.title || '')}</h2>
      ${data.note ? `<p class="note">${escapeHtml(data.note)}</p>` : ''}</div></div>`;
  }
};

/**
 * Render one graphic beat as a slide fragment for the slideshow renderer.
 * Unknown templates fall back to the label/callout template.
 */
function renderGraphicSlide(template, data = {}, options = {}) {
  const renderer = TEMPLATE_RENDERERS[template] || TEMPLATE_RENDERERS.label;
  const safeData = data && typeof data === 'object' ? data : {};
  return `<div class="slide graphic-slide ${aspectClass(options.aspectRatio)}" data-template="${escapeHtml(template || 'label')}" data-aspect="${escapeHtml(options.aspectRatio || '16:9')}">${renderer(safeData)}</div>`;
}

/** Full standalone HTML document for one graphic (preview/tests). */
function renderGraphicDocument(template, data = {}, options = {}) {
  const portrait = options.aspectRatio === '9:16';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { margin: 0; width: ${portrait ? 1080 : 1920}px; height: ${portrait ? 1920 : 1080}px;
      overflow: hidden; font-family: Arial, Helvetica, sans-serif; }
    .slide { position: absolute; width: 100%; height: 100%; display: flex;
      align-items: center; justify-content: center; }
    ${graphicStyles()}
  </style></head><body>${renderGraphicSlide(template, data, options)}</body></html>`;
}

module.exports = {
  escapeHtml,
  graphicStyles,
  renderGraphicSlide,
  renderGraphicDocument,
  GRAPHIC_TEMPLATE_NAMES: Object.keys(TEMPLATE_RENDERERS)
};
