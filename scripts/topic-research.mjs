#!/usr/bin/env node
// scripts/topic-research.mjs
// National topic research for the course launch (not part of the rank-rent candidate pipeline).
// Usage: node scripts/topic-research.mjs <expand|trends|youtube|questions|report|all> [--dry-run] [--approve]

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { createClient } from '../lib/dataforseo-client.js'
import {
  buildTopicSeedRequests, extractKeywordRows, trendSlope, classifyIntent, clusterByTheme,
  scoreOpportunity, estimateTopicCost, summarizeYoutubeResults, extractQuestions, trendsYearlyAverages,
} from '../lib/topic-research.js'

const DIR = 'research/course-launch'
const RAW = `${DIR}/raw`
const YT_TOP = 25
const SERP_TOP = 20

const args = process.argv.slice(2)
const step = args.find(a => !a.startsWith('--')) || 'all'
const dryRun = args.includes('--dry-run')
const approve = args.includes('--approve')

const seeds = JSON.parse(readFileSync(`${DIR}/seeds.json`, 'utf8'))
const readRaw = name => existsSync(`${RAW}/${name}.json`) ? JSON.parse(readFileSync(`${RAW}/${name}.json`, 'utf8')) : null
const writeRaw = (name, data) => writeFileSync(`${RAW}/${name}.json`, JSON.stringify(data, null, 2))

let client
const api = () => {
  if (client) return client
  const base = createClient.fromEnvContent(readFileSync(`${process.env.HOME}/.config/rank-rent/.env`, 'utf8'))
  const apiPost = async (path, data, tries = 3) => {
    try { return await base.apiPost(path, data) } catch (e) {
      if (tries <= 1) throw e
      console.warn(`  retrying after ${e.cause?.code || e.message}`)
      await base.sleep(3000)
      return apiPost(path, data, tries - 1)
    }
  }
  client = { ...base, apiPost }
  return client
}

function gate(stepName, counts) {
  const cost = estimateTopicCost(counts)
  console.log(`\n── ${stepName}: est $${cost.total.toFixed(3)}`)
  if (cost.overLimit.length && !approve) {
    console.error(`Step over $1 (${cost.overLimit.join(', ')}). Re-run with --approve after operator approval.`)
    process.exit(1)
  }
  return !dryRun
}

function scoredRows() {
  const raw = readRaw('expand')
  if (!raw) throw new Error('Run the expand step first.')
  const rows = clusterByTheme(extractKeywordRows(raw.map(r => r.resp)), seeds.groups)
  return rows.map(r => {
    const intents = classifyIntent(r.keyword)
    const trend = trendSlope(r.monthly)
    return { ...r, intents, trend, score: scoreOpportunity({ ...r, intents, trend }) }
  }).sort((a, b) => b.score - a.score)
}
function probeRows() {
  const raw = readRaw('probe')
  if (!raw) return []
  return extractKeywordRows([raw]).map(r => {
    const intents = classifyIntent(r.keyword)
    const trend = trendSlope(r.monthly)
    return { ...r, theme: 'probe', intents, trend, score: scoreOpportunity({ ...r, intents, trend }) }
  }).sort((a, b) => b.score - a.score)
}
// YouTube/question targets come from the curated probe list (niche-specific), not the noisy expansion.
const topTargets = n => {
  const p = probeRows().filter(r => r.search_volume >= 50)
  return (p.length ? p : scoredRows().filter(r => r.theme !== 'other')).slice(0, n)
}

async function probe() {
  if (!gate('probe', { seedRequests: 1 })) return console.log(`  ${seeds.probe.length} keywords (dry run)`)
  const resp = await api().apiPost('/v3/keywords_data/google_ads/search_volume/live', [{
    keywords: seeds.probe, location_code: 2840, language_code: 'en', search_partners: false,
  }])
  writeRaw('probe', resp)
}

async function expand() {
  const reqs = buildTopicSeedRequests(seeds.groups)
  if (!gate('expand', { seedRequests: reqs.length })) return console.log(`  ${reqs.length} requests (dry run)`)
  const out = []
  for (const r of reqs) {
    console.log(`  ${r.theme}: ${r.body.keywords.length} seeds`)
    out.push({ theme: r.theme, resp: await api().apiPost('/v3/keywords_data/google_ads/keywords_for_keywords/live', [r.body]) })
    await api().sleep(500)
  }
  writeRaw('expand', out)
}

