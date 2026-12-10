// routes/assistant.js
// POST /api/assistant  { messages: [{role:'user'|'assistant', content}], page? }
// The in-app AI assistant. Runs on the server so the API key never reaches the browser.
//
// Pick ONE provider with environment variables:
//   FREE option (recommended to start):
//     AI_PROVIDER=gemini  AI_API_KEY=<key from aistudio.google.com>      (Google Gemini free tier)
//     AI_PROVIDER=groq    AI_API_KEY=<key from console.groq.com>         (Groq free tier)
//     AI_PROVIDER=openrouter AI_API_KEY=<key from openrouter.ai>         (use a ":free" model)
//     Optional: AI_MODEL=<model id>, AI_BASE_URL=<any OpenAI-compatible /chat/completions base>
//   PAID option:
//     ANTHROPIC_API_KEY=<key>  (optional ANTHROPIC_MODEL)
// If both are set, the AI_* (free) settings win.
const express = require('express');
const router = express.Router();
const User = require('../models/user');
const { authenticateToken } = require('../middleware/auth');
const { toolDefinitions, executeTool } = require('../utils/assistantTools');
const { buildSystemPrompt } = require('../utils/assistantPrompt');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_DEFAULT_MODEL = 'claude-haiku-5-5';

// Free-tier presets. Model names change over time, so override with AI_MODEL if one is retired.
const PRESETS = {
  gemini:     { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  groq:       { baseUrl: 'https://api.groq.com/openai/v1',                          model: 'llama-3.3-70b-versatile' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1',                            model: 'meta-llama/llama-3.3-70b-instruct:free' }
};

function getProvider() {
  const key = process.env.AI_API_KEY;
  if (key) {
    const name = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
    const preset = PRESETS[name] || PRESETS.gemini;
    return {
      kind: 'openai',
      name,
      key,
      url: (process.env.AI_BASE_URL || preset.baseUrl).replace(/\/+$/, '') + '/chat/completions',
      model: process.env.AI_MODEL || preset.model
    };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return { kind: 'anthropic', name: 'anthropic', key: process.env.ANTHROPIC_API_KEY, url: ANTHROPIC_URL, model: process.env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL };
  }
  return null;
}

const MAX_HISTORY = 12;          // messages kept from the conversation
const MAX_CHARS = 1500;          // per message
const MAX_TOOL_ROUNDS = 4;       // look-ups the assistant may chain for one question
const HOURLY_LIMIT = parseInt(process.env.ASSISTANT_HOURLY_LIMIT, 10) || 30;
// Free tiers cap the whole app, not each user, so also cap total questions per day.
const DAILY_APP_LIMIT = parseInt(process.env.ASSISTANT_DAILY_LIMIT, 10) || 500;

// Simple per-user limit so one account can't use up the quota (or the bill).
const usage = new Map();
function overLimit(key) {
  const now = Date.now(), hourAgo = now - 3600 * 1000;
  const recent = (usage.get(key) || []).filter(t => t > hourAgo);
  if (recent.length >= HOURLY_LIMIT) { usage.set(key, recent); return true; }
  recent.push(now); usage.set(key, recent);
  return false;
}

let dayStamp = '', dayCount = 0;
function overDailyAppLimit() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayStamp) { dayStamp = today; dayCount = 0; }
  if (dayCount >= DAILY_APP_LIMIT) return true;
  dayCount++;
  return false;
}

function cleanMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const msgs = raw
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-MAX_HISTORY)
    .map(m => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

async function postJson(url, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    return await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: controller.signal });
  } finally { clearTimeout(timer); }
}

function redact(s) { return String(s || '').replace(/(sk-|AIza|gsk_)[A-Za-z0-9_\-]+/g, '[redacted]'); }

// Result shape for both providers: { error?: {status, rateLimited}, text, toolCalls: [{id,name,input}], raw }
async function askAnthropic(p, system, convo) {
  const apiRes = await postJson(p.url, { 'x-api-key': p.key, 'anthropic-version': '2023-06-01' },
    { model: p.model, max_tokens: 600, system, tools: toolDefinitions, messages: convo });
  if (!apiRes.ok) return { error: { status: apiRes.status, detail: await errDetail(apiRes) } };
  const data = await apiRes.json();
  return {
    text: (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim(),
    toolCalls: data.stop_reason === 'tool_use' ? data.content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input })) : [],
    raw: data
  };
}

