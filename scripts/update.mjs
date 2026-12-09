// 모도리 데이터 수집 — 매일 GitHub Actions에서 실행해 site/data/live.json을 갱신해요.
// 한 곳이 실패하거나 키가 없어도 나머지는 그대로 두고, 이미 받아 둔 값은 지우지 않아요.
import { readFile, writeFile } from 'node:fs/promises';

const OUT = new URL('../site/data/live.json', import.meta.url);
const SRC = JSON.parse(await readFile(new URL('./sources.json', import.meta.url), 'utf8'));
const { FSS_KEY = '', YT_KEY = '' } = process.env;
const prev = await readFile(OUT, 'utf8').then(JSON.parse).catch(() => ({}));
const list = v => (Array.isArray(v) ? v : []);

/* ── 날짜: RSS마다 형식이 달라서 KST(UTC+9) 날짜로 맞춰요 ── */
const kstDay = t => {
  const d = t instanceof Date ? t : new Date(t);
  return isNaN(d) ? '' : new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
};
const parseDay = raw => {
  const s = String(raw || '').trim();
  if (!s) return '';
  // 2026-12-09 09:00:00.0 처럼 시간대가 없는 값은 KST로 읽어요 (러너 시간대에 흔들리지 않게).
  const m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const pad = n => String(n || 0).padStart(2, '0');
    return kstDay(new Date(`${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${pad(m[5])}:${pad(m[6])}+09:00`));
  }
  // Mon, 07 Dec 2026 19:02:38 +0900 처럼 시간대가 붙은 값
  return kstDay(new Date(s));
};
const today = kstDay(new Date());

const live = {
  updated: prev.updated || null,           // 마지막으로 새 데이터를 받은 날 (KST)
  sections: { ...(prev.sections || {}) },  // 섹션별 마지막 성공일
  products: {
    saving: list(prev.products && prev.products.saving),
    deposit: list(prev.products && prev.products.deposit),
  },
  videos: list(prev.videos),
  news: list(prev.news),
  status: {},                              // 이번 실행 결과 (섹션별)
  fallback: {},                            // 비어 있는 이유: no-key | no-data | kept | partial
  sources: {},                             // 소식 피드별 결과
};
const setFallback = (name, v) => { if (v) live.fallback[name] = v; else delete live.fallback[name]; };
const scrub = s => String(s || '').replace(FSS_KEY || '§', '***').replace(YT_KEY || '§', '***');

