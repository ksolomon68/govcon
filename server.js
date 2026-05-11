const express  = require('express');
const cors     = require('cors');
const fetch    = require('node-fetch');
const cheerio  = require('cheerio');
const path     = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

const SAM_BASE       = 'https://api.sam.gov/prod/opportunities/v2/search';
const GOVCON_BASE    = 'https://api.govconapi.com/v1/opportunities';
const SAM_SGS_BASE   = 'https://sam.gov/api/prod/sgs/v1/search/';
const FPDS_BASE      = 'https://www.fpds.gov/ezsearch/search.do';
const USA_SPEND_BASE = 'https://api.usaspending.gov/api/v2/search/spending_by_award/';

const ESBD_KEYWORDS = [
  'web design', 'digital services', 'branding',
  'IT consulting', 'communications', 'accessibility',
];

// ── In-memory cache (1 hour TTL) ─────────────────────────────────────────
const CACHE_TTL = 60 * 60 * 1000;
const _cache    = new Map();

function getCached(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { _cache.delete(key); return null; }
  return entry.data;
}
function setCached(key, data) {
  _cache.set(key, { data, ts: Date.now() });
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Date helpers ─────────────────────────────────────────────────────────
function fmtDate(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}/${dd}/${d.getFullYear()}`;
}
function isoDate(d) { return d.toISOString().slice(0, 10); }
function daysAgoDate(n) { const d = new Date(); d.setDate(d.getDate() - n); return fmtDate(d); }
function monthsAgoIso(n) { const d = new Date(); d.setMonth(d.getMonth() - n); return isoDate(d); }

// ── Normalizers ───────────────────────────────────────────────────────────
function normalizeSam(opp) {
  return {
    noticeId:                opp.noticeId || opp.id || '',
    title:                   opp.title || '',
    fullParentPathName:      opp.fullParentPathName || '',
    naicsCode:               opp.naicsCode || '',
    typeOfSetAside:          opp.typeOfSetAside || '',
    typeOfSetAsideDescription: opp.typeOfSetAsideDescription || '',
    postedDate:              opp.postedDate || '',
    responseDeadLine:        opp.responseDeadLine || '',
    solicitationNumber:      opp.solicitationNumber || '',
    uiLink:                  opp.uiLink || (opp.noticeId ? `https://sam.gov/opp/${opp.noticeId}/view` : ''),
    source:                  'Federal (SAM.gov)',
    awardAmount:             null,
  };
}

function normalizeGovCon(opp) {
  return {
    noticeId:                opp.id || opp.noticeId || opp.opportunityId || '',
    title:                   opp.title || opp.name || opp.description || '',
    fullParentPathName:      opp.agency || opp.agencyName || opp.organization || opp.department || '',
    naicsCode:               opp.naicsCode || opp.naics || opp.naics_code || '',
    typeOfSetAside:          opp.setAside || opp.typeOfSetAside || opp.set_aside || '',
    typeOfSetAsideDescription: opp.setAsideDescription || opp.typeOfSetAsideDescription || '',
    postedDate:              opp.postedDate || opp.posted_date || opp.publishedDate || '',
    responseDeadLine:        opp.responseDeadLine || opp.response_deadline || opp.closingDate || opp.dueDate || '',
    solicitationNumber:      opp.solicitationNumber || opp.solicitation_number || opp.solNum || '',
    uiLink:                  opp.uiLink || opp.url || opp.link || '',
    source:                  'Federal (GovCon)',
    awardAmount:             null,
  };
}

function normalizeUSASpending(award) {
  const recipient = award['Recipient Name'] || '';
  const rawDesc   = award['Award Description'];
  const desc      = rawDesc || (recipient ? `Contract — ${recipient}` : 'Contract Award');
  const agency    = award['Awarding Agency'] || '';
  const naics     = String(award['NAICS Code'] || '');
  const awardId   = award['Award ID'] || award['generated_internal_id'] || '';
  const amount    = award['Award Amount'];
  const start     = award['Period of Performance Start Date'] || '';
  const end       = award['Period of Performance Current End Date'] || '';

  return {
    noticeId:                awardId,
    title:                   desc,
    fullParentPathName:      agency,
    naicsCode:               naics,
    typeOfSetAside:          '',
    typeOfSetAsideDescription: '',
    postedDate:              start,
    responseDeadLine:        null,
    solicitationNumber:      awardId,
    uiLink:                  awardId ? `https://www.usaspending.gov/award/${encodeURIComponent(awardId)}` : '',
    source:                  'USASpending',
    awardAmount:             amount != null ? Number(amount) : null,
  };
}

