// model-name.middleware.js — Magpie gateway middleware
//
// 1) Always writes the model that actually answered into the reply's visible text.
// 2) For Auto-routed turns, appends the decided tier (flash/plus/pro/ultra) and asks
//    the user to correct it by replying with one of those words. The next turn's first
//    request carries this conversation's history, so the pending decision is read back
//    from the marker in the previous assistant message — no cross-request state needed.
//    - a reply that is exactly a tier word = correction/confirmation of that decision
//    - any other next message = the decision is accepted
//    Feedback is logged to app.log (console.log) for the daily bot script to harvest.
//
// Options (magpie plugin options model-name '<json>'):
//   template    model-name prefix template, default "[模型: {model}]\n"
//   tierByModel map "provider/model" -> tier, or to an array of tiers when ambiguous
//               (pro and ultra share some models, so those show as "pro/ultra").
//               Optional: the plugin ships a built-in tier map (DEFAULT_TIER_BY_MODEL)
//               so Auto feedback works with no options set; this overrides it.
//   feedbackAck when "reject", a correction is refused with a message instead of
//               getting a short acknowledgement from a cheap model (default "ack")

var TIERS = ["flash", "plus", "pro", "ultra"];
var MARK = "magpie-auto:";

// Built-in tier map so the plugin works out of the box without setting options.
// This mirrors the current Auto sub-group membership; options.tierByModel
// overrides it when present.
var DEFAULT_TIER_BY_MODEL = {
  "aliyun/deepseek-v4.1-flash-1214": "plus",
  "aliyun/glm-5.4": "pro",
  "aliyun/kimi-k3.1-pro": "pro",
  "aliyun/qwen4-35b-a3b": "flash",
  "aliyun/qwen4-max": "pro",
  "deepseek/deepseek-flash": "plus",
  "deepseek/deepseek-v4-pro": "plus",
  "favor/claude-haiku-5-5": "flash",
  "favor/claude-opus-5-5": "pro",
  "favor/gemini-4-carbon": ["pro", "ultra"],
  "favor/gemini-4-hydrogen": "flash",
  "favor/gemini-4-neon": "plus",
  "favor/gpt-6.1-terra": "flash",
  "favor/gpt-6.2-sol": "plus",
  "favor/gpt-6.3-astra": "ultra",
  "volc/coze-2-2-turbo-261215": "plus",
  "volc/deepseek-v4-1-flash-1214-261214": "plus",
  "volc/deepseek-v4-pro-ga": "plus",
  "volc/doubao-seed-2-1-lite-260915": "flash",
  "volc/doubao-seed-2-2-turbo-261215": "plus",
  "volc/kimi-k3-1-pro": "ultra"
};

function prefixOnce(text, prefix) {
  if (typeof text !== "string") return text;
  if (text.indexOf(prefix) === 0) return text;
  return prefix + text;
}

function servedName(ctx) {
  const st = ctx && ctx.state;
  return (st && st.modelName) || "";
}

function prefixText(ctx) {
  // Model-name prefix is never injected on a turn's text; the served model is
  // shown only in the Auto suffix once the final answer finishes.
  return "";
}

function isAuto(ctx) {
  const st = ctx && ctx.state;
  return !!(st && st.isAuto);
}

function tierFor(model, ctx) {
  const opts = (ctx && ctx.options) || {};
  const userMap = opts.tierByModel || {};
  const map = (userMap && Object.keys(userMap).length) ? userMap : DEFAULT_TIER_BY_MODEL;
  const t = map[model];
  if (!t) return "";
  return Array.isArray(t) ? t.join("/") : String(t);
}

function newId() {
  return Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e9).toString(36);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (let i = 0; i < content.length; i++) {
      const p = content[i];
      if (typeof p === "string") out += p;
      else if (p && typeof p.text === "string") out += p.text;
    }
    return out;
  }
  return "";
}

// Normalise chat/anthropic/responses histories to [{role, text}].
function historyOf(body, protocol) {
  let src;
  if (protocol === "responses") src = body && body.input;
  else src = body && body.messages;
  if (typeof src === "string") return [{ role: "user", text: src }];
  if (!Array.isArray(src)) return [];
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const m = src[i];
    if (!m) continue;
    out.push({ role: m.role || "", text: textOf(m.content) });
  }
  return out;
}

function lastUserText(body, protocol) {
  const h = historyOf(body, protocol);
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].role === "user" && h[i].text) return h[i].text;
  }
  return "";
}

