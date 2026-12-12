// Vercel Serverless Function: /api/stats
// 提供真实爬虫与访客监控数据的采集、持久化与查询接口

const KNOWN_BOTS = [
  { id: 'googlebot', name: 'Googlebot', match: /googlebot/i, orgMatch: /google/i },
  { id: 'oai-searchbot', name: 'OAI-SearchBot（ChatGPT 搜索索引）', match: /oai-searchbot/i, orgMatch: /openai|microsoft/i },
  { id: 'bingbot', name: 'Bingbot', match: /bingbot/i, orgMatch: /microsoft/i },
  { id: 'applebot', name: 'Applebot', match: /applebot/i, orgMatch: /apple/i },
  { id: 'claudebot', name: 'ClaudeBot', match: /claudebot|anthropic-ai/i, orgMatch: /anthropic|amazon/i },
  { id: 'chatgpt-user', name: 'ChatGPT-User（ChatGPT 替用户读网页）', match: /chatgpt-user/i, orgMatch: /openai|microsoft/i },
  { id: 'gptbot', name: 'GPTBot', match: /gptbot/i, orgMatch: /openai|microsoft/i },
  { id: 'perplexity', name: 'PerplexityBot', match: /perplexitybot/i, orgMatch: /perplexity/i }
];

const COUNTRY_NAMES = {
  CN: '中国',
  US: '美国',
  IN: '印度',
  EC: '厄瓜多尔',
  GB: '英国',
  DE: '德国',
  JP: '日本',
  KR: '韩国',
  CA: '加拿大',
  AU: '澳大利亚',
  FR: '法国',
  SG: '新加坡',
  HK: '中国香港',
  TW: '中国台湾'
};

function getBeijingTime(date = new Date()) {
  const beijingTime = new Date(date.getTime() + (8 * 60 + date.getTimezoneOffset()) * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  const m = pad(beijingTime.getMonth() + 1);
  const d = pad(beijingTime.getDate());
  const h = pad(beijingTime.getHours());
  const min = pad(beijingTime.getMinutes());
  return {
    full: `${m}-${d} ${h}:${min}`,
    day: `${m}-${d}`,
    dateStr: `${beijingTime.getFullYear()}-${m}-${d} ${h}:${min}`
  };
}

function identifyReferrer(referrerUrl) {
  if (!referrerUrl) return '直接访问';
  try {
    const url = new URL(referrerUrl);
    const host = url.hostname.toLowerCase();
    if (host.includes('google.')) return 'Google';
    if (host.includes('chatgpt.com') || host.includes('openai.com')) return 'ChatGPT';
    if (host.includes('bing.com') || host.includes('perplexity.ai')) return 'Bing、Perplexity';
    if (host.includes('twitter.com') || host.includes('x.com')) return 'Twitter/X';
    return host;
  } catch {
    return '直接访问';
  }
}

const LEGACY_STATS_KEY = 'krillion_crawler_analytics';
const BOT_META_KEY = 'krillion_bot_meta';
const BOT_DAILY_KEY = 'krillion_bot_daily';
const BOT_UPDATED_KEY = 'krillion_bot_last_updated';
const MAX_VISITOR_IPS_PER_BUCKET = 1000;

// 内存暂存（当未配置 Redis 时提供单实例临时会话演示）
let inMemoryStats = {
  isConfigured: false,
  bots: {},
  visitors: {},
  visitorIps: {},
  initTime: getBeijingTime().full,
  lastUpdated: getBeijingTime().dateStr
};

function parseRedisHash(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      out[String(raw[i])] = raw[i + 1];
    }
    return out;
  }
  if (typeof raw === 'object') {
    return { ...raw };
  }
  return {};
}

function pruneVisitorIps(visitorIps, currentDay) {
  if (!visitorIps || typeof visitorIps !== 'object') return {};
  const suffix = `:${currentDay}`;
  const pruned = {};
  for (const [key, ips] of Object.entries(visitorIps)) {
    if (!key.endsWith(suffix) || !Array.isArray(ips)) continue;
    pruned[key] = ips.length > MAX_VISITOR_IPS_PER_BUCKET
      ? ips.slice(-MAX_VISITOR_IPS_PER_BUCKET)
      : ips;
  }
  return pruned;
}

function toPublicStats(stats) {
  const { visitorIps: _omitVisitorIps, ...publicView } = stats;
  return publicView;
}

