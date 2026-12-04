import { describe, it, expect } from 'vitest'
import {
  buildTopicSeedRequests,
  extractKeywordRows,
  trendSlope,
  classifyIntent,
  clusterByTheme,
  scoreOpportunity,
  estimateTopicCost,
  summarizeYoutubeResults,
  extractQuestions,
} from '../lib/topic-research.js'

describe('buildTopicSeedRequests', () => {
  it('returns [] for no groups', () => {
    expect(buildTopicSeedRequests([])).toEqual([])
  })

  it('builds a national US/en request tagged with the theme', () => {
    const out = buildTopicSeedRequests([{ theme: 'ai-kids', seeds: ['ai for kids'] }])
    expect(out).toEqual([{
      theme: 'ai-kids',
      body: {
        keywords: ['ai for kids'],
        location_code: 2840,
        language_code: 'en',
        sort_by: 'search_volume',
        search_partners: false,
      },
    }])
  })

  it('splits a group over 20 seeds into chunks of 20', () => {
    const seeds = Array.from({ length: 25 }, (_, i) => `seed ${i}`)
    const out = buildTopicSeedRequests([{ theme: 't', seeds }])
    expect(out).toHaveLength(2)
    expect(out[0].body.keywords).toHaveLength(20)
    expect(out[1].body.keywords).toHaveLength(5)
    expect(out[1].theme).toBe('t')
  })
})

describe('extractKeywordRows', () => {
  it('returns [] for missing or empty results', () => {
    expect(extractKeywordRows([])).toEqual([])
    expect(extractKeywordRows([{ tasks: [{ result: null }] }])).toEqual([])
    expect(extractKeywordRows([{}])).toEqual([])
  })

  it('normalizes fields and sorts monthly series oldest-first', () => {
    const resp = { tasks: [{ result: [{
      keyword: 'AI for Kids',
      search_volume: null,
      cpc: null,
      competition_index: 40,
      monthly_searches: [
        { year: 2026, month: 2, search_volume: 300 },
        { year: 2025, month: 12, search_volume: 100 },
        { year: 2026, month: 1, search_volume: 200 },
      ],
    }] }] }
    const [row] = extractKeywordRows([resp])
    expect(row.keyword).toBe('ai for kids')
    expect(row.search_volume).toBe(0)
    expect(row.cpc).toBe(0)
    expect(row.competition).toBe(0.4)
    expect(row.monthly).toEqual([
      { date: '2025-12', volume: 100 },
      { date: '2026-01', volume: 200 },
      { date: '2026-02', volume: 300 },
    ])
  })

  it('leaves competition null when unknown and monthly [] when absent', () => {
    const resp = { tasks: [{ result: [{ keyword: 'x', search_volume: 10 }] }] }
    const [row] = extractKeywordRows([resp])
    expect(row.competition).toBeNull()
    expect(row.monthly).toEqual([])
  })
})

const series = (first, last) => [
  ...Array(3).fill(first), ...Array(6).fill((first + last) / 2), ...Array(3).fill(last),
].map((volume, i) => ({ date: `m${i}`, volume }))

describe('trendSlope', () => {
  it('returns null with fewer than 6 points', () => {
    expect(trendSlope(series(1, 1).slice(0, 5))).toBeNull()
  })

  it('labels a flat series flat', () => {
    expect(trendSlope(series(100, 105))).toEqual({ pct: 5, label: 'flat' })
  })

  it('labels growth over 20% rising and decline over 20% falling', () => {
    expect(trendSlope(series(100, 200))).toEqual({ pct: 100, label: 'rising' })
    expect(trendSlope(series(100, 50))).toEqual({ pct: -50, label: 'falling' })
  })

  it('handles a zero baseline', () => {
    expect(trendSlope(series(0, 50))).toEqual({ pct: null, label: 'rising' })
    expect(trendSlope(series(0, 0))).toEqual({ pct: null, label: 'flat' })
  })
})

describe('classifyIntent', () => {
  it('detects each intent', () => {
    expect(classifyIntent('how to make a game')).toContain('learn')
    expect(classifyIntent('unity tutorial')).toContain('learn')
    expect(classifyIntent('coding camp')).toContain('buy')
    expect(classifyIntent('ai game maker')).toContain('tool')
    expect(classifyIntent('what is vibe coding')).toContain('question')
    expect(classifyIntent('coding for kids')).toContain('parent')
  })

  it('returns overlapping intents, case-insensitive', () => {
    const intents = classifyIntent('Homeschool Coding COURSE')
    expect(intents).toContain('buy')
    expect(intents).toContain('parent')
  })

  it('returns [] when nothing matches', () => {
    expect(classifyIntent('minecraft')).toEqual([])
  })
})

describe('clusterByTheme', () => {
  const groups = [
    { theme: 'homeschool', seeds: ['homeschool coding', 'homeschool stem'] },
    { theme: 'gamedev', seeds: ['game development for kids', 'make a video game'] },
  ]

  it('assigns to the group with the most overlapping tokens', () => {
    const out = clusterByTheme([{ keyword: 'video game maker', search_volume: 5 }], groups)
    expect(out[0].theme).toBe('gamedev')
  })

  it('breaks ties toward the earlier group', () => {
    const out = clusterByTheme([{ keyword: 'homeschool game', search_volume: 5 }], groups)
    expect(out[0].theme).toBe('homeschool')
  })

  it('puts unmatched keywords in other and ignores stopwords', () => {
    const out = clusterByTheme([{ keyword: 'a for the', search_volume: 5 }], groups)
    expect(out[0].theme).toBe('other')
  })

  it('dedupes keywords keeping the highest volume', () => {
    const out = clusterByTheme([
      { keyword: 'homeschool coding', search_volume: 5 },
      { keyword: 'homeschool coding', search_volume: 50 },
    ], groups)
    expect(out).toHaveLength(1)
    expect(out[0].search_volume).toBe(50)
  })
})

