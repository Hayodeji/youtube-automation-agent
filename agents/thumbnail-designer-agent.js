const sharp = require('sharp');
const path = require('path');
const fs = require('fs').promises;
const { Logger } = require('../utils/logger');

class ThumbnailDesignerAgent {
  constructor(db, credentials) {
    this.db = db;
    this.credentials = credentials;
    this.logger = new Logger('ThumbnailDesigner');
    this.templatesPath = path.join(__dirname, '..', 'data', 'thumbnail-templates');
  }

  async initialize() {
    this.logger.info('Initializing Thumbnail Designer Agent...');
    await this.ensureTemplatesDirectory();
    return true;
  }

  async ensureTemplatesDirectory() {
    try {
      await fs.mkdir(this.templatesPath, { recursive: true });
      await fs.mkdir(path.join(__dirname, '..', 'uploads', 'thumbnails'), { recursive: true });
    } catch (error) {
      this.logger.error('Failed to create directories:', error);
    }
  }

  async generateThumbnail(script) {
    try {
      this.logger.info(`Generating thumbnail for: ${script.title}`);
      
      // Generate thumbnail concept
      const concept = await this.generateConcept(script);
      
      // Create thumbnail prompt for AI generation
      const prompt = await this.createPrompt(concept);
      
      // Generate base thumbnail
      const thumbnailPath = await this.createThumbnail(concept);
      
      // Add text overlay
      const finalThumbnail = await this.addTextOverlay(thumbnailPath, concept);
      
      // Optimize for YouTube
      const optimizedThumbnail = await this.optimizeForYouTube(finalThumbnail);
      
      const thumbnailData = {
        path: optimizedThumbnail,
        concept,
        prompt,
        dimensions: { width: 1280, height: 720 },
        fileSize: await this.getFileSize(optimizedThumbnail),
        createdAt: new Date().toISOString()
      };
      
      // Save to database
      await this.db.saveThumbnail(thumbnailData);
      
      this.logger.info('Thumbnail generated successfully');
      return thumbnailData;
    } catch (error) {
      this.logger.error('Failed to generate thumbnail:', error);
      throw error;
    }
  }

  async generateConcept(script) {
    const channelProfile = (this.db?.getChannelProfile ? await this.db.getChannelProfile() : null) || {};
    const approvedLearnings = (this.db?.listLearningRecommendations ? await this.db.listLearningRecommendations({ status: 'approved' }) : []) || [];
    const isBunnyTales = channelProfile.channel_name === 'BunnyTales Studio' || String(channelProfile.brand_voice || '').includes('Bunny');

    const concepts = {
      tutorial: {
        style: 'clean',
        elements: ['step numbers', 'arrows', 'progress indicators'],
        colors: ['blue', 'white', 'green'],
        emotion: 'helpful'
      },
      explainer: {
        style: 'informative',
        elements: ['ancient blueprints', 'diagrams', 'mystery question'],
        colors: ['dark blue', 'gold', 'white'],
        emotion: 'curious'
      },
      list: {
        style: 'numbered',
        elements: ['large numbers', 'countdown', 'highlights'],
        colors: ['red', 'yellow', 'black'],
        emotion: 'exciting'
      },
      review: {
        style: 'comparative',
        elements: ['product image', 'rating stars', 'vs symbol'],
        colors: ['orange', 'gray', 'white'],
        emotion: 'analytical'
      },
      story: {
        style: 'dramatic',
        elements: ['epic ancient landscape', 'dramatic lighting', 'ancient monuments'],
        colors: ['dark blue', 'gold', 'white'],
        emotion: 'intriguing'
      }
    };

    const baseConcept = concepts[script.metadata?.strategy?.contentType?.toLowerCase()] || concepts.explainer;
    const elements = [...baseConcept.elements];
    
    // Inject mascot and channel visual identity
    if (isBunnyTales) {
      elements.unshift('Expressive 3D Bunny Explorer with wide curious eyes in explorer gear');
    }

    // Apply high-CTR learning rules: vibrant contrast, yellow/gold and white on dark backgrounds
    const hasPackagingLearning = approvedLearnings.some(l => l.category === 'packaging' || (l.proposedChange?.dimension === 'thumbnailStyle'));
    const primaryColor = hasPackagingLearning || isBunnyTales ? 'dark blue' : baseConcept.colors[0];
    const secondaryColor = hasPackagingLearning || isBunnyTales ? 'gold' : baseConcept.colors[1];
    const accentColor = hasPackagingLearning || isBunnyTales ? 'white' : baseConcept.colors[2];
    
    return {
      title: this.formatThumbnailTitle(script.title),
      style: isBunnyTales ? '3D animated edutainment adventure' : baseConcept.style,
      primaryText: this.extractPrimaryText(script.title, script),
      secondaryText: this.generateSecondaryText(script, isBunnyTales),
      elements,
      colors: {
        primary: primaryColor,
        secondary: secondaryColor,
        accent: accentColor
      },
      emotion: isBunnyTales ? 'fascinated & curious' : baseConcept.emotion,
      composition: isBunnyTales ? 'rule-of-thirds (mascot on one side, massive subject in center)' : this.selectComposition(),
      effects: this.selectEffects(),
      channelMascot: isBunnyTales ? 'Bunny Explorer' : null
    };
  }