const openaiTools = toolDefinitions.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function askOpenAICompatible(p, system, convo) {
  // Free tiers often answer 503 ("high demand") or 429 for a moment. Retry briefly, then
  // try AI_FALLBACK_MODEL (if set) before giving up.
  const models = [p.model];
  if (process.env.AI_FALLBACK_MODEL && process.env.AI_FALLBACK_MODEL !== p.model) models.push(process.env.AI_FALLBACK_MODEL);
  let lastError = null;
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(1200 * attempt);
      let apiRes;
      try {
        apiRes = await postJson(p.url, { authorization: `Bearer ${p.key}` },
          { model, max_tokens: 600, tools: openaiTools, messages: [{ role: 'system', content: system }, ...convo] });
      } catch (e) { lastError = { status: 504, detail: 'timeout or network error' }; continue; }
      if (!apiRes.ok) {
        lastError = { status: apiRes.status, detail: await errDetail(apiRes) };
        if ([429, 500, 502, 503, 504].includes(apiRes.status)) continue;  // temporary - retry
        return { error: lastError };                                       // 400/401/404: retrying won't help
      }
      const data = await apiRes.json();
      const msg = data.choices && data.choices[0] && data.choices[0].message;
      if (!msg) { lastError = { status: 502, detail: 'empty response' }; continue; }
      const toolCalls = (msg.tool_calls || []).map(tc => {
        let input = {};
        try { input = JSON.parse(tc.function.arguments || '{}'); } catch (_) {}
        return { id: tc.id, name: tc.function.name, input };
      });
      return { text: (msg.content || '').trim(), toolCalls, raw: msg };
    }
  }
  return { error: lastError || { status: 502, detail: 'no response' } };
}

async function errDetail(apiRes) {
  try {
    const e = await apiRes.json();
    const first = Array.isArray(e) ? e[0] : e;
    return (first && first.error && (first.error.message || first.error)) || '';
  } catch (_) { return ''; }
}

router.post('/', authenticateToken, async (req, res) => {
  try {
    const provider = getProvider();
    if (!provider) {
      return res.status(503).json({ success: false, message: 'The AI assistant is not switched on yet. The app owner needs to add AI_API_KEY (free) or ANTHROPIC_API_KEY.' });
    }
    const messages = cleanMessages(req.body && req.body.messages);
    if (!messages.length || messages[messages.length - 1].role !== 'user') {
      return res.status(400).json({ success: false, message: 'Please type a question.' });
    }
    if (overLimit(req.user.email)) {
      return res.status(429).json({ success: false, message: 'You have asked a lot of questions this hour. Please try again a little later.' });
    }
    if (overDailyAppLimit()) {
      return res.status(429).json({ success: false, message: 'The assistant has reached its limit for today. Please try again tomorrow.' });
    }

    const account = await User.findById(req.user.id).select('name');
    const firstName = account && account.name ? account.name.split(/\s+/)[0].replace(/[^\p{L}\p{N}.'-]/gu, '').slice(0, 30) : '';
    const page = typeof (req.body && req.body.page) === 'string' && /^[a-z0-9._\-\/]{1,60}$/i.test(req.body.page) ? req.body.page : '';
    const system = buildSystemPrompt({ role: req.user.role, firstName, page });

    const convo = messages.slice();
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const result = provider.kind === 'openai' ? await askOpenAICompatible(provider, system, convo) : await askAnthropic(provider, system, convo);

      if (result.error) {
        console.error(`Assistant: ${provider.name} returned HTTP ${result.error.status} ${redact(result.error.detail)}`);
        if (result.error.status === 429) {
          return res.status(429).json({ success: false, message: 'The assistant is busy right now. Please try again in a minute.' });
        }
        return res.status(502).json({ success: false, message: 'The assistant is unavailable right now. Please try again shortly.' });
      }

      if (result.toolCalls.length && round < MAX_TOOL_ROUNDS) {
        const outputs = [];
        for (const call of result.toolCalls) {
          let output;
          try { output = await executeTool(call.name, call.input, req.user); }
          catch (e) { console.error('Assistant tool error:', call.name, e.message); output = { error: 'That look-up failed.' }; }
          outputs.push({ id: call.id, content: JSON.stringify(output) });
        }
        if (provider.kind === 'openai') {
          convo.push(result.raw);
          outputs.forEach(o => convo.push({ role: 'tool', tool_call_id: o.id, content: o.content }));
        } else {
          convo.push({ role: 'assistant', content: result.raw.content });
          convo.push({ role: 'user', content: outputs.map(o => ({ type: 'tool_result', tool_use_id: o.id, content: o.content })) });
        }
        continue;
      }

      return res.json({ success: true, reply: (result.text || "Sorry, I couldn't come up with an answer. Could you rephrase that?").slice(0, 2000) });
    }
    res.json({ success: true, reply: "Sorry, that took too many steps. Could you ask in a simpler way?" });
  } catch (err) {
    console.error('Assistant error:', err);
    res.status(500).json({ success: false, message: 'The assistant ran into a problem. Please try again.' });
  }
});

module.exports = router;