function normalizeFPDS(item, $xml, naicsCode) {
  const title   = $xml('title', item).first().text().trim();
  const link    = $xml('link', item).text().trim();
  const desc    = $xml('description', item).text().trim();
  const pubDate = $xml('pubDate', item).text().trim();

  let contractNum = '';
  const cnMatch = (title + ' ' + desc).match(/([A-Z0-9]{5,}[-][A-Z0-9][-A-Z0-9]+)/);
  if (cnMatch) contractNum = cnMatch[1];

  let agency = '';
  const agMatch = desc.match(/Agency[:\s]+([^\n<,]+)/i);
  if (agMatch) agency = agMatch[1].trim();

  return {
    noticeId:                contractNum || `fpds-${naicsCode}-${Math.random().toString(36).slice(2,8)}`,
    title:                   title || 'FPDS Contract Award',
    fullParentPathName:      agency,
    naicsCode:               naicsCode,
    typeOfSetAside:          '',
    typeOfSetAsideDescription: '',
    postedDate:              pubDate ? new Date(pubDate).toISOString() : '',
    responseDeadLine:        null,
    solicitationNumber:      contractNum,
    uiLink:                  link,
    source:                  'FPDS',
    awardAmount:             null,
  };
}

// ── Deduplication ─────────────────────────────────────────────────────────
function normStr(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
}
function dedup(results) {
  const seenIds    = new Set();
  const seenTitles = new Set();
  return results.filter(r => {
    // Primary: deduplicate by noticeId when it looks like a real ID (not a synthetic fallback)
    const id = r.noticeId || '';
    if (id && id.length > 4 && !id.startsWith('esbd-') && !id.startsWith('fpds-')) {
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    }
    // Fallback: deduplicate by normalized title + agency
    const k = `${normStr(r.title)}|${normStr(r.fullParentPathName)}`;
    if (seenTitles.has(k)) return false;
    seenTitles.add(k);
    return true;
  });
}

// ── Source 1: SAM.gov (direct, key required) ──────────────────────────────
async function fetchSamGov(key, codes, keyword, setAside) {
  const seen   = new Map();
  const errors = [];
  const from   = daysAgoDate(90);
  const to     = fmtDate(new Date());

  for (const code of codes) {
    try {
      const params = new URLSearchParams({
        api_key: key, naicsCode: code, limit: '250', postedFrom: from, postedTo: to,
      });
      if (keyword)  params.set('keyword',       keyword.trim());
      if (setAside) params.set('typeOfSetAside', setAside.trim());

      const url = `${SAM_BASE}?${params}`;
      console.log(`[sam] NAICS ${code}`, url.replace(key, 'REDACTED'));
      const r = await fetch(url, { headers: { Accept: 'application/json' }, timeout: 20000 });
      console.log(`[sam] NAICS ${code} → ${r.status}`);

      if (r.status === 401 || r.status === 403)
        return { results: [], errors: ['Invalid or unauthorized SAM.gov API key.'] };
      if (r.status === 429)
        return { results: [], errors: ['SAM.gov rate limit reached. Wait and try again.'] };
      if (r.status === 404) continue;
      if (!r.ok) { errors.push(`NAICS ${code}: HTTP ${r.status}`); continue; }

      const data    = await r.json();
      const all     = data.opportunitiesData || data._embedded?.results || data.results || [];
      const matching = all.filter(o => {
        const primary = String(o.naicsCode || '').trim();
        const multi   = (o.naicsCodes || []).map(c => String(c).trim());
        return primary === code || multi.includes(code);
      });
      console.log(`[sam] NAICS ${code}: ${all.length} returned, ${matching.length} match`);
      for (const opp of matching) {
        const id = opp.noticeId || opp.id;
        if (id && !seen.has(id)) seen.set(id, normalizeSam(opp));
      }
    } catch (err) {
      const msg = err.type === 'request-timeout' ? 'Timed out' : err.message;
      errors.push(`NAICS ${code}: ${msg}`);
      console.error(`[sam] NAICS ${code} exception:`, err.message);
    }
  }

  const results = Array.from(seen.values());
  console.log(`[sam] total: ${results.length}`);
  return { results, errors };
}

