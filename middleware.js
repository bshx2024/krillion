// Vercel Edge Middleware
// 仅对已知搜索引擎/AI爬虫访问真实页面时执行轻量级非阻塞计数（真人访客已由前端 app.js 静默上报 /api/stats）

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

const BOT_META_KEY = 'krillion_bot_meta';
const BOT_DAILY_KEY = 'krillion_bot_daily';
const BOT_UPDATED_KEY = 'krillion_bot_last_updated';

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

function isTrackablePagePath(pathname) {
  if (!pathname) return false;
  const lower = pathname.toLowerCase();

  if (
    lower === '/api' ||
    lower.startsWith('/api/') ||
    lower.startsWith('/__stats') ||
    lower.startsWith('/assets/') ||
    lower.startsWith('/_next/') ||
    lower === '/robots.txt' ||
    lower === '/favicon.ico' ||
    lower === '/llms.txt' ||
    lower === '/today.txt' ||
    lower.includes('sitemap') ||
    lower.includes('indexnow')
  ) {
    return false;
  }

  const lastSegment = lower.slice(lower.lastIndexOf('/') + 1);
  if (lastSegment.includes('.') && !lastSegment.endsWith('.html') && !lastSegment.endsWith('.htm')) {
    return false;
  }

  return true;
}

function matchKnownBot(ua) {
  if (!ua) return null;
  for (const bot of KNOWN_BOTS) {
    if (bot.match.test(ua)) {
      return bot;
    }
  }
  return null;
}

export const config = {
  matcher: [
    /*
     * 仅匹配 HTML / 干净页面路径；排除：
     * - /api/* 与 /__stats*
     * - /assets/* 与 /_next/*
     * - /robots.txt、*sitemap*、*indexnow*、/favicon.ico、/llms.txt、/today.txt
     * - 所有静态资源扩展名（.html/.htm 除外）
     */
    '/((?!api(?:/|$)|__stats|assets/|_next/|robots\\.txt$|favicon\\.ico$|llms\\.txt$|today\\.txt$|.*[sS]itemap.*|.*[iI]ndex[nN]ow.*|.*\\.(?:jpg|jpeg|gif|png|webp|avif|svg|ico|css|js|mjs|cjs|map|json|xml|txt|woff|woff2|ttf|otf|eot|mp3|mp4|webm|ogg|wav|pdf|zip|gz|br|webmanifest)$).*)',
  ],
};

export default function middleware(request, event) {
  if (!request) {
    return;
  }

  if (request.method && request.method !== 'GET' && request.method !== 'HEAD') {
    return;
  }

  let pathname;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return;
  }

  // 防御性路径过滤，避免静态文件与内部接口触发任何统计逻辑
  if (!isTrackablePagePath(pathname)) {
    return;
  }

  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return;
  }

  // 仅对已知爬虫做轻量级 O(1) 异步计数；普通访客直接放行，零 Redis 开销
  const ua = request.headers?.get('user-agent') || '';
  const matchedBot = matchKnownBot(ua);
  if (!matchedBot) {
    return;
  }

  const bj = getBeijingTime();
  const baseUrl = redisUrl.replace(/\/+$/, '');
  const pipelineCommands = [
    ['HSETNX', BOT_META_KEY, `${matchedBot.id}:firstSeen`, bj.full],
    ['HSETNX', BOT_META_KEY, `${matchedBot.id}:firstPageSeen`, bj.full],
    ['HINCRBY', BOT_DAILY_KEY, `${matchedBot.id}:${bj.day}`, 1],
    ['SET', BOT_UPDATED_KEY, bj.dateStr]
  ];

  // 原子 pipeline 写入：零 GET、零大 JSON 解析/序列化、固定 ~200B 请求体
  const trackPromise = fetch(`${baseUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${redisToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(pipelineCommands)
  }).catch((err) => {
    console.error('Middleware bot tracking failed:', err);
  });

  // 边缘非阻塞异步执行（Vercel Edge Middleware 的 waitUntil 挂载在第二个参数 event 上）
  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(trackPromise);
  }
}