function clipText(s, limit) {
  return { text: s.length > limit ? s.slice(0, limit) : s, truncated: s.length > limit };
}

function countTokens(text) {
  // Rough estimate: ~4 chars/token for mixed CJK+code. Good enough for context size.
  const n = Math.ceil(String(text || "").length / 4);
  return n > 0 ? n : 1;
}

function hasTools(body) {
  return !!(body && (body.tools && body.tools.length || body.tool_choice));
}

function hasImages(body, protocol) {
  let src = protocol === "responses" ? body && body.input : body && body.messages;
  if (!Array.isArray(src)) return false;
  for (const m of src) {
    if (!m) continue;
    const c = m.content;
    if (Array.isArray(c)) {
      for (const p of c) if (p && (p.type === "image_url" || p.type === "image" || p.type === "input_image" || (p.image_url))) return true;
    }
  }
  return false;
}

function rememberResponseId(ctx, ev) {
  const id = ev && (ev.id || (ev.response && ev.response.id) || (ev.message && ev.message.id));
  if (id) ctx.state.responseId = id;
}

function rememberOutput(ctx, text) {
  if (typeof text === "string" && text) ctx.state.outputParts.push(text);
}

function logCall(ctx, stop) {
  const st = ctx.state;
  if (st.callLogged) return;
  st.callLogged = true;
  const input = st.input || "";
  const output = (st.outputParts || []).join("");
  const i = clipText(input, 4000), o = clipText(output, 2000);
  logLine("AUTO_CALL", {
    id: st.callId, ts: Date.now(), agent: ctx.agent, proto: ctx.protocol,
    asked: ctx.model, served: servedName(ctx), responseId: st.responseId || "",
    stop: stop || "", tier: st.autoTier || "",
    msgCount: st.msgCount || 0,
    estInputTokens: st.estInputTokens || countTokens(input),
    hasTools: st.hasTools || false,
    hasImages: st.hasImages || false,
    cacheHit: st.cacheHit || null,
    input: { text: i.text, chars: input.length, truncated: i.truncated },
    output: { text: o.text, chars: output.length, truncated: o.truncated },
    tries: st.tries || []
  });
}

// The pending Auto decision is the last assistant message carrying our marker,
// and the turn that follows it must be exactly one user message that is the
// request's last message (so this only fires on the next turn's first request).
function pendingFeedback(body, protocol) {
  const h = historyOf(body, protocol);
  let mi = -1;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].role === "assistant" && h[i].text.indexOf(MARK) >= 0) { mi = i; break; }
  }
  if (mi < 0) return null;
  if (h.length !== mi + 2) return null;
  const u = h[mi + 1];
  if (!u || u.role !== "user") return null;
  const at = h[mi].text.indexOf(MARK);
  let data = null;
  const start = at + MARK.length;
  const end = h[mi].text.indexOf("}", start);
  if (end > start) {
    try { data = JSON.parse(h[mi].text.slice(start, end + 1)); } catch (e) { data = null; }
  }
  return { decision: data || {}, userText: u.text.trim() };
}

function logLine(tag, obj) {
  console.log(tag + " " + JSON.stringify(obj));
}

function autoSuffix(ctx) {
  const st = ctx.state;
  if (!st.autoTier) return "";
  const served = servedName(ctx);
  const tried = (st.tries || []).map(t => (t.provider || "") + "/" + (t.model || ""));
  const calls = tried.length > 0 ? tried.map(m => m + " 调用 1 次").join("，") : (served + " 调用 1 次");
  return "\n\n【Auto 决策：" + st.autoTier + "】" + calls + "。如认为应换档，请回复 flash / plus / pro / ultra；不回复即视为认可。\n<!-- " + MARK
    + JSON.stringify({ id: st.autoId, tier: st.autoTier, model: servedName(ctx) }) + " -->\n";
}

/* ---------- Chat Completions ---------- */

/* ---------- Chat Completions ---------- */