// ── Source 2: GovCon API (key required, fallback to SAM) ─────────────────
async function fetchGovCon(key, codes, keyword, setAside) {
  const results = [];
  const errors  = [];

  try {
    const params = new URLSearchParams({
      naics: codes.join(','), limit: '50', active: 'true', postedFrom: daysAgoDate(90),
    });
    if (keyword)  params.set('keyword',       keyword.trim());
    if (setAside) params.set('typeOfSetAside', setAside.trim());

    const url = `${GOVCON_BASE}?${params}`;
    console.log('[govcon]', url.replace(key, 'REDACTED'));
    const r = await fetch(url, {
      headers: { Accept: 'application/json', 'X-API-Key': key },
      timeout: 15000,
    });
    console.log(`[govcon] status: ${r.status}`);

    if (r.status === 401 || r.status === 403) { errors.push('Invalid or unauthorized GovCon API key.'); return { results, errors }; }
    if (r.status === 429)                      { errors.push('GovCon rate limit reached.');              return { results, errors }; }
    if (!r.ok)                                 { errors.push(`GovCon API: HTTP ${r.status}`);            return { results, errors }; }

    const data = await r.json();
    const opps = data.data || data.opportunities || data.results || (Array.isArray(data) ? data : []);
    console.log(`[govcon] ${opps.length} opportunities`);
    for (const opp of opps) results.push(normalizeGovCon(opp));
  } catch (err) {
    errors.push(`GovCon API: ${err.message}`);
    console.error('[govcon] exception:', err.message);
  }

  return { results, errors };
}

// ── Source 3: Texas ESBD (no key, scrape) ────────────────────────────────
async function fetchESBD() {
  const errors   = [];
  const ESBD_URL = 'https://www.txsmartbuy.gov/esbd';

  try {
    console.log('[esbd] fetching listing page');
    const r = await fetch(ESBD_URL, {
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept':     'text/html,application/xhtml+xml',
      },
    });

    if (!r.ok) {
      const msg = `ESBD HTTP ${r.status}`;
      console.log(`[esbd] ${msg}`);
      return { results: [], errors: [msg] };
    }

    const html  = await r.text();
    const $     = cheerio.load(html);
    const kwLC  = ESBD_KEYWORDS.map(k => k.toLowerCase());
    const results = [];

    $('.esbd-result-row').each((_i, row) => {
      const titleEl = $(row).find('.esbd-result-title a').first();
      const title   = titleEl.text().replace(/\s+/g, ' ').trim();
      const href    = titleEl.attr('href') || '';
      if (!title || title.length < 4) return;
      const titleLC = title.toLowerCase();
      if (!kwLC.some(kw => titleLC.includes(kw))) return;

      function field(label) {
        let val = '';
        $(row).find('strong').each((_, el) => {
          const txt = $(el).text().trim().replace(/:?\s*$/, '');
          if (txt.toLowerCase().includes(label.toLowerCase()))
            val = ($(el).parent().text() || '').replace($(el).text(), '').replace(/\s+/g, ' ').trim();
        });
        return val;
      }

      const solNum   = field('Solicitation ID');
      const dueDate  = field('Due Date');
      const postDate = field('Posting Date');
      const agency   = field('Agency');
      const uiLink   = href.startsWith('http')
        ? href : `https://www.txsmartbuy.gov${href.startsWith('/') ? '' : '/'}${href}`;

      results.push({
        noticeId: solNum || `esbd-${_i}`, title,
        fullParentPathName: agency || 'Texas State Agency',
        naicsCode: '', typeOfSetAside: '', typeOfSetAsideDescription: '',
        postedDate: postDate, responseDeadLine: dueDate,
        solicitationNumber: solNum, uiLink, source: 'Texas ESBD', awardAmount: null,
      });
    });

    console.log(`[esbd] ${results.length} keyword-matched results from ${$('.esbd-result-row').length} total rows`);
    return { results, errors };
  } catch (err) {
    console.error('[esbd] exception:', err.message);
    return { results: [], errors: [`ESBD: ${err.message}`] };
  }
}