  formatThumbnailTitle(title) {
    // Shorten title for thumbnail
    const words = title.split(' ');
    if (words.length > 5) {
      return words.slice(0, 5).join(' ') + '...';
    }
    return title;
  }

  extractPrimaryText(title = '', script = {}) {
    const preferred = script?.metadata?.strategy?.preferredThumbnailText ||
      script?.metadata?.strategy?.thumbnailText ||
      script?.preferredThumbnailText ||
      script?.thumbnailText;
    if (preferred && String(preferred).trim()) {
      return String(preferred).trim().toUpperCase().slice(0, 22);
    }
    const clean = String(title || '').replace(/[^\w\s$€£¥%()-]/g, ' ').replace(/\s+/g, ' ').trim();
    const dollarMatch = `${clean} ${script?.hook?.text || ''}`.match(/\$\d[\d,.]*/);
    if (dollarMatch) return `THE ${dollarMatch[0]} TRICK`;
    const yearMatch = `${clean} ${script?.hook?.text || ''}`.match(/\b(1[6-9]\d{2}|20[0-2]\d)\b/);
    if (yearMatch) return `${yearMatch[1]} SECRET`;
    const stopWords = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'for', 'and', 'did', 'how', 'why', 'what', 'became', 'become', 'world', 'worlds', 'most', 'simple']);
    const keywords = clean.split(' ').filter(w => w.length > 3 && !stopWords.has(w.toLowerCase()));
    if (keywords.length >= 2) return `${keywords[0]} ${keywords[1]}`.toUpperCase().slice(0, 18);
    if (keywords.length === 1) return `INSIDE ${keywords[0].toUpperCase()}`.slice(0, 18);
    return 'TRUE STORY';
  }

  generateSecondaryText(script, isBunnyTales = false) {
    const preferredSecondary = script?.metadata?.strategy?.preferredThumbnailSecondaryText ?? script?.preferredThumbnailSecondaryText;
    if (typeof preferredSecondary === 'string' && preferredSecondary.trim()) {
      return preferredSecondary.trim().toUpperCase().slice(0, 26);
    }
    // Locked packaging wins (editorial step 3).
    const locked = script.packaging?.thumbnailText ||
      script.metadata?.strategy?.thumbnailText ||
      script.metadata?.strategy?.preferredThumbnailText ||
      script.metadata?.strategy?.packaging?.thumbnails?.find(
        item => item.id === script.metadata.strategy.packaging.selected?.thumbnailId
      )?.text;
    if (locked) return locked.toUpperCase();
    if (isBunnyTales) {
      const title = String(script?.title || '');
      const hook = String(script?.hook?.text || '');
      if (/bottle|soda|cola|drink|tonic/i.test(`${title} ${hook}`)) return 'FROM TONIC TO EMPIRE';
      const year = `${title} ${hook}`.match(/\b(1[6-9]\d{2}|20[0-2]\d)\b/);
      if (year) return `DOCUMENTED: ${year[1]}`;
      return 'THE UNTOLD HISTORY';
    }

    if (script.metadata && script.metadata.strategy) {
      const strategy = script.metadata.strategy;
      
      if (strategy.contentType === 'Tutorial') {
        return 'STEP BY STEP';
      } else if (strategy.contentType === 'List') {
        return 'TOP PICKS';
      } else if (strategy.contentType === 'Review') {
        return 'HONEST REVIEW';
      }
    }
    
    return 'SEE WHY';
  }

  selectComposition() {
    const compositions = [
      'rule-of-thirds',
      'centered',
      'diagonal',
      'golden-ratio',
      'symmetrical'
    ];
    
    return compositions[Math.floor(Math.random() * compositions.length)];
  }

  selectEffects() {
    return {
      blur: Math.random() > 0.5,
      vignette: Math.random() > 0.7,
      glow: Math.random() > 0.6,
      shadow: true,
      border: Math.random() > 0.8
    };
  }

  async createPrompt(concept) {
    const prompt = `Create a YouTube thumbnail with the following specifications:
    Style: ${concept.style}
    Primary Text: "${concept.primaryText}"
    Secondary Text: "${concept.secondaryText}"
    Color Scheme: ${concept.colors.primary}, ${concept.colors.secondary}, ${concept.colors.accent}
    Elements to include: ${concept.elements.join(', ')}
    Emotional tone: ${concept.emotion}
    Composition: ${concept.composition}
    
    The thumbnail should be eye-catching, professional, and optimized for high click-through rate.
    Resolution: 1280x720px
    Format: High contrast, bold text, clear imagery`;
    
    return prompt;
  }

  async createThumbnail(concept, suffix = '') {
    // Create a base thumbnail using Sharp
    const width = 1280;
    const height = 720;
    
    const marker = suffix ? `_${suffix}` : '';
    const outputPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail${marker}_${Date.now()}.png`);
    
    // Create gradient background
    const svg = `
      <svg width="${width}" height="${height}">
        <defs>
          <linearGradient id="gradient" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" style="stop-color:${this.hexToRgb(concept.colors.primary)};stop-opacity:1" />
            <stop offset="100%" style="stop-color:${this.hexToRgb(concept.colors.secondary)};stop-opacity:1" />
          </linearGradient>
        </defs>
        <rect width="${width}" height="${height}" fill="url(#gradient)" />
      </svg>
    `;
    
    await sharp(Buffer.from(svg))
      .resize(width, height)
      .png()
      .toFile(outputPath);
    
    return outputPath;
  }

  hexToRgb(color) {
    // Color name to hex mapping
    const colors = {
      'blue': '#0066CC',
      'red': '#CC0000',
      'green': '#00CC66',
      'yellow': '#FFCC00',
      'purple': '#6600CC',
      'orange': '#FF6600',
      'white': '#FFFFFF',
      'black': '#000000',
      'gray': '#808080',
      'dark blue': '#003366',
      'gold': '#FFD700'
    };
    
    return colors[color] || '#000000';
  }

  async addTextOverlay(imagePath, concept, suffix = '') {
    const marker = suffix ? `_${suffix}` : '';
    const outputPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_final${marker}_${Date.now()}.png`);

    const primaryRaw = String(concept.primaryText || 'TRUE STORY').trim().slice(0, 22);
    const words = primaryRaw.split(/\s+/).filter(Boolean);
    let line1 = primaryRaw;
    let line2 = '';
    if (words.length >= 2) {
      const splitAt = Math.ceil(words.length / 2);
      line1 = words.slice(0, splitAt).join(' ');
      line2 = words.slice(splitAt).join(' ');
    }
    const maxLineLen = Math.max(line1.length, line2.length);
    const primaryFontSize = line2
      ? (maxLineLen > 9 ? 76 : maxLineLen > 6 ? 90 : 104)
      : (maxLineLen > 12 ? 70 : maxLineLen > 8 ? 84 : 98);
    const secondaryText = String(concept.secondaryText || 'UNTOLD HISTORY').slice(0, 26);
    const badgeW = Math.min(460, Math.max(260, secondaryText.length * 19 + 48));
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const textSvg = `
      <svg width="1280" height="720">
        <defs>
          <linearGradient id="leftScrim" x1="0%" y1="0%" x2="65%" y2="0%">
            <stop offset="0%" style="stop-color:#050811;stop-opacity:0.86" />
            <stop offset="60%" style="stop-color:#050811;stop-opacity:0.42" />
            <stop offset="100%" style="stop-color:#050811;stop-opacity:0" />
          </linearGradient>
          <filter id="dropShadow" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#000000" flood-opacity="0.9" />
          </filter>
        </defs>
        <style>
          .primary {
            fill: #FFE14D;
            font-size: ${primaryFontSize}px;
            font-weight: 900;
            font-family: 'DejaVu Sans', Impact, 'Arial Black', sans-serif;
            text-anchor: start;
            stroke: #080A0F;
            stroke-width: 14px;
            paint-order: stroke fill;
          }
          .primaryWhite {
            fill: #FFFFFF;
            font-size: ${primaryFontSize}px;
            font-weight: 900;
            font-family: 'DejaVu Sans', Impact, 'Arial Black', sans-serif;
            text-anchor: start;
            stroke: #080A0F;
            stroke-width: 14px;
            paint-order: stroke fill;
          }
          .secondary {
            fill: #FFFFFF;
            font-size: 28px;
            font-weight: 800;
            font-family: 'DejaVu Sans', Impact, 'Arial Black', sans-serif;
            text-anchor: middle;
            letter-spacing: 1.5px;
          }
          .badge {
            fill: #D91B22;
            rx: 12px;
            ry: 12px;
            stroke: rgba(255,255,255,0.88);
            stroke-width: 3px;
          }
        </style>
        <rect x="0" y="0" width="840" height="720" fill="url(#leftScrim)" />
        <rect x="64" y="136" width="${badgeW}" height="54" class="badge" filter="url(#dropShadow)" />
        <text x="${64 + badgeW / 2}" y="173" class="secondary">${esc(secondaryText)}</text>
        <text x="64" y="300" class="primaryWhite" filter="url(#dropShadow)">${esc(line1)}</text>
        ${line2 ? `<text x="64" y="${300 + Math.round(primaryFontSize * 1.12)}" class="primary" filter="url(#dropShadow)">${esc(line2)}</text>` : ''}
      </svg>
    `;

    const textOverlay = await sharp(Buffer.from(textSvg)).png().toBuffer();

    await sharp(imagePath)
      .resize(1280, 720, { fit: 'cover', position: 'centre' })
      .composite([{
        input: textOverlay,
        top: 0,
        left: 0
      }])
      .toFile(outputPath);

    return outputPath;
  }

  async optimizeForYouTube(imagePath, suffix = '') {
    const marker = suffix ? `_${suffix}` : '';
    const outputPath = path.join(__dirname, '..', 'uploads', 'thumbnails', `thumbnail_optimized${marker}_${Date.now()}.jpg`);
    
    // YouTube optimization: JPEG format, proper compression
    await sharp(imagePath)
      .resize(1280, 720, {
        fit: 'cover',
        position: 'centre'
      })
      .jpeg({
        quality: 90,
        progressive: true,
        optimizeScans: true
      })
      .toFile(outputPath);
    
    // Verify file size (YouTube limit is 2MB)
    const stats = await fs.stat(outputPath);
    if (stats.size > 2 * 1024 * 1024) {
      // Re-compress if too large
      await sharp(imagePath)
        .resize(1280, 720)
        .jpeg({ quality: 80 })
        .toFile(outputPath);
    }
    
    return outputPath;
  }

  async getFileSize(filePath) {
    const stats = await fs.stat(filePath);
    return stats.size;
  }

  async generateABVariants(concept) {
    const concepts = [
      {
        label: 'Color contrast',
        concept: {
          ...concept,
          colors: {
            primary: concept.colors.secondary,
            secondary: concept.colors.primary,
            accent: concept.colors.accent
          }
        }
      },
      {
        label: 'Alternate promise',
        concept: { ...concept, primaryText: this.generateAlternativeText(concept.primaryText) }
      },
      {
        label: 'Centered composition',
        concept: { ...concept, composition: 'centered' }
      }
    ];
    const variants = [];
    for (let index = 0; index < concepts.length; index++) {
      const { label, concept: variantConcept } = concepts[index];
      const suffix = `experiment_${index + 1}`;
      const base = await this.createThumbnail(variantConcept, suffix);
      const overlay = await this.addTextOverlay(base, variantConcept, suffix);
      const optimized = await this.optimizeForYouTube(overlay, suffix);
      variants.push({ label, path: optimized, concept: variantConcept });
    }
    return variants;
  }

  generateAlternativeText(originalText) {
    const alternatives = {
      'HOW': 'WHY',
      'BEST': 'TOP',
      'GUIDE': 'SECRETS',
      'TRUTH': 'FACTS',
      'ULTIMATE': 'COMPLETE'
    };
    
    return alternatives[originalText] || originalText + '!';
  }
}

module.exports = { ThumbnailDesignerAgent };