const get = async (url, as = 'json') => {
  const r = await fetch(url, {
    headers: { 'user-agent': 'modori-updater', accept: as === 'json' ? 'application/json' : '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return as === 'json' ? r.json() : r.text();
};
const unesc = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/* 1) 예금·적금 금리 — 금융감독원 금융상품 한눈에 오픈 API */
async function products(kind) {
  const api = kind === 'saving' ? 'savingProductsSearch' : 'depositProductsSearch';
  const base = new Map();
  for (const grp of SRC.productGroups || []) {
    for (let page = 1, max = 1; page <= max && page <= 10; page++) {
      const j = await get(`https://finlife.fss.or.kr/finlifeapi/${api}.json?auth=${FSS_KEY}&topFinGrpNo=${grp}&pageNo=${page}`);
      const res = j.result || {};
      if (res.err_cd && res.err_cd !== '000') throw new Error(`FSS ${res.err_cd} ${res.err_msg || ''}`);
      max = +res.max_page_no || 1;
      for (const b of res.baseList || []) {
        base.set(`${b.fin_co_no}|${b.fin_prdt_cd}`, {
          co: b.kor_co_nm, name: b.fin_prdt_nm, join: (b.join_way || '').replace(/,/g, ', '), who: (b.join_member || '').slice(0, 80),
          cond: (b.spcl_cnd || '').slice(0, 600), limit: +b.max_limit || 0, rates: {},
        });
      }
      for (const o of res.optionList || []) {
        const p = base.get(`${o.fin_co_no}|${o.fin_prdt_cd}`), t = String(+o.save_trm), a = +o.intr_rate, m = +o.intr_rate2;
        if (!p || !t || !(a > 0)) continue;
        if (kind === 'saving' && o.rsrv_type && o.rsrv_type !== 'S' && p.rates[t]) continue; // 정액적립식 우선
        const cur = p.rates[t];
        if (!cur || o.rsrv_type === 'S' || a > cur[0]) p.rates[t] = [a, Math.max(a, m || a)];
      }
    }
  }
  return [...base.values()].filter(p => Object.keys(p.rates).length);
}

/* 2) 주제별 영상 — 유튜브 Data API 검색 (주제 하나가 실패해도 나머지는 계속) */
async function videos() {
  const after = new Date(Date.now() - SRC.videoMaxAgeDays * 864e5).toISOString();
  const queries = Object.entries(SRC.videoQueries || {});
  const out = [], seen = new Set();
  let failed = 0, firstError = null;
  for (const [topic, q] of queries) {
    const u = 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoDuration=medium&regionCode=KR&relevanceLanguage=ko&safeSearch=strict'
      + `&maxResults=${SRC.videosPerTopic + 2}&publishedAfter=${after}&q=${encodeURIComponent(q)}&key=${YT_KEY}`;
    try {
      const j = await get(u);
      let n = 0;
      for (const it of j.items || []) {
        const id = it.id && it.id.videoId, sn = it.snippet || {};
        if (!id || seen.has(id) || n >= SRC.videosPerTopic) continue;
        seen.add(id); n++;
        out.push({ topic, id, title: unesc(sn.title).slice(0, 90), channel: unesc(sn.channelTitle).slice(0, 30), date: (sn.publishedAt || '').slice(0, 10) });
      }
    } catch (e) { failed++; firstError = firstError || e; }
  }
  if (queries.length && failed === queries.length) throw firstError || new Error('영상 검색 실패');
  if (failed) console.warn(`영상 ${failed}/${queries.length}개 주제 실패: ${scrub(firstError && firstError.message)}`);
  return out;
}

/* 3) 공식 소식 — 부처가 직접 제공하는 RSS (정책브리핑 RSS는 2026-07-01 중단) */
const readFeed = async url => {
  const xml = await get(url, 'text');
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error('RSS 형식이 아님');
  if (!/<item[\s>]/i.test(xml)) throw new Error('항목 없음');
  return xml;
};
function feedItems(xml, src) {
  const out = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const block = m[0];
    const pick = tags => {
      for (const t of tags) {
        const v = (block.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, 'i')) || [])[1];
        if (v) return unesc(v);
      }
      return '';
    };
    const title = pick(['title']), link = pick(['link', 'guid']);
    if (!title || !/^https?:\/\//.test(link)) continue;
    out.push({ title: title.slice(0, 90), link, src, date: parseDay(pick(['pubDate', 'dc:date', 'date'])) });
  }
  return out;
}
async function news() {
  const keywords = SRC.newsKeywords || [];
  const hit = t => !keywords.length || keywords.some(k => t.includes(k));
  const fresh = [], per = {};
  for (const f of SRC.feeds || []) {
    const urls = (f.urls && f.urls.length ? f.urls : [f.url]).filter(Boolean);
    let items = null, used = '', errors = [];
    for (const url of urls) {
      try {
        const parsed = feedItems(await readFeed(url), f.src);
        if (!parsed.length) throw new Error('항목 없음');
        items = parsed.filter(n => hit(n.title));
        used = url;
        break;
      } catch (e) {
        errors.push(`${url.replace(/^https?:\/\/([^/]+).*$/, '$1')} ${scrub(e.message)}`);
      }
    }
    if (items) {
      per[f.src] = { ok: true, url: used, count: items.length };
      fresh.push(...items.slice(0, SRC.newsPerSource || 10));
    } else {
      per[f.src] = { ok: false, error: errors.join(' / ') };
    }
  }
  return { fresh, per };
}

/* ── 섹션 실행: 실패·키 없음이면 이전 값을 그대로 두고 이유만 남겨요 ── */
const run = async (name, enabled, skipNote, fn) => {
  if (!enabled) {
    live.status[name] = skipNote;
    setFallback(name, 'no-key');
    console.log(`${name}: ${skipNote}`);
    return null;
  }
  try {
    const v = await fn();
    return v;
  } catch (e) {
    live.status[name] = `error ${scrub(e.message)} (이전 값 유지)`;
    setFallback(name, 'kept');
    console.log(`${name}: ${live.status[name]}`);
    return null;
  }
};

const saving = await run('saving', !!FSS_KEY, '건너뜀 (FSS_KEY 없음)', () => products('saving'));
if (saving && saving.length) {
  live.products.saving = saving; live.status.saving = `ok ${saving.length}`; live.sections.saving = today; setFallback('saving', null);
} else if (saving) {
  live.status.saving = 'empty (이전 값 유지)';
  setFallback('saving', live.products.saving.length ? 'kept' : 'no-data');
}

const deposit = await run('deposit', !!FSS_KEY, '건너뜀 (FSS_KEY 없음)', () => products('deposit'));
if (deposit && deposit.length) {
  live.products.deposit = deposit; live.status.deposit = `ok ${deposit.length}`; live.sections.deposit = today; setFallback('deposit', null);
} else if (deposit) {
  live.status.deposit = 'empty (이전 값 유지)';
  setFallback('deposit', live.products.deposit.length ? 'kept' : 'no-data');
}

const vids = await run('videos', !!YT_KEY, '건너뜀 (YT_KEY 없음)', videos);
if (vids && vids.length) {
  live.videos = vids; live.status.videos = `ok ${vids.length}`; live.sections.videos = today; setFallback('videos', null);
} else if (vids) {
  live.status.videos = 'empty (이전 값 유지)';
  setFallback('videos', live.videos.length ? 'kept' : 'no-data');
}

// 소식: 오늘 못 가져온 피드는 그 피드의 이전 항목을 남겨 둬요.
const fetched = await run('news', true, '', news);
if (fetched) {
  const { fresh, per } = fetched;
  live.sources = per;
  const kept = [];
  for (const [src, info] of Object.entries(per)) {
    if (info.ok) continue;
    const old = live.news.filter(n => n.src === src);
    if (old.length) { info.kept = old.length; kept.push(...old); }
  }
  const seen = new Set();
  live.news = [...fresh, ...kept]
    .filter(n => n.link && !seen.has(n.link) && (seen.add(n.link), true))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
    .slice(0, SRC.newsMax || 30);
  const failedSources = Object.entries(per).filter(([, p]) => !p.ok).map(([src]) => src);
  const detail = Object.entries(per).map(([src, p]) => p.ok ? `${src} ${p.count}` : `${src} 실패${p.kept ? `(${p.kept}건 유지)` : ''}`).join(' · ');
  if (!Object.keys(per).length) {
    live.status.news = live.news.length ? `kept ${live.news.length} (피드 설정 없음)` : 'empty (피드 설정 없음)';
    setFallback('news', live.news.length ? 'kept' : 'no-data');
  } else if (fresh.length) {
    live.status.news = `ok ${live.news.length}${detail ? ` (${detail})` : ''}`;
    live.sections.news = today;
    setFallback('news', failedSources.length ? 'partial' : null);
  } else if (live.news.length) {
    live.status.news = `kept ${live.news.length} (${detail})`;
    setFallback('news', 'kept');
  } else {
    live.status.news = `empty (${detail})`;
    setFallback('news', 'no-data');
  }
} else {
  // 수집 자체가 실패한 경우: 이전 소식을 그대로 두고 status(오류)만 남겨요.
  setFallback('news', live.news.length ? 'kept' : 'no-data');
}

if (['saving', 'deposit', 'videos', 'news'].some(n => live.sections[n] === today)) live.updated = today;
await writeFile(OUT, JSON.stringify(live) + '\n');
console.log(`저장: ${live.updated} · 적금 ${live.products.saving.length} · 예금 ${live.products.deposit.length} · 영상 ${live.videos.length} · 소식 ${live.news.length}`);
console.log(`상태: ${JSON.stringify(live.status)}`);