// ── Source 4: USASpending.gov (no key) ───────────────────────────────────
async function fetchUSASpending(codes) {
  const errors = [];
  try {
    const body = {
      filters: {
        naics_codes:       codes,
        award_type_codes:  ['A','B','C','D'],
        time_period:       [{ start_date: monthsAgoIso(12), end_date: isoDate(new Date()) }],
      },
      fields: [
        'Award ID','Recipient Name','Awarding Agency','Award Amount',
        'NAICS Code','Period of Performance Start Date',
        'Period of Performance Current End Date','Award Description',
      ],
      limit: 50,
      sort:  'Award Amount',
      order: 'desc',
    };

    console.log('[usaspending] fetching awards');
    const r = await fetch(USA_SPEND_BASE, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body:    JSON.stringify(body),
      timeout: 20000,
    });
    console.log(`[usaspending] status: ${r.status}`);

    if (!r.ok) {
      const text = await r.text();
      console.error('[usaspending] error body:', text.slice(0, 300));
      errors.push(`USASpending: HTTP ${r.status}`);
      return { results: [], errors };
    }

    const data   = await r.json();
    const awards = data.results || [];
    console.log(`[usaspending] ${awards.length} awards`);
    return { results: awards.map(normalizeUSASpending), errors };
  } catch (err) {
    console.error('[usaspending] exception:', err.message);
    return { results: [], errors: [`USASpending: ${err.message}`] };
  }
}

// ── Source 5: FPDS-NG (no key, RSS/XML) ──────────────────────────────────
async function fetchFPDS(codes) {
  const seen   = new Map();
  const errors = [];

  for (const code of codes) {
    try {
      const params = new URLSearchParams({
        s: 'FPDS.GOV',
        q: `NAICS_CODE:${code} CONTRACT_AWARD_TYPE:DEFINITIVE_CONTRACT`,
        rss: '1',
      });
      const url = `${FPDS_BASE}?${params}`;
      console.log(`[fpds] NAICS ${code}`);

      const r = await fetch(url, {
        headers: { Accept: 'application/rss+xml,text/xml,*/*', 'User-Agent': 'Mozilla/5.0' },
        timeout: 15000,
      });
      console.log(`[fpds] NAICS ${code} → ${r.status}`);
      if (!r.ok) { errors.push(`FPDS NAICS ${code}: HTTP ${r.status}`); continue; }

      const xml   = await r.text();
      const $xml  = cheerio.load(xml, { xmlMode: true });

      $xml('item').each((_i, item) => {
        const norm = normalizeFPDS(item, $xml, code);
        if (!seen.has(norm.noticeId)) seen.set(norm.noticeId, norm);
      });
    } catch (err) {
      console.error(`[fpds] NAICS ${code} exception:`, err.message);
      // fail silently per spec
    }
  }

  const results = Array.from(seen.values());
  console.log(`[fpds] total: ${results.length}`);
  return { results, errors };
}

// ── Source 6: SAM.gov SGS/Atom feed (no key) ─────────────────────────────
async function fetchSamAtom(codes) {
  const seen   = new Map();
  const errors = [];

  for (const code of codes) {
    try {
      const params = new URLSearchParams({
        random: '1', index: 'opp', q: '', naicsCode: code, is_active: 'true',
      });
      const url = `${SAM_SGS_BASE}?${params}`;
      console.log(`[sam-atom] NAICS ${code}`);

      const r = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        timeout: 15000,
      });
      console.log(`[sam-atom] NAICS ${code} → ${r.status}`);

      if (r.status === 401 || r.status === 403) {
        errors.push('SAM Atom feed requires authentication.');
        break;
      }
      if (!r.ok) { errors.push(`SAM Atom NAICS ${code}: HTTP ${r.status}`); continue; }

      const data = await r.json();
      const opps = data._embedded?.results || data.results || data.opportunitiesData || [];
      console.log(`[sam-atom] NAICS ${code}: ${opps.length} results`);

      for (const opp of opps) {
        const id = opp.noticeId || opp.id;
        if (id && !seen.has(id)) seen.set(id, normalizeSam(opp));
      }
    } catch (err) {
      console.error(`[sam-atom] NAICS ${code} exception:`, err.message);
      // fail silently
    }
  }

  const results = Array.from(seen.values());
  console.log(`[sam-atom] total: ${results.length}`);
  return { results, errors };
}