async function trends() {
  const queries = seeds.trends.flatMap(keywords => [{ keywords, type: 'web' }, { keywords, type: 'youtube' }])
  if (!gate('trends', { trendsQueries: queries.length })) return console.log(`  ${queries.length} queries (dry run)`)
  const out = []
  for (const q of queries) {
    console.log(`  [${q.type}] ${q.keywords.join(' | ')}`)
    const resp = await api().apiPost('/v3/keywords_data/google_trends/explore/live', [{
      keywords: q.keywords, location_code: 2840, language_code: 'en', type: q.type, time_range: 'past_5_years',
    }])
    const items = resp.tasks?.[0]?.result?.[0]?.items || []
    const graph = items.find(i => i.type === 'google_trends_graph')
    out.push({ ...q, yearly: trendsYearlyAverages(graph?.data || [], q.keywords), resp })
    await api().sleep(500)
  }
  writeRaw('trends', out)
}

async function youtube() {
  const targets = existsSync(`${RAW}/expand.json`) ? topTargets(YT_TOP) : Array(YT_TOP).fill({})
  if (!gate('youtube', { youtubeQueries: targets.length })) return console.log(`  ${targets.length} queries (dry run)`)
  const out = []
  for (const t of targets) {
    console.log(`  ${t.keyword}`)
    const resp = await api().apiPost('/v3/serp/youtube/organic/live/advanced', [{
      keyword: t.keyword, location_code: 2840, language_code: 'en', device: 'desktop', block_depth: 20,
    }])
    out.push({ keyword: t.keyword, summary: summarizeYoutubeResults(resp.tasks?.[0]?.result?.[0]?.items || []) })
    await api().sleep(300)
  }
  writeRaw('youtube', out)
}

async function questions() {
  const targets = existsSync(`${RAW}/expand.json`) ? topTargets(SERP_TOP) : Array(SERP_TOP).fill({})
  if (!gate('questions', { serpQueries: targets.length })) return console.log(`  ${targets.length} queries (dry run)`)
  const out = []
  for (const t of targets) {
    console.log(`  ${t.keyword}`)
    const resp = await api().apiPost('/v3/serp/google/organic/live/advanced', [{
      keyword: t.keyword, location_code: 2840, language_code: 'en', depth: 10,
    }])
    out.push({ keyword: t.keyword, ...extractQuestions(resp.tasks?.[0]?.result?.[0]?.items || []) })
    await api().sleep(300)
  }
  writeRaw('questions', out)
}

const csvCell = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)