function onChatEvent(ev, ctx) {
  const choices = ev && ev.choices;
  if (!choices || !choices.length) return ev;
  rememberResponseId(ctx, ev);
  const rawDelta = choices[0] && choices[0].delta;
  if (rawDelta && typeof rawDelta.content === "string") rememberOutput(ctx, rawDelta.content);

  // model-name prefix on the first content chunk
  if (!ctx.state.chatInjected) {
    const prefix = prefixText(ctx);
    if (prefix) {
      const delta = choices[0] && choices[0].delta;
      if (delta) {
        if (typeof delta.content === "string") {
          delta.content = prefix + delta.content;
          ctx.state.chatInjected = true;
        } else if (delta.content === undefined) {
          delta.content = prefix;
          ctx.state.chatInjected = true;
        }
      }
    }
  }

  // Auto decision suffix on the finishing chunk, but never on tool-call turns
  if (isAuto(ctx) && !ctx.state.chatAutoDone) {
    const finish = choices[0] && choices[0].finish_reason;
    if (finish && finish !== "tool_calls") {
      const tier = tierFor(servedName(ctx), ctx);
      if (tier) {
        ctx.state.autoTier = tier;
        ctx.state.autoId = ctx.state.autoId || ctx.state.callId || newId();
        const d = choices[0].delta || (choices[0].delta = {});
        d.content = (typeof d.content === "string" ? d.content : "") + autoSuffix(ctx);
        ctx.state.chatAutoDone = true;
        logLine("AUTO_DECISION", { id: ctx.state.autoId, tier: tier, model: servedName(ctx), agent: ctx.agent, proto: "chat", ts: Date.now() });
      }
    }
  }
  if (choices[0] && choices[0].finish_reason) logCall(ctx, choices[0].finish_reason);
  return ev;
}

function onChatResponse(body, ctx) {
  if (!body || !body.choices) return body;
  rememberResponseId(ctx, body);
  if (body.choices[0] && body.choices[0].message) rememberOutput(ctx, body.choices[0].message.content);
  const prefix = prefixText(ctx);
  for (let i = 0; i < body.choices.length; i++) {
    const ch = body.choices[i];
    const m = ch && ch.message;
    if (m && typeof m.content === "string" && prefix) m.content = prefixOnce(m.content, prefix);
    if (isAuto(ctx) && !ctx.state.chatAutoDone && ch && ch.finish_reason !== "tool_calls" && !(m && m.tool_calls)) {
      const tier = tierFor(servedName(ctx), ctx);
      if (tier) {
        ctx.state.autoTier = tier;
        ctx.state.autoId = ctx.state.autoId || ctx.state.callId || newId();
        m.content = (typeof m.content === "string" ? m.content : "") + autoSuffix(ctx);
        ctx.state.chatAutoDone = true;
        logLine("AUTO_DECISION", { id: ctx.state.autoId, tier: tier, model: servedName(ctx), agent: ctx.agent, proto: "chat", ts: Date.now() });
      }
    }
  }
  logCall(ctx, body.choices[0] && body.choices[0].finish_reason);
  return body;
}

/* ---------- Anthropic Messages ---------- */

function onAnthropicEvent(ev, ctx) {
  if (!ev) return ev;
  rememberResponseId(ctx, ev);
  if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") rememberOutput(ctx, ev.delta.text);
  if (!ctx.state.anthropicInjected && ev.type === "content_block_delta") {
    const d = ev.delta;
    if (d && d.type === "text_delta") {
      const prefix = prefixText(ctx);
      if (prefix && typeof d.text === "string") {
        d.text = prefix + d.text;
        ctx.state.anthropicInjected = true;
      }
    }
  }
  // Anthropic's stream has no text-bearing event after the last content block,
  // so the Auto line is added at the start of the text instead of the end.
  if (isAuto(ctx) && !ctx.state.anthropicAutoDone && ev.type === "content_block_delta") {
    const d = ev.delta;
    if (d && d.type === "text_delta") {
      const tier = tierFor(servedName(ctx), ctx);
      if (tier) {
        ctx.state.autoTier = tier;
        ctx.state.autoId = ctx.state.autoId || ctx.state.callId || newId();
        const suffix = autoSuffix(ctx).replace(/^\n+/, "");
        d.text = (typeof d.text === "string" ? d.text : "") + suffix;
        ctx.state.anthropicAutoDone = true;
        logLine("AUTO_DECISION", { id: ctx.state.autoId, tier: tier, model: servedName(ctx), agent: ctx.agent, proto: "anthropic", ts: Date.now() });
      }
    }
  }
  if (ev.type === "message_delta") logCall(ctx, ev.delta && ev.delta.stop_reason);
  return ev;
}