// ── Debug endpoint ────────────────────────────────────────────────────────
app.get('/api/debug', async (req, res) => {
  const { key, naics } = req.query;
  if (!key || !naics) return res.status(400).json({ error: 'key and naics required' });

  const params = new URLSearchParams({
    api_key: key, naicsCode: naics, limit: '5',
    postedFrom: daysAgoDate(90), postedTo: fmtDate(new Date()),
  });
  const url = `${SAM_BASE}?${params}`;
  console.log('[debug]', url.replace(key, 'REDACTED'));

  try {
    const r    = await fetch(url, { headers: { Accept: 'application/json' }, timeout: 15000 });
    const text = await r.text();
    console.log('[debug] status:', r.status, '| body preview:', text.slice(0, 300));
    res.status(r.status).send(text);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Unified opportunities endpoint ────────────────────────────────────────
app.get('/api/opportunities', async (req, res) => {
  const { naics, samKey, govconKey, sources, keyword, setAside } = req.query;
  if (!naics) return res.status(400).json({ error: 'At least one NAICS code is required.' });

  const codes   = naics.split(',').map(c => c.trim()).filter(Boolean);
  const enabled = (sources || 'federal,esbd,usaspending,fpds,samatom').split(',').map(s => s.trim());

  const cacheKey = JSON.stringify({
    codes: [...codes].sort(), enabled: [...enabled].sort(),
    keyword: keyword || '', setAside: setAside || '',
    hasSam: !!samKey, hasGovcon: !!govconKey,
  });

  const cached = getCached(cacheKey);
  if (cached) {
    console.log('[cache] HIT — returning cached response');
    return res.json({ ...cached, fromCache: true });
  }

  const allResults   = [];
  const sourceStats  = {};
  const sourceErrors = {};
  const tasks        = [];

  // Federal (SAM.gov / GovCon)
  if (enabled.includes('federal')) {
    if (!samKey && !govconKey) {
      sourceErrors.federal = ['No federal API key provided.'];
    } else {
      tasks.push(Promise.resolve().then(() =>
        govconKey
          ? fetchGovCon(govconKey, codes, keyword, setAside)
          : fetchSamGov(samKey, codes, keyword, setAside)
      ).then(({ results, errors }) => {
        if (govconKey && !results.length && errors.length && samKey) {
          console.log('[govcon] falling back to SAM.gov');
          return fetchSamGov(samKey, codes, keyword, setAside);
        }
        return { results, errors };
      }).then(({ results, errors }) => {
        allResults.push(...results);
        sourceStats.federal = results.length;
        if (errors.length) sourceErrors.federal = errors;
      }));
    }
  }

  // Texas ESBD
  if (enabled.includes('esbd')) {
    tasks.push(fetchESBD().then(({ results, errors }) => {
      allResults.push(...results);
      sourceStats.esbd = results.length;
      if (errors.length) sourceErrors.esbd = errors;
    }));
  }

  // USASpending
  if (enabled.includes('usaspending')) {
    tasks.push(fetchUSASpending(codes).then(({ results, errors }) => {
      allResults.push(...results);
      sourceStats.usaspending = results.length;
      if (errors.length) sourceErrors.usaspending = errors;
    }));
  }

  // FPDS
  if (enabled.includes('fpds')) {
    tasks.push(fetchFPDS(codes).then(({ results, errors }) => {
      allResults.push(...results);
      sourceStats.fpds = results.length;
      if (errors.length) sourceErrors.fpds = errors;
    }));
  }

  // SAM Atom (supplemental, no key)
  if (enabled.includes('samatom')) {
    tasks.push(fetchSamAtom(codes).then(({ results, errors }) => {
      allResults.push(...results);
      sourceStats.samatom = results.length;
      if (errors.length) sourceErrors.samatom = errors;
    }));
  }

  const settled = await Promise.allSettled(tasks);
  settled.forEach((s, i) => {
    if (s.status === 'rejected') console.error(`[task ${i}] rejected:`, s.reason);
  });

  const results  = dedup(allResults);
  const cachedAt = new Date().toISOString();

  console.log(
    `[unified] federal=${sourceStats.federal||0} esbd=${sourceStats.esbd||0}` +
    ` usaspending=${sourceStats.usaspending||0} fpds=${sourceStats.fpds||0}` +
    ` samatom=${sourceStats.samatom||0} deduped=${results.length}`
  );

  const payload = {
    total: results.length,
    results,
    sourceStats,
    cachedAt,
    ...(Object.keys(sourceErrors).length ? { sourceErrors } : {}),
  };

  setCached(cacheKey, payload);
  return res.json(payload);
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  EVOBRAND SAM Tracker  — unified feed`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  Sources: SAM.gov · GovCon · Texas ESBD · USASpending · FPDS · SAM Atom\n`);
});
