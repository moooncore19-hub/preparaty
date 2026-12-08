// Preparaty speech server: takes a short audio clip from the site, sends it to OpenAI
// speech-to-text with the drug list as keyword hints, returns the text.
// Env: OPENAI_API_KEY (required), SITE_PASSWORD (required), STT_MODEL (default gpt-transcribe),
//      STT_FALLBACK (default gpt-4o-transcribe), OPENAI_BASE_URL (default https://api.openai.com), PORT.
'use strict';
const http = require('http');
const crypto = require('crypto');

const KEY = process.env.OPENAI_API_KEY || '';
const PW = process.env.SITE_PASSWORD || '';
const MODEL = process.env.STT_MODEL || 'gpt-transcribe';
const FALLBACK = process.env.STT_FALLBACK || 'gpt-4o-transcribe';
const BASE = (process.env.OPENAI_BASE_URL || 'https://api.openai.com').replace(/\/+$/, '');
const PORT = +process.env.PORT || 10000;
const AUTH = crypto.createHash('sha256').update('preparaty|' + PW).digest('hex');
const MAX_BODY = 4 * 1024 * 1024;
const PROMPT = 'Заняття або іспит з фармакології для стоматологів. Викладач чи студент називає лікарські препарати російською або українською.';

const hits = new Map(); // ip -> timestamps (simple rate limit: 40 / minute)
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000);
  a.push(now); hits.set(ip, a);
  if (hits.size > 5000) hits.clear();
  return a.length > 40;
}

function send(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Auth',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((ok, fail) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { fail(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', fail);
  });
}

const cleanKw = k => String(k).replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const LANG_OK = new Set(['ru', 'uk', 'en']);

async function transcribe(model, audio, mime, kw, langs, ctx) {
  const prompt = ctx || PROMPT;
  const fd = new FormData();
  const ext = mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'm4a' : 'wav';
  fd.append('file', new Blob([audio], { type: mime }), 'clip.' + ext);
  fd.append('model', model);
  if (model === MODEL && !/^gpt-4o|^whisper/.test(model)) {
    fd.append('prompt', prompt);
    for (const k of kw) fd.append('keywords[]', k);
    for (const l of langs) fd.append('languages[]', l);
  } else {
    // older models: one language, everything in the prompt
    fd.append('prompt', prompt + ' Можливі терміни: ' + kw.join(', ').slice(0, 3000));
    if (langs.length === 1) fd.append('language', langs[0]);
  }
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 20000);
  try {
    const r = await fetch(BASE + '/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + KEY }, body: fd, signal: ac.signal,
    });
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok) { const e = new Error((j && j.error && j.error.message) || txt.slice(0, 200)); e.status = r.status; throw e; }
    return (j && typeof j.text === 'string') ? j.text : '';
  } finally { clearTimeout(to); }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) return send(res, 200, { ok: true, model: MODEL, ready: !!KEY && !!PW });
  if (req.method !== 'POST' || url.pathname !== '/stt') return send(res, 404, { error: 'not found' });
  if (!KEY || !PW) return send(res, 500, { error: 'server not configured' });
  const given = String(req.headers['x-auth'] || '');
  if (given.length !== AUTH.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(AUTH))) return send(res, 401, { error: 'bad password' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (limited(ip)) return send(res, 429, { error: 'too many requests' });
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch (e) { return send(res, 400, { error: 'bad body' }); }
  const audio = Buffer.from(String(body.audio || ''), 'base64');
  if (audio.length < 1000) return send(res, 400, { error: 'no audio' });
  const mime = /^audio\/[\w.+-]+$/.test(body.mime || '') ? body.mime : 'audio/wav';
  const kw = [...new Set((Array.isArray(body.kw) ? body.kw : []).map(cleanKw).filter(Boolean))].slice(0, 400);
  const ctx = typeof body.ctx === 'string' ? body.ctx.replace(/[<>\r\n]/g, ' ').trim().slice(0, 400) : '';
  const langs = (Array.isArray(body.langs) ? body.langs : ['ru', 'uk']).filter(l => LANG_OK.has(l)).slice(0, 3);
  const t0 = Date.now();
  try {
    let text, used = MODEL;
    try { text = await transcribe(MODEL, audio, mime, kw, langs, ctx); }
    catch (e) {
      if (e.status === 401 || e.status === 429 || !FALLBACK || FALLBACK === MODEL) throw e;
      console.warn('primary model failed:', e.status, e.message);
      used = FALLBACK; text = await transcribe(FALLBACK, audio, mime, kw, langs, ctx);
    }
    console.log(`stt ok ${used} ${audio.length}B ${Date.now() - t0}ms`);
    send(res, 200, { text, model: used, ms: Date.now() - t0 });
  } catch (e) {
    console.error('stt failed:', e.status, e.message);
    send(res, 502, { error: e.status === 401 ? 'OpenAI key rejected' : e.status === 429 ? 'OpenAI limit or no credit' : 'speech service error', detail: String(e.message).slice(0, 200) });
  }
}).listen(PORT, () => console.log('preparaty speech server on', PORT, 'model', MODEL));