function onAnthropicResponse(body, ctx) {
  if (!body || !Array.isArray(body.content)) return body;
  rememberResponseId(ctx, body);
  const firstText = body.content.find(b => b && b.type === "text");
  if (firstText) rememberOutput(ctx, firstText.text);
  const prefix = prefixText(ctx);
  for (let i = 0; i < body.content.length; i++) {
    const b = body.content[i];
    if (b && b.type === "text" && typeof b.text === "string") {
      if (prefix) b.text = prefixOnce(b.text, prefix);
      if (isAuto(ctx) && !ctx.state.anthropicAutoDone && body.stop_reason !== "tool_use") {
        const tier = tierFor(servedName(ctx), ctx);
        if (tier) {
          ctx.state.autoTier = tier;
          ctx.state.autoId = ctx.state.autoId || ctx.state.callId || newId();
          b.text += autoSuffix(ctx);
          ctx.state.anthropicAutoDone = true;
          logLine("AUTO_DECISION", { id: ctx.state.autoId, tier: tier, model: servedName(ctx), agent: ctx.agent, proto: "anthropic", ts: Date.now() });
        }
      }
      break;
    }
  }
  logCall(ctx, body.stop_reason);
  return body;
}

/* ---------- OpenAI Responses ---------- */

function prefixOutputTextPart(part, prefix) {
  if (part && part.type === "output_text" && typeof part.text === "string") {
    part.text = prefixOnce(part.text, prefix);
    return true;
  }
  return false;
}

function responsesAutoText(ctx, isDoneSnapshot) {
  const tier = tierFor(servedName(ctx), ctx);
  if (!tier) return "";
  if (!ctx.state.autoTier) {
    ctx.state.autoTier = tier;
    ctx.state.autoId = ctx.state.autoId || ctx.state.callId || newId();
    logLine("AUTO_DECISION", { id: ctx.state.autoId, tier: tier, model: servedName(ctx), agent: ctx.agent, proto: "responses", ts: Date.now() });
  }
  return autoSuffix(ctx);
}

function onResponsesEvent(ev, ctx) {
  if (!ev || !ev.type) return ev;
  rememberResponseId(ctx, ev);
  const prefix = prefixText(ctx);
  const type = ev.type;

  if (type === "response.output_text.delta") {
    if (typeof ev.delta === "string") rememberOutput(ctx, ev.delta);
    if (!ctx.state.responsesDeltaInjected && typeof ev.delta === "string") {
      if (prefix) ev.delta = prefix + ev.delta;
      ctx.state.responsesDeltaInjected = true;
    }
    return ev;
  }

  // Snapshots carry the full text; append the Auto line once there too.
  if (isAuto(ctx)) {
    if (type === "response.output_text.done" && typeof ev.text === "string") {
      const s = responsesAutoText(ctx, true);
      if (s && ev.text.indexOf(MARK) < 0) ev.text += s;
    } else if (type === "response.content_part.done" && ev.part && ev.part.type === "output_text") {
      const s = responsesAutoText(ctx, true);
      if (s && typeof ev.part.text === "string" && ev.part.text.indexOf(MARK) < 0) ev.part.text += s;
    } else if (type === "response.output_item.done" && ev.item && ev.item.type === "message" && Array.isArray(ev.item.content)) {
      const s = responsesAutoText(ctx, true);
      if (s) {
        for (let i = 0; i < ev.item.content.length; i++) {
          const p = ev.item.content[i];
          if (p && p.type === "output_text" && typeof p.text === "string" && p.text.indexOf(MARK) < 0) { p.text += s; break; }
        }
      }
    } else if (type === "response.completed" && ev.response && Array.isArray(ev.response.output)) {
      const s = responsesAutoText(ctx, true);
      if (s) {
        for (let i = 0; i < ev.response.output.length; i++) {
          const item = ev.response.output[i];
          if (item && item.type === "message" && Array.isArray(item.content)) {
            for (let j = 0; j < item.content.length; j++) {
              const p = item.content[j];
              if (p && p.type === "output_text" && typeof p.text === "string" && p.text.indexOf(MARK) < 0) { p.text += s; break; }
            }
            break;
          }
        }
      }
    }
  }

  if (type === "response.completed") {
    logCall(ctx, (ev.response && ev.response.status) || "completed");
  }

  return ev;
}