describe('scoreOpportunity', () => {
  const base = { search_volume: 1000, trend: { pct: 0 }, intents: [], competition: 0.5, cpc: 1 }

  it('scores zero volume as 0', () => {
    expect(scoreOpportunity({ ...base, search_volume: 0 })).toBe(0)
  })

  it('increases with volume, trend, intent fit and cpc; decreases with competition', () => {
    const s = scoreOpportunity(base)
    expect(scoreOpportunity({ ...base, search_volume: 10000 })).toBeGreaterThan(s)
    expect(scoreOpportunity({ ...base, trend: { pct: 80 } })).toBeGreaterThan(s)
    expect(scoreOpportunity({ ...base, intents: ['parent', 'learn'] })).toBeGreaterThan(s)
    expect(scoreOpportunity({ ...base, cpc: 4 })).toBeGreaterThan(s)
    expect(scoreOpportunity({ ...base, competition: 0.9 })).toBeLessThan(s)
  })

  it('stays within 0-100 at the extremes', () => {
    const max = scoreOpportunity({
      search_volume: 1e9, trend: { pct: 1e6 }, intents: ['parent', 'learn', 'buy', 'question', 'tool'],
      competition: 0, cpc: 1000,
    })
    expect(max).toBeLessThanOrEqual(100)
    expect(max).toBeGreaterThan(90)
  })

  it('tolerates missing trend and competition', () => {
    const s = scoreOpportunity({ search_volume: 100, intents: [], cpc: 0 })
    expect(s).toBeGreaterThan(0)
  })
})

describe('estimateTopicCost', () => {
  it('totals each step and flags none under $1', () => {
    const c = estimateTopicCost({ seedRequests: 6, trendsQueries: 4, youtubeQueries: 25, serpQueries: 20 })
    expect(c.steps.expand).toBeCloseTo(0.54)
    expect(c.total).toBeCloseTo(c.steps.expand + c.steps.trends + c.steps.youtube + c.steps.questions)
    expect(c.overLimit).toEqual([])
  })

  it('flags a step over $1', () => {
    const c = estimateTopicCost({ seedRequests: 12, trendsQueries: 0, youtubeQueries: 0, serpQueries: 0 })
    expect(c.overLimit).toEqual(['expand'])
  })

  it('treats missing counts as 0', () => {
    expect(estimateTopicCost({}).total).toBe(0)
  })
})

describe('summarizeYoutubeResults', () => {
  const now = new Date('2026-12-01T00:00:00Z')
  const video = (views, date, channel = 'C') => ({
    type: 'youtube_video', title: 't', channel_name: channel, views_count: views, timestamp: date, url: 'u',
  })

  it('returns gap=true for no videos', () => {
    expect(summarizeYoutubeResults([], now)).toEqual({ videos: [], medianViews: 0, medianAgeYears: null, gap: true })
  })

  it('keeps only videos, max 10, and flags strong results as no gap', () => {
    const items = [{ type: 'youtube_channel' }, ...Array(12).fill(video(500000, '2026-06-01 00:00:00 +00:00'))]
    const s = summarizeYoutubeResults(items, now)
    expect(s.videos).toHaveLength(10)
    expect(s.gap).toBe(false)
  })

  it('flags a gap when results are stale or low-view', () => {
    const stale = Array(5).fill(video(500000, '2022-01-01 00:00:00 +00:00'))
    expect(summarizeYoutubeResults(stale, now).gap).toBe(true)
    const weak = Array(5).fill(video(2000, '2026-06-01 00:00:00 +00:00'))
    expect(summarizeYoutubeResults(weak, now).gap).toBe(true)
  })
})

describe('extractQuestions', () => {
  it('returns [] for no items', () => {
    expect(extractQuestions([])).toEqual({ questions: [], related: [] })
  })

  it('pulls People Also Ask questions and related searches, deduped', () => {
    const items = [
      { type: 'people_also_ask', items: [{ title: 'Can kids make games with AI?' }, { title: 'Can kids make games with AI?' }] },
      { type: 'related_searches', items: ['ai game maker free', 'ai game maker free'] },
      { type: 'organic' },
    ]
    expect(extractQuestions(items)).toEqual({
      questions: ['Can kids make games with AI?'],
      related: ['ai game maker free'],
    })
  })
})

import { trendsYearlyAverages } from '../lib/topic-research.js'

describe('trendsYearlyAverages', () => {
  it('returns {} for no data', () => {
    expect(trendsYearlyAverages([], ['a'])).toEqual({})
  })

  it('averages each keyword per year from multi-keyword graph data', () => {
    const data = [
      { date_from: '2024-01-07', values: [10, 0] },
      { date_from: '2024-06-02', values: [20, 4] },
      { date_from: '2025-01-05', values: [30, null] },
    ]
    expect(trendsYearlyAverages(data, ['ai for kids', 'vibe coding'])).toEqual({
      'ai for kids': { 2024: 15, 2025: 30 },
      'vibe coding': { 2024: 2, 2025: 0 },
    })
  })
})
