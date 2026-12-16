const axios = require('axios');
const { Logger } = require('./logger');

class TopicResearchService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('TopicResearch');
    this.timeoutMs = Number(options.timeoutMs || 3500);
    this.userAgent = options.userAgent || 'BunnyTalesStudioBot/1.0 (https://github.com/youtube-automation-agent)';
  }

  extractSearchQuery(topic) {
    const raw = String(topic || '').trim();
    if (!raw) return '';
    const stopWords = new Set([
      'how', 'why', 'what', 'when', 'where', 'who', 'which', 'did', 'does', 'do', 'was', 'were', 'is', 'are',
      'the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'into', 'over', 'behind',
      'became', 'become', 'one', 'most', 'world', "world's", 'worlds', 'recognised', 'recognized', 'famous',
      'biggest', 'greatest', 'entire', 'history', 'story', 'explained', 'secret', 'secrets', 'actually',
      'drinks', 'drink', 'product', 'products', 'company', 'companies', 'simple', 'global', 'legend'
    ]);
    const hyphenated = raw.match(/\b[A-Za-z0-9]+-[A-Za-z0-9]+\b/g) || [];
    const tokens = raw
      .replace(/[?!.,:;"'()[\]{}]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const meaningful = tokens.filter(t => !stopWords.has(t.toLowerCase()));
    if (hyphenated.length) {
      const firstEntity = hyphenated[0];
      const extras = meaningful.filter(t => t.toLowerCase() !== firstEntity.toLowerCase()).slice(0, 2);
      return [firstEntity, ...extras].join(' ').trim();
    }
    return (meaningful.length ? meaningful.slice(0, 5) : tokens.slice(0, 5)).join(' ').trim();
  }

  async researchTopic(topic, options = {}) {
    const cleanTopic = String(topic || '').trim();
    if (!cleanTopic) return { sources: [], brief: '' };

    const searchQuery = this.extractSearchQuery(cleanTopic) || cleanTopic;
    const limit = Math.max(1, Math.min(5, Number(options.limit || 3)));
    try {
      const searchRes = await axios.get('https://en.wikipedia.org/w/api.php', {
        params: {
          action: 'query',
          list: 'search',
          srsearch: searchQuery,
          srlimit: limit,
          format: 'json',
          utf8: 1
        },
        timeout: this.timeoutMs,
        headers: { 'User-Agent': this.userAgent }
      });

      const hits = searchRes?.data?.query?.search || [];
      if (!hits.length) return { sources: [], brief: '' };

      const sources = [];
      const briefParts = [];

      for (const hit of hits.slice(0, limit)) {
        const title = String(hit?.title || '').trim();
        if (!title) continue;
        try {
          const encodedTitle = encodeURIComponent(title.replace(/\s+/g, '_'));
          const summaryRes = await axios.get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodedTitle}`, {
            timeout: this.timeoutMs,
            headers: { 'User-Agent': this.userAgent }
          });
          const data = summaryRes?.data || {};
          const pageUrl = data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodedTitle}`;
          const extract = String(data.extract || '').trim().slice(0, 900);
          if (!extract) continue;

          sources.push({
            url: pageUrl,
            title: data.title || title,
            publisher: 'Wikipedia',
            sourceType: 'article',
            status: 'verified',
            notes: extract.slice(0, 280)
          });
          briefParts.push(`SOURCE [${data.title || title}] (${pageUrl}):\n${extract}`);
        } catch (_summaryErr) {
          // Skip individual page timeout cleanly
        }
      }

      if (sources.length) {
        this.logger.info(`Gathered ${sources.length} reference source(s) for "${cleanTopic}"`);
      }
      return {
        sources,
        brief: briefParts.join('\n\n')
      };
    } catch (error) {
      this.logger.warn(`Topic research unavailable (${error.message}); continuing without external brief`);
      return { sources: [], brief: '' };
    }
  }
}

module.exports = { TopicResearchService };

