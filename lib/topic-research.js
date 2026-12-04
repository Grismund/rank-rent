// National topic-level keyword research (non-local): seed expansion, trend slope,
// intent classification, theme clustering, opportunity scoring, SERP parsing.

const MAX_SEEDS_PER_REQUEST = 20

/**
 * Build keywords_for_keywords request bodies per theme, chunked to the 20-seed API limit.
 * @param {{ theme: string, seeds: string[] }[]} groups
 * @returns {{ theme: string, body: object }[]}
 */
export function buildTopicSeedRequests(groups) {
  const out = []
  for (const { theme, seeds } of groups) {
    for (let i = 0; i < seeds.length; i += MAX_SEEDS_PER_REQUEST) {
      out.push({
        theme,
        body: {
          keywords: seeds.slice(i, i + MAX_SEEDS_PER_REQUEST),
          location_code: 2840,
          language_code: 'en',
          sort_by: 'search_volume',
          search_partners: false,
        },
      })
    }
  }
  return out
}

/**
 * Normalize Google Ads keyword results, keeping competition and the monthly series.
 * @param {object[]} apiResults
 */
export function extractKeywordRows(apiResults) {
  const rows = []
  for (const resp of apiResults) {
    const result = resp?.tasks?.[0]?.result
    if (!Array.isArray(result)) continue
    for (const r of result) {
      const monthly = (r.monthly_searches || [])
        .map(m => ({ date: `${m.year}-${String(m.month).padStart(2, '0')}`, volume: m.search_volume || 0 }))
        .sort((a, b) => a.date.localeCompare(b.date))
      rows.push({
        keyword: String(r.keyword).toLowerCase(),
        search_volume: r.search_volume || 0,
        cpc: r.cpc || 0,
        competition: typeof r.competition_index === 'number' ? r.competition_index / 100 : null,
        monthly,
      })
    }
  }
  return rows
}

const avg = arr => arr.reduce((s, v) => s + v, 0) / arr.length

/**
 * Compare the last 3 months to the first 3 months of the series.
 * @param {{ volume: number }[]} monthly - oldest first
 * @returns {{ pct: number|null, label: 'rising'|'flat'|'falling' } | null}
 */
export function trendSlope(monthly) {
  if (!monthly || monthly.length < 6) return null
  const vols = monthly.map(m => m.volume)
  const first = avg(vols.slice(0, 3))
  const last = avg(vols.slice(-3))
  if (first === 0) return { pct: null, label: last > 0 ? 'rising' : 'flat' }
  const pct = Math.round(((last - first) / first) * 100)
  const label = pct > 20 ? 'rising' : pct < -20 ? 'falling' : 'flat'
  return { pct, label }
}

const INTENT_PATTERNS = {
  learn: /\b(how to|tutorial|tutorials|for beginners|learn|learning|guide|step by step)\b/,
  buy: /\b(course|courses|class|classes|curriculum|camp|camps|program|lessons?|bootcamp)\b/,
  tool: /\b(maker|generator|app|apps|software|tool|tools|engine|platform)\b/,
  question: /^(who|what|why|how|can|is|are|does|do|should|which|when)\b/,
  parent: /\b(kids?|children|child|homeschool\w*|teens?|teenagers?|students?|parents?|middle school|high school|elementary)\b/,
}

/**
 * Classify search intent. Returns every matching intent.
 * @param {string} keyword
 * @returns {string[]}
 */
export function classifyIntent(keyword) {
  const k = keyword.toLowerCase()
  return Object.entries(INTENT_PATTERNS).filter(([, re]) => re.test(k)).map(([name]) => name)
}

const STOPWORDS = new Set(['a', 'an', 'the', 'for', 'to', 'of', 'and', 'in', 'on', 'with', 'how', 'what', 'is', 'are', 'my', 'your', 'i', 'can', 'do', 'best', 'free', 'online'])
const tokens = s => s.toLowerCase().split(/[^a-z0-9]+/).filter(t => t && !STOPWORDS.has(t))

/**
 * Assign each keyword to the seed group sharing the most tokens; dedupe keeping max volume.
 * @param {{ keyword: string, search_volume: number }[]} rows
 * @param {{ theme: string, seeds: string[] }[]} groups
 */
export function clusterByTheme(rows, groups) {
  const best = new Map()
  for (const r of rows) {
    const prev = best.get(r.keyword)
    if (!prev || r.search_volume > prev.search_volume) best.set(r.keyword, r)
  }
  const groupTokens = groups.map(g => ({ theme: g.theme, set: new Set(g.seeds.flatMap(tokens)) }))
  return [...best.values()].map(r => {
    const kt = tokens(r.keyword)
    let theme = 'other'
    let top = 0
    for (const g of groupTokens) {
      const overlap = kt.filter(t => g.set.has(t)).length
      if (overlap > top) { top = overlap; theme = g.theme }
    }
    return { ...r, theme }
  })
}