function onResponsesResponse(body, ctx) {
  if (!body || !Array.isArray(body.output)) return body;
  rememberResponseId(ctx, body);
  const firstMessage = body.output.find(item => item && item.type === "message");
  if (firstMessage && Array.isArray(firstMessage.content)) {
    const part = firstMessage.content.find(p => p && p.type === "output_text");
    if (part) rememberOutput(ctx, part.text);
  }
  const prefix = prefixText(ctx);
  const auto = isAuto(ctx) ? responsesAutoText(ctx, true) : "";
  for (let i = 0; i < body.output.length; i++) {
    const item = body.output[i];
    if (item && item.type === "message" && Array.isArray(item.content)) {
      for (let j = 0; j < item.content.length; j++) {
        const p = item.content[j];
        if (p && p.type === "output_text" && typeof p.text === "string") {
          if (prefix) p.text = prefixOnce(p.text, prefix);
          if (auto && p.text.indexOf(MARK) < 0) p.text += auto;
          break;
        }
      }
      break;
    }
  }
  logCall(ctx, body.status);
  return body;
}

/* ---------- feedback interception ---------- */

function feedbackAck(body, ctx, tier) {
  const text = "用户刚对上一轮 Auto 路由决策给出反馈：认为应使用 " + tier
    + " 档。请只回复一句简短确认，例如「已记录反馈：本次应使用 " + tier + " 档」，不要执行其他操作。";
  body.model = "group/flash";
  if (ctx.protocol === "responses") {
    body.input = [{ role: "user", content: [{ type: "input_text", text: text }] }];
  } else {
    body.messages = [{ role: "user", content: text }];
  }
  return body;
}

function handleFeedback(body, ctx) {
  const p = pendingFeedback(body, ctx.protocol);
  if (!p) return null;
  const d = p.decision;
  const chosen = p.userText.toLowerCase();
  const isTier = TIERS.indexOf(chosen) >= 0;
  const rec = {
    id: d.id || "",
    decided: d.tier || "",
    chosen: isTier ? chosen : (d.tier || ""),
    verdict: isTier ? (chosen === d.tier ? "confirm" : "correction") : "accept",
    model: d.model || servedName(ctx),
    agent: ctx.agent,
    proto: ctx.protocol,
    ts: Date.now()
  };
  logLine("AUTO_FEEDBACK", rec);
  if (!isTier) return null; // ordinary next question: accept and let it through
  if (ctx.options && ctx.options.feedbackAck === "reject") {
    return ctx.reject(200, "已记录反馈：本次应使用 " + chosen + " 档");
  }
  return feedbackAck(body, ctx, chosen);
}

/* ---------- hooks ---------- */

export function onRequest(body, ctx) {
  const m = ctx && ctx.model;
  ctx.state.isAuto = (m === "group/auto" || m === "auto");
  if (!ctx.state.callId) ctx.state.callId = newId();
  if (ctx.state.input === undefined) ctx.state.input = lastUserText(body, ctx.protocol);
  if (!ctx.state.outputParts) ctx.state.outputParts = [];
  if (!ctx.state.tries) ctx.state.tries = [];
  // context / capability signals
  ctx.state.msgCount = (ctx.protocol === "responses"
    ? (Array.isArray(body && body.input) ? body.input.length : 0)
    : (Array.isArray(body && body.messages) ? body.messages.length : 0));
  ctx.state.estInputTokens = 0;
  const hist = historyOf(body, ctx.protocol);
  for (let i = 0; i < hist.length; i++) ctx.state.estInputTokens += countTokens(hist[i].text);
  ctx.state.hasTools = hasTools(body);
  ctx.state.hasImages = hasImages(body, ctx.protocol);
  const handled = handleFeedback(body, ctx);
  // A feedback acknowledgement is its own cheap non-Auto turn, never re-marked.
  if (handled) ctx.state.isAuto = false;
  return handled || body;
}

export function onProvider(body, ctx) {
  const p = ctx && ctx.provider;
  if (p) {
    const id = p.id || "";
    const model = p.model || "";
    ctx.state.modelName = id && model ? (id + "/" + model) : (model || id);
    const last = ctx.state.tries[ctx.state.tries.length - 1];
    if (!last || last.provider !== id || last.model !== model) ctx.state.tries.push({ provider: id, model: model });
  }
  return body;
}

export function onEvent(ev, ctx) {
  if (!ev || !ctx) return ev;
  const p = ctx.protocol;
  if (p === "chat") return onChatEvent(ev, ctx);
  if (p === "anthropic") return onAnthropicEvent(ev, ctx);
  if (p === "responses") return onResponsesEvent(ev, ctx);
  return ev;
}

export function onResponse(body, ctx) {
  if (!body || !ctx) return body;
  const p = ctx.protocol;
  if (p === "chat") return onChatResponse(body, ctx);
  if (p === "anthropic") return onAnthropicResponse(body, ctx);
  if (p === "responses") return onResponsesResponse(body, ctx);
  return body;
}