function report() {
  const rows = scoredRows()
  const header = ['keyword', 'theme', 'search_volume', 'cpc', 'competition', 'intents', 'trend_pct', 'trend', 'score']
  const lines = rows.map(r => [r.keyword, r.theme, r.search_volume, r.cpc, r.competition ?? '', r.intents.join('|'),
    r.trend?.pct ?? '', r.trend?.label ?? '', r.score].map(csvCell).join(','))
  writeFileSync(`${DIR}/keywords.csv`, [header.join(','), ...lines].join('\n') + '\n')

  const rel = rows.filter(r => r.theme !== 'other')
  const probed = probeRows()
  const fmt = r => `| ${r.keyword} | ${r.theme} | ${r.search_volume.toLocaleString()} | $${r.cpc.toFixed(2)} | ${r.trend?.label ?? '–'} ${r.trend?.pct != null ? `(${r.trend.pct}%)` : ''} | ${r.intents.join(', ')} | ${r.score} |`
  const th = '| Keyword | Theme | Vol/mo | CPC | 12-mo trend | Intent | Score |\n|---|---|---|---|---|---|---|'
  const md = [`# Course-launch keyword research — data sections\n`, `Generated ${new Date().toISOString().slice(0, 10)} from DataForSEO (US, Google Ads + Trends + YouTube SERP). ${rows.length} keywords, ${rel.length} on-theme.\n`]

  md.push('## Theme totals\n', '| Theme | Keywords | Total vol/mo | Rising | Falling |', '|---|---|---|---|---|')
  for (const g of [...seeds.groups.map(g => g.theme), 'other']) {
    const t = rows.filter(r => r.theme === g)
    md.push(`| ${g} | ${t.length} | ${t.reduce((s, r) => s + r.search_volume, 0).toLocaleString()} | ${t.filter(r => r.trend?.label === 'rising').length} | ${t.filter(r => r.trend?.label === 'falling').length} |`)
  }
  if (probed.length) {
    md.push('\n## Curated niche keywords (exact-match volumes)\n', th, ...[...probed].sort((a, b) => b.search_volume - a.search_volume).map(fmt))
    md.push('\n## Curated niche keywords by opportunity score\n', th, ...probed.slice(0, 30).map(fmt))
  }
  md.push('\n## Top 40 opportunity keywords (broad expansion)\n', th, ...rel.slice(0, 40).map(fmt))
  md.push('\n## Fastest-rising (vol ≥ 100)\n', th, ...rel.filter(r => r.search_volume >= 100 && r.trend?.pct != null).sort((a, b) => b.trend.pct - a.trend.pct).slice(0, 25).map(fmt))
  md.push('\n## Buyer-intent terms (course/class/curriculum)\n', th, ...rel.filter(r => r.intents.includes('buy')).sort((a, b) => b.search_volume - a.search_volume).slice(0, 25).map(fmt))
  md.push('\n## Parent/homeschool terms\n', th, ...rel.filter(r => r.intents.includes('parent')).sort((a, b) => b.search_volume - a.search_volume).slice(0, 25).map(fmt))

  const tr = readRaw('trends')
  if (tr) {
    md.push('\n## 5-year Google Trends (yearly avg index, 0–100 relative within each query)\n')
    for (const q of tr) {
      const years = [...new Set(Object.values(q.yearly).flatMap(Object.keys))].sort()
      md.push(`### ${q.type === 'youtube' ? 'YouTube search' : 'Web search'}\n`, `| Keyword | ${years.join(' | ')} |`, `|---|${years.map(() => '---').join('|')}|`)
      for (const [kw, y] of Object.entries(q.yearly)) md.push(`| ${kw} | ${years.map(yr => y[yr] ?? '–').join(' | ')} |`)
      md.push('')
    }
  }

  const yt = readRaw('youtube')
  if (yt) {
    md.push('\n## YouTube competition (top results per keyword)\n', '| Keyword | Gap? | Median views | Median age (yrs) | Top channels |', '|---|---|---|---|---|')
    for (const y of yt) {
      const s = y.summary
      md.push(`| ${y.keyword} | ${s.gap ? '**YES**' : 'no'} | ${Math.round(s.medianViews).toLocaleString()} | ${s.medianAgeYears ?? '–'} | ${[...new Set(s.videos.slice(0, 4).map(v => v.channel))].join(', ')} |`)
    }
  }

  const qs = readRaw('questions')
  if (qs) {
    md.push('\n## Question bank (People Also Ask)\n')
    for (const q of [...new Set(qs.flatMap(x => x.questions))]) md.push(`- ${q}`)
    md.push('\n## Related searches\n')
    for (const q of [...new Set(qs.flatMap(x => x.related))]) md.push(`- ${q}`)
  }

  writeFileSync(`${DIR}/data-report.md`, md.join('\n') + '\n')
  console.log(`\nWrote ${DIR}/keywords.csv (${rows.length} rows) and ${DIR}/data-report.md`)
}

const steps = { expand, probe, trends, youtube, questions, report }
if (step === 'all') {
  if (dryRun) {
    const c = estimateTopicCost({ seedRequests: buildTopicSeedRequests(seeds.groups).length, trendsQueries: seeds.trends.length * 2, youtubeQueries: YT_TOP, serpQueries: SERP_TOP })
    console.log('Dry run cost estimate:', Object.fromEntries(Object.entries(c.steps).map(([k, v]) => [k, `$${v.toFixed(3)}`])), `total $${c.total.toFixed(2)}`, c.overLimit.length ? `OVER $1: ${c.overLimit}` : '')
  } else {
    for (const s of ['expand', 'probe', 'trends', 'youtube', 'questions']) await steps[s]()
    report()
  }
} else if (steps[step]) {
  await steps[step]()
} else {
  console.error(`Unknown step "${step}". Use expand|trends|youtube|questions|report|all`)
  process.exit(1)
}