const INTENT_WEIGHTS = { parent: 10, buy: 9, learn: 8, question: 5, tool: 4 }

/**
 * Opportunity score 0-100: volume (35), trend (20), intent fit (25), low competition (10), cpc (10).
 */
export function scoreOpportunity({ search_volume, trend, intents = [], competition, cpc = 0 }) {
  if (!search_volume) return 0
  const vol = Math.min(Math.log10(search_volume + 1) / 5, 1) * 35
  const pct = trend?.pct
  const trendScore = pct == null ? 10 : ((Math.max(-50, Math.min(pct, 100)) + 50) / 150) * 20
  const intent = Math.min(intents.reduce((s, i) => s + (INTENT_WEIGHTS[i] || 0), 0), 25)
  const comp = competition == null ? 5 : (1 - competition) * 10
  const cpcScore = Math.min(cpc / 5, 1) * 10
  return Math.round((vol + trendScore + intent + comp + cpcScore) * 10) / 10
}

const COSTS = { expand: 0.09, trends: 0.01, youtube: 0.006, questions: 0.006 }

/**
 * Estimate DataForSEO spend per step; flag steps over $1.
 */
export function estimateTopicCost({ seedRequests = 0, trendsQueries = 0, youtubeQueries = 0, serpQueries = 0 }) {
  const steps = {
    expand: seedRequests * COSTS.expand,
    trends: trendsQueries * COSTS.trends,
    youtube: youtubeQueries * COSTS.youtube,
    questions: serpQueries * COSTS.questions,
  }
  const total = Object.values(steps).reduce((s, v) => s + v, 0)
  const overLimit = Object.entries(steps).filter(([, v]) => v > 1).map(([k]) => k)
  return { steps, total, overLimit }
}

const median = arr => {
  if (arr.length === 0) return null
  const s = [...arr].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const parseTimestamp = ts => {
  if (!ts) return null
  const d = new Date(String(ts).replace(' ', 'T').replace(' ', ''))
  return isNaN(d) ? null : d
}

/**
 * Summarize a YouTube SERP: top 10 videos, median views/age, and a content-gap flag
 * (gap = no videos, median age > 2 years, or median views < 10k).
 */
export function summarizeYoutubeResults(items, now = new Date()) {
  const videos = items.filter(i => i.type === 'youtube_video').slice(0, 10).map(v => {
    const d = parseTimestamp(v.timestamp)
    return {
      title: v.title,
      channel: v.channel_name,
      views: v.views_count || 0,
      ageYears: d ? Math.round(((now - d) / (365.25 * 864e5)) * 10) / 10 : null,
      url: v.url,
    }
  })
  if (videos.length === 0) return { videos: [], medianViews: 0, medianAgeYears: null, gap: true }
  const medianViews = median(videos.map(v => v.views))
  const medianAgeYears = median(videos.map(v => v.ageYears).filter(a => a != null))
  const gap = medianViews < 10000 || (medianAgeYears != null && medianAgeYears > 2)
  return { videos, medianViews, medianAgeYears, gap }
}

/**
 * Pull People Also Ask questions and related searches from a Google organic SERP.
 */
export function extractQuestions(items) {
  const questions = new Set()
  const related = new Set()
  for (const it of items) {
    if (it.type === 'people_also_ask') for (const q of it.items || []) if (q?.title) questions.add(q.title)
    if (it.type === 'related_searches') for (const r of it.items || []) if (typeof r === 'string') related.add(r)
  }
  return { questions: [...questions], related: [...related] }
}

/**
 * Average Google Trends graph values per keyword per calendar year.
 * @param {{ date_from: string, values: (number|null)[] }[]} data
 * @param {string[]} keywords - in the same order as the values array
 * @returns {Object<string, Object<string, number>>}
 */
export function trendsYearlyAverages(data, keywords) {
  if (!data || data.length === 0) return {}
  const out = {}
  keywords.forEach((kw, idx) => {
    const buckets = {}
    for (const d of data) {
      const year = String(d.date_from).slice(0, 4)
      ;(buckets[year] ||= []).push(d.values?.[idx] ?? 0)
    }
    out[kw] = Object.fromEntries(Object.entries(buckets).map(([y, v]) => [y, Math.round(avg(v))]))
  })
  return out
}