function mergeBotMetrics(baseStats, botMeta, botDaily, botLastUpdated) {
  const mergedBots = {};
  for (const [botId, record] of Object.entries(baseStats.bots || {})) {
    mergedBots[botId] = {
      ...record,
      dailyPages: { ...(record?.dailyPages || {}) }
    };
  }

  const botIds = new Set();
  for (const field of Object.keys(botMeta)) {
    const sep = field.indexOf(':');
    if (sep > 0) botIds.add(field.slice(0, sep));
  }
  for (const field of Object.keys(botDaily)) {
    const sep = field.indexOf(':');
    if (sep > 0) botIds.add(field.slice(0, sep));
  }

  for (const botId of botIds) {
    const botDef = KNOWN_BOTS.find(b => b.id === botId);
    const metaFirstSeen = botMeta[`${botId}:firstSeen`] || null;
    const metaFirstPageSeen = botMeta[`${botId}:firstPageSeen`] || null;

    if (!mergedBots[botId]) {
      const firstSeen = metaFirstSeen || metaFirstPageSeen || '-';
      const firstPageSeen = metaFirstPageSeen
        ? (metaFirstPageSeen === firstSeen ? '同时' : metaFirstPageSeen)
        : null;
      mergedBots[botId] = {
        name: botDef ? botDef.name : botId,
        firstSeen,
        actionNote: '',
        firstPageSeen,
        dailyPages: {}
      };
    } else if (!mergedBots[botId].firstPageSeen && metaFirstPageSeen) {
      mergedBots[botId].firstPageSeen = metaFirstPageSeen;
    }

    const prefix = `${botId}:`;
    for (const [field, rawCount] of Object.entries(botDaily)) {
      if (!field.startsWith(prefix)) continue;
      const day = field.slice(prefix.length);
      const count = Number(rawCount) || 0;
      if (count > 0) {
        mergedBots[botId].dailyPages[day] = (mergedBots[botId].dailyPages[day] || 0) + count;
      }
    }
  }

  let lastUpdated = baseStats.lastUpdated;
  if (botLastUpdated && (!lastUpdated || String(botLastUpdated) > String(lastUpdated))) {
    lastUpdated = String(botLastUpdated);
  }

  return toPublicStats({
    ...baseStats,
    bots: mergedBots,
    lastUpdated
  });
}

async function runRedisPipeline(commands) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return null;
  }

  const baseUrl = redisUrl.replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${redisToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });
  return res.json();
}

async function getBaseStatsFromRedis() {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!redisUrl || !redisToken) {
    return { ...inMemoryStats, isConfigured: false };
  }

  try {
    const baseUrl = redisUrl.replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/get/${LEGACY_STATS_KEY}`, {
      headers: { Authorization: `Bearer ${redisToken}` }
    });
    const data = await res.json();
    if (data && data.result) {
      const parsed = typeof data.result === 'string' ? JSON.parse(data.result) : data.result;
      return { ...parsed, isConfigured: true };
    }
  } catch (err) {
    console.error('Failed to read from Upstash Redis:', err);
  }

  return { ...inMemoryStats, isConfigured: true };
}

async function getMergedStatsFromRedis() {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!redisUrl || !redisToken) {
    return toPublicStats({ ...inMemoryStats, isConfigured: false });
  }

  try {
    const results = await runRedisPipeline([
      ['GET', LEGACY_STATS_KEY],
      ['HGETALL', BOT_META_KEY],
      ['HGETALL', BOT_DAILY_KEY],
      ['GET', BOT_UPDATED_KEY]
    ]);

    let baseStats = { ...inMemoryStats, isConfigured: true };
    const legacyRaw = results?.[0]?.result;
    if (legacyRaw) {
      const parsed = typeof legacyRaw === 'string' ? JSON.parse(legacyRaw) : legacyRaw;
      baseStats = { ...parsed, isConfigured: true };
    }

    const botMeta = parseRedisHash(results?.[1]?.result);
    const botDaily = parseRedisHash(results?.[2]?.result);
    const botLastUpdated = results?.[3]?.result || null;

    return mergeBotMetrics(baseStats, botMeta, botDaily, botLastUpdated);
  } catch (err) {
    console.error('Failed to read merged stats from Upstash Redis:', err);
    return toPublicStats({ ...inMemoryStats, isConfigured: true });
  }
}

async function saveStatsToRedis(stats) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  inMemoryStats = stats;

  if (!redisUrl || !redisToken) {
    return false;
  }

  try {
    const baseUrl = redisUrl.replace(/\/+$/, '');
    const payload = JSON.stringify({ ...stats, isConfigured: true });
    await fetch(`${baseUrl}/set/${LEGACY_STATS_KEY}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    return true;
  } catch (err) {
    console.error('Failed to save to Upstash Redis:', err);
    return false;
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const ua = req.headers['user-agent'] || '';
  const bj = getBeijingTime();

  // 1. POST 请求：上报或调试
  if (req.method === 'POST') {
    const body = req.body || {};

    // 重置统计
    if (body.action === 'reset') {
      const fresh = {
        isConfigured: Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN),
        bots: {},
        visitors: {},
        visitorIps: {},
        initTime: bj.full,
        lastUpdated: bj.dateStr
      };
      await saveStatsToRedis(fresh);
      try {
        await runRedisPipeline([
          ['DEL', BOT_META_KEY, BOT_DAILY_KEY, BOT_UPDATED_KEY]
        ]);
      } catch (err) {
        console.error('Failed to clear bot keys in Upstash Redis:', err);
      }
      return res.status(200).json({ ok: true, stats: toPublicStats(fresh) });
    }

    const stats = await getBaseStatsFromRedis();

    // 访客静默心跳上报
    if (body.action === 'track_visit') {
      const isBrowser = /mozilla/i.test(ua) && !/bot|spider|crawl|slurp|curl|wget|python|headless/i.test(ua);
      if (isBrowser) {
        if (!stats.visitors) stats.visitors = {};
        const prevIpKeyCount = Object.keys(stats.visitorIps || {}).length;
        stats.visitorIps = pruneVisitorIps(stats.visitorIps, bj.day);
        let hasChanges = Object.keys(stats.visitorIps).length !== prevIpKeyCount;

        const ref = body.referrer || req.headers['referer'] || '';
        const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').split(',')[0].trim();
        const countryCode = (req.headers['x-vercel-ip-country'] || '').toUpperCase();
        const countryName = COUNTRY_NAMES[countryCode] || countryCode || '海外';
        const source = identifyReferrer(ref);
        const landingPath = body.path === '/' ? '首页' : (body.path || '首页');

        if (!stats.visitors[source]) {
          stats.visitors[source] = {
            firstVisitor: {
              time: bj.full,
              country: countryName,
              path: landingPath
            },
            dailyCounts: {}
          };
          hasChanges = true;
        }

        const uvKey = `${source}:${bj.day}`;
        if (!stats.visitorIps[uvKey]) {
          stats.visitorIps[uvKey] = [];
        }

        if (!stats.visitorIps[uvKey].includes(ip)) {
          if (stats.visitorIps[uvKey].length < MAX_VISITOR_IPS_PER_BUCKET) {
            stats.visitorIps[uvKey].push(ip);
          }
          const vRecord = stats.visitors[source];
          vRecord.dailyCounts[bj.day] = (vRecord.dailyCounts[bj.day] || 0) + 1;
          stats.lastUpdated = bj.dateStr;
          hasChanges = true;
        }

        if (hasChanges) {
          await saveStatsToRedis(stats);
        }
      }
      return res.status(200).json({ ok: true });
    }

    // 模拟爬虫
    if (body.action === 'mock_bot') {
      const bot = KNOWN_BOTS.find(b => b.id === body.botId) || KNOWN_BOTS[0];
      if (!stats.bots) stats.bots = {};
      if (!stats.bots[bot.id]) {
        stats.bots[bot.id] = {
          name: bot.name,
          firstSeen: bj.full,
          actionNote: body.actionNote || '',
          firstPageSeen: body.firstPageSeen || '同时',
          dailyPages: {}
        };
      }
      stats.bots[bot.id].dailyPages[bj.day] = (stats.bots[bot.id].dailyPages[bj.day] || 0) + 1;
      stats.lastUpdated = bj.dateStr;
      await saveStatsToRedis(stats);
      const merged = await getMergedStatsFromRedis();
      return res.status(200).json({ ok: true, stats: merged });
    }

    // 模拟访客
    if (body.action === 'mock_visitor') {
      const source = body.source || 'Google';
      if (!stats.visitors) stats.visitors = {};
      if (!stats.visitors[source]) {
        stats.visitors[source] = {
          firstVisitor: {
            time: bj.full,
            country: body.country || '美国',
            path: '首页'
          },
          dailyCounts: {}
        };
      }
      stats.visitors[source].dailyCounts[bj.day] = (stats.visitors[source].dailyCounts[bj.day] || 0) + 1;
      stats.lastUpdated = bj.dateStr;
      await saveStatsToRedis(stats);
      const merged = await getMergedStatsFromRedis();
      return res.status(200).json({ ok: true, stats: merged });
    }
  }

  // 2. GET 请求：返回统计数据，同时检查直访接口的已知爬虫
  const matchedBot = KNOWN_BOTS.find(b => b.match.test(ua));
  if (matchedBot) {
    if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      try {
        await runRedisPipeline([
          ['HSETNX', BOT_META_KEY, `${matchedBot.id}:firstSeen`, bj.full],
          ['HSETNX', BOT_META_KEY, `${matchedBot.id}:firstPageSeen`, bj.full],
          ['HINCRBY', BOT_DAILY_KEY, `${matchedBot.id}:${bj.day}`, 1],
          ['SET', BOT_UPDATED_KEY, bj.dateStr]
        ]);
      } catch (err) {
        console.error('Failed to record direct bot hit in Upstash Redis:', err);
      }
    } else {
      if (!inMemoryStats.bots) inMemoryStats.bots = {};
      if (!inMemoryStats.bots[matchedBot.id]) {
        inMemoryStats.bots[matchedBot.id] = {
          name: matchedBot.name,
          firstSeen: bj.full,
          actionNote: '（直访统计接口）',
          firstPageSeen: '同时',
          dailyPages: {}
        };
      }
      inMemoryStats.bots[matchedBot.id].dailyPages[bj.day] =
        (inMemoryStats.bots[matchedBot.id].dailyPages[bj.day] || 0) + 1;
      inMemoryStats.lastUpdated = bj.dateStr;
    }
  }

  const mergedStats = await getMergedStatsFromRedis();
  return res.status(200).json(mergedStats);
}
