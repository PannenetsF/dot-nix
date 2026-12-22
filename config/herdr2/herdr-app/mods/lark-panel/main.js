// Feishu / Lark -> Herdr Session reverse-lookup side panel (Feishu Native Card Edition).
// Lists all Feishu chats, threads, and original messages bound to Herdr sessions,
// auto-prefetches real card & original message payloads via lark-cli (with localStorage caching),
// resolves `applink/client/message/link/open?token=...` to the REAL original group & message,
// and jumps to any bound live session in 1 click.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { checking, exec, focused, hc, home, notify, openOverlay, run, setShared, shared, terminals, theme, window } from "herdr";
import { collectLiveSessions, focusSession, resolveSessionTarget } from "./sessions.js";
import { isDarkTheme, parseFeishuMessage, renderFeishuNativeBlock, shortTime } from "./card.js";

const SOURCES_KEY = "roadboard.changed";
const CACHE_STORAGE_KEY = "lark-panel.msg-cache.v4";
const CHAT_INDEX_KEY = "lark-panel.chat-index.v1";
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CONCURRENT_FETCH = 3;

const roadboardBin = () => `${home()}/.local/bin/roadboard`;
const larkBin = () => `${home()}/.local/bin/lark-cli`;
const REMOTE_ROADBOARD = `for bin in "$HOME/.local/share/roadboard/bin/roadboard" "$HOME/.local/bin/roadboard" /opt/homebrew/bin/roadboard /usr/local/bin/roadboard "$(command -v roadboard)"; do
  if [ -x "$bin" ]; then exec "$bin" "$@"; fi
done
exit 127`;
const REMOTE_LARK = `for bin in "$HOME/.local/bin/lark-cli" /opt/homebrew/bin/lark-cli /usr/local/bin/lark-cli "$(command -v lark-cli)"; do
  if [ -x "$bin" ]; then exec "$bin" "$@"; fi
done
exit 127`;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function decodeBase64Bytes(str) {
  const clean = String(str || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c1 = B64_CHARS.indexOf(clean[i]);
    const c2 = B64_CHARS.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 3]);
    if (c1 < 0 || c2 < 0) break;
    out.push(((c1 << 2) | (c2 >> 4)) & 0xff);
    if (c3 >= 0) out.push((((c2 & 15) << 4) | (c3 >> 2)) & 0xff);
    if (c4 >= 0) out.push((((c3 & 3) << 6) | c4) & 0xff);
  }
  return out;
}

// Feishu message-link token (17 bytes):
// [0x02][8B original chat snowflake -> bytes[1..5] = chat create_time unix sec][8B link snowflake -> bytes[9..13] = link_created_at unix sec]
function decodeFeishuTokenMeta(token) {
  if (!token) return null;
  const bytes = decodeBase64Bytes(token);
  if (bytes.length < 13) return null;
  const u32 = off => (((bytes[off] << 24) >>> 0) + (bytes[off + 1] << 16) + (bytes[off + 2] << 8) + bytes[off + 3]) >>> 0;
  const chatTs = u32(1);
  const linkTs = u32(9);
  if (linkTs < 1577836800 || linkTs > 2051222400) return null;
  return { chatTs, linkTs };
}

function isoUtc(sec) {
  return new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function localMinuteKey(sec) {
  const d = new Date(sec * 1000);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseFeishuUrl(url) {
  if (!url) return { chatId: null, threadId: null, token: null };
  const getParam = names => {
    for (const name of names) {
      const m = url.match(new RegExp(`[?&]${name}=([^&#]+)`, "i"));
      if (m) return decodeURIComponent(m[1]);
    }
    return null;
  };
  return {
    chatId: getParam(["open_chat_id", "openChatId", "chat_id"]),
    threadId: getParam(["open_thread_id", "openThreadId", "thread_id"]),
    token: getParam(["token"]),
  };
}

function loadChatIndex() {
  try {
    const raw = localStorage.getItem(CHAT_INDEX_KEY);
    if (!raw) return { byChatId: {} };
    const parsed = JSON.parse(raw);
    return { byChatId: parsed?.byChatId && typeof parsed.byChatId === "object" ? parsed.byChatId : {} };
  } catch {
    return { byChatId: {} };
  }
}

function saveChatIndex(index) {
  try {
    localStorage.setItem(CHAT_INDEX_KEY, JSON.stringify({ byChatId: index.byChatId }));
  } catch {}
}

function findChatByCreateTs(index, chatTs) {
  if (!chatTs) return null;
  const targets = [localMinuteKey(chatTs), localMinuteKey(chatTs + 60), localMinuteKey(chatTs - 60)];
  for (const want of targets) {
    for (const [chatId, info] of Object.entries(index.byChatId)) {
      if (info?.firstMin === want) return { chatId, name: info.name || "飞书群聊" };
    }
  }
  return null;
}

function loadDiskCache() {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    const map = new Map();
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed || {})) {
      if (v && Array.isArray(v.messages) && now - (v.fetchedAt || 0) < 24 * 3600 * 1000) {
        map.set(k, {
          loading: false,
          error: null,
          mode: v.mode || "thread", // "thread" | "original-chat" | "bot-thread"
          hasMore: Boolean(v.hasMore),
          resolvedThreadId: v.resolvedThreadId || null,
          resolvedChatId: v.resolvedChatId || null,
          resolvedChat: v.resolvedChat || null,
          resolvedThreadUrl: v.resolvedThreadUrl || null,
          fetchedAt: v.fetchedAt || 0,
          messages: v.messages.map(m => ({ ...m, parsed: parseFeishuMessage(m.rawContent, m.msgType) })),
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function saveDiskCache(msgCache) {
  try {
    const out = {};
    for (const [k, v] of msgCache.entries()) {
      if (!v?.messages?.length) continue;
      out[k] = {
        fetchedAt: v.fetchedAt || Date.now(),
        mode: v.mode || "thread",
        hasMore: Boolean(v.hasMore),
        resolvedThreadId: v.resolvedThreadId || null,
        resolvedChatId: v.resolvedChatId || null,
        resolvedChat: v.resolvedChat || null,
        resolvedThreadUrl: v.resolvedThreadUrl || null,
        messages: v.messages.slice(0, 20).map(m => ({
          id: m.id,
          sender: m.sender,
          time: m.time,
          rawContent: m.rawContent,
          msgType: m.msgType,
          url: m.url,
        })),
      };
    }
    localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(out));
  } catch {}
}

function mapRawMessage(m, fallbackUrl) {
  const rawContent = m.content || "";
  const msgType = m.msg_type || "text";
  return {
    id: m.message_id || "",
    sender: m.sender?.name || m.sender?.sender_i18n_names?.zh_cn || m.sender?.id || "飞书用户",
    time: m.create_time || "",
    rawContent,
    msgType,
    url: m.message_app_link || fallbackUrl,
    parsed: parseFeishuMessage(rawContent, msgType),
  };
}

function shortMachine(machine) {
  if (!machine || machine === "mac" || machine === "local") return "mac";
  if (machine.startsWith("ec2-")) return "ec2";
  if (machine.startsWith("boe-")) return "boe";
  return machine;
}

function statusDot(t, status) {
  if (status === "working") {
    return svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.working).spin(900);
  }
  if (status === "blocked") {
    return div().size(6).rounded_full().flex_none().bg(t.blocked);
  }
  if (status === "done") {
    return div().size(6).rounded_full().flex_none().bg(t.done);
  }
  if (status === "offline") {
    return div().size(6).rounded_full().flex_none().bg(t.dim).opacity(0.45);
  }
  return div().size(6).rounded_full().flex_none().border(1.5).border_color(t.idle ?? t.dim);
}

function statusText(status) {
  if (status === "working") return "running";
  if (status === "blocked") return "requires";
  if (status === "done") return "done";
  if (status === "offline") return "offline";
  return "idle";
}

function indexTasks(snapshot) {
  const tasksById = new Map();
  const visit = (nodes, topic) => {
    for (const node of nodes ?? []) {
      if (node.kind === "Task" && node.id) {
        tasksById.set(node.id, { id: node.id, text: node.text || node.id, topic: topic || "" });
      }
      visit(node.children, topic);
    }
  };
  for (const chain of snapshot?.tree?.chains ?? []) {
    visit(chain.children, chain.title);
  }
  return tasksById;
}

function matchesUrl(item, rawUrl) {
  const q = rawUrl.trim();
  if (!q) return false;
  if (item.url === q || item.url.includes(q) || q.includes(item.url)) return true;
  const parsed = parseFeishuUrl(q);
  if (parsed.threadId && item.threadId && parsed.threadId === item.threadId) return true;
  if (parsed.token && item.token && parsed.token === item.token) return true;
  if (parsed.chatId && item.chatId && !parsed.threadId && !item.threadId && parsed.chatId === item.chatId) return true;
  return false;
}

function matchesQuery(item, query, cache) {
  const q = query.trim();
  if (!q) return true;
  if (q.startsWith("http://") || q.startsWith("https://")) {
    return matchesUrl(item, q);
  }
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const cachedText = (cache?.messages ?? []).map(m => `${m.sender} ${m.parsed?.searchText || m.rawContent || ""}`);
  const haystack = [
    item.chat,
    item.sender,
    item.title,
    item.excerpt,
    item.threadId,
    item.chatId,
    item.url,
    ...cachedText,
    ...item.sessions.flatMap(s => [s.label, s.address, s.machineTag, shortMachine(s.machineTag), s.spaceName, s.status]),
    ...item.tasks.flatMap(t => [t.id, t.text, t.topic]),
    ...(item.replies ?? []).flatMap(r => [r.sender, r.text, r.excerpt]),
  ].filter(Boolean).join(" ").toLowerCase();
  return tokens.every(tok => haystack.includes(tok));
}

export default class LarkPanel extends View {
  init(_props, cx) {
    this.links = null;
    this.tasksById = new Map();
    this.loading = false;
    this.error = null;
    this.lastRead = 0;
    this.change = undefined;
    this.remoteHost = null;
    this.larkHost = null;
    this.remoteToLocalPeer = new Map();
    this.localToRemotePeer = new Map();

    this.filterMode = "live"; // "live" | "all"
    this.groupByChat = true;
    this.foldedChats = new Set();
    this.expanded = new Set();
    this.msgCache = loadDiskCache();
    this.chatIndex = loadChatIndex();
    this.activeChatsCache = null; // { fetchedAt, chats }
    this.fetchQueue = [];
    this.inFlight = 0;
    this.searchFocused = false;
    this.notice = null;
    this.noticeSeq = 0;

    this.scroll = ScrollHandle.new();
    this.searchInput = InputState.new({ placeholder: "Search card content, chat, session, or URL…" });
    this.searchInput.on("change", (_e, next) => next.notify());
    this.searchInput.on("focus", (_e, next) => { this.searchFocused = true; next.notify(); });
    this.searchInput.on("blur", (_e, next) => { this.searchFocused = false; next.notify(); });
    this.searchInput.on("submit", (_e, next) => this.jumpTopMatch(next));

    if (!checking()) {
      this.refresh(cx);
      cx.timer.every(1500, next => {
        if (!window()?.visible) return;
        const rev = shared(SOURCES_KEY);
        if (this.change !== rev || Date.now() - this.lastRead >= 20000) {
          this.refresh(next);
        }
      });
    }
  }

  setNotice(text, cx) {
    const seq = ++this.noticeSeq;
    this.notice = text;
    cx.notify();
    cx.timer.after(2600, next => {
      if (this.noticeSeq === seq) {
        this.notice = null;
        next.notify();
      }
    });
  }

  async refreshPeerRoutes(hostName, localPeers) {
    const r2l = new Map();
    const l2r = new Map();
    try {
      const [localRes, remoteRes] = await Promise.all([
        hc(["server", "status", "--json"]),
        exec("hc", ["machine", "ls", "--json"], { on: hostName, timeout: 4000 }),
      ]);
      const localId = localRes.code === 0 ? JSON.parse(localRes.stdout || "{}")?.core?.id : null;
      const remoteMachines = remoteRes.code === 0 ? (JSON.parse(remoteRes.stdout || "{}")?.machines ?? []) : [];
      for (const other of remoteMachines) {
        if (!other?.name || !other?.id) continue;
        if (localId && other.id === localId) {
          r2l.set(other.name, null);
          l2r.set(null, other.name);
        } else {
          const match = (localPeers ?? []).find(p => p?.id === other.id);
          if (match?.name) {
            r2l.set(other.name, match.name);
            l2r.set(match.name, other.name);
          }
        }
      }
    } catch {}
    this.remoteToLocalPeer = r2l;
    this.localToRemotePeer = l2r;
  }

  translateSessionFromRemote(target) {
    if (!this.remoteHost || !target?.startsWith("hc:")) return target;
    const parts = target.split(":");
    if (parts.length < 3) return target;
    const address = parts.slice(1, -1).join(":");
    const createdMs = parts[parts.length - 1];
    if (!address.includes("/")) return `hc:${this.remoteHost}/${address}:${createdMs}`;
    const slash = address.indexOf("/");
    const host = address.slice(0, slash);
    const rest = address.slice(slash + 1);
    if (this.remoteToLocalPeer.has(host)) {
      const mapped = this.remoteToLocalPeer.get(host);
      return mapped ? `hc:${mapped}/${rest}:${createdMs}` : `hc:${rest}:${createdMs}`;
    }
    return target;
  }

  translateSessionToRemote(target) {
    if (!this.remoteHost || !target?.startsWith("hc:")) return target;
    const parts = target.split(":");
    if (parts.length < 3) return target;
    const address = parts.slice(1, -1).join(":");
    const createdMs = parts[parts.length - 1];
    if (!address.includes("/")) {
      const selfOnRemote = this.localToRemotePeer.get(null);
      return selfOnRemote ? `hc:${selfOnRemote}/${address}:${createdMs}` : target;
    }
    const slash = address.indexOf("/");
    const host = address.slice(0, slash);
    const rest = address.slice(slash + 1);
    if (host === this.remoteHost) return `hc:${rest}:${createdMs}`;
    const mapped = this.localToRemotePeer.get(host);
    return mapped ? `hc:${mapped}/${rest}:${createdMs}` : target;
  }

  async execRoadboard(args, options = { timeout: 6000 }) {
    if (this.remoteHost) {
      return exec("/bin/sh", ["-c", REMOTE_ROADBOARD, "roadboard", ...args], { ...options, on: this.remoteHost });
    }
    try {
      const local = await exec(roadboardBin(), args, options);
      if (local.code === 0) return local;
    } catch {}
    // Fallback over Herdr Mesh when roadboard is hosted on another connected machine (e.g. Mac Home -> mac)
    const lsRes = await hc(["machine", "ls", "--json"]);
    const peers = lsRes.code === 0 ? (JSON.parse(lsRes.stdout || "{}")?.machines ?? []) : [];
    const connected = peers
      .filter(p => p?.name && p.state === "connected")
      .sort((a, b) => Number(b.name === "mac") - Number(a.name === "mac"));
    let lastRes = { code: 127, stdout: "", stderr: "roadboard not found locally or on connected peers" };
    for (const peer of connected) {
      try {
        const remote = await exec("/bin/sh", ["-c", REMOTE_ROADBOARD, "roadboard", ...args], {
          ...options,
          timeout: Math.max(options?.timeout || 6000, 8000),
          on: peer.name,
        });
        if (remote.code === 0) {
          this.remoteHost = peer.name;
          await this.refreshPeerRoutes(peer.name, peers);
          return remote;
        }
        lastRes = remote;
      } catch {}
    }
    return lastRes;
  }

  async execLark(args, options = { timeout: 14000 }) {
    if (this.larkHost) {
      return exec("/bin/sh", ["-c", REMOTE_LARK, "lark-cli", ...args], {
        ...options,
        timeout: Math.max(options?.timeout || 14000, 16000),
        on: this.larkHost,
      });
    }
    let local = null;
    try {
      local = await exec(larkBin(), args, options);
      if (local.code === 0) return local;
    } catch (err) {
      local = { code: 127, stdout: "", stderr: String(err?.message || err) };
    }
    if (this.remoteHost) {
      const remote = await exec("/bin/sh", ["-c", REMOTE_LARK, "lark-cli", ...args], {
        ...options,
        timeout: Math.max(options?.timeout || 14000, 16000),
        on: this.remoteHost,
      });
      if (remote.code === 0) {
        this.larkHost = this.remoteHost;
        return remote;
      }
      return remote;
    }
    return local;
  }

  refresh(cx, { force = false, refreshCards = false } = {}) {
    if (this.loading) {
      if (force) this.pendingRefresh = true;
      return;
    }
    this.loading = true;
    this.lastRead = Date.now();
    this.change = shared(SOURCES_KEY);
    if (force) cx.notify();
    cx.spawn(async next => {
      try {
        const linksRes = await this.execRoadboard(["links"], { timeout: 6000 });
        const showRes = await this.execRoadboard(["show"], { timeout: 6000 });
        if (linksRes.code === 0) {
          this.links = JSON.parse(linksRes.stdout || "{}");
          this.error = null;
        } else {
          this.error = linksRes.stderr?.trim() || "roadboard links failed";
        }
        if (showRes.code === 0) {
          try {
            this.tasksById = indexTasks(JSON.parse(showRes.stdout || "{}"));
          } catch {}
        }
      } catch (err) {
        this.error = String(err?.message || err || "Failed to load Feishu links");
      } finally {
        this.loading = false;
        this.scheduleAutoPrefetch(next, { force: refreshCards });
        next.notify();
        if (this.pendingRefresh) {
          this.pendingRefresh = false;
          this.refresh(next);
        }
      }
    });
  }

  knownSourceChats() {
    const out = [];
    const seen = new Set();
    for (const s of this.links?.sources ?? []) {
      const cid = parseFeishuUrl(s?.url || "").chatId;
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      const name = (s.chat || "").trim() || "飞书群聊";
      out.push({ chatId: cid, name });
    }
    return out;
  }

  knownBotChats() {
    return this.knownSourceChats()
      .filter(c => /椰子|机器人|私聊|bot/i.test(c.name))
      .map(c => ({ chatId: c.chatId, chatName: c.name === "机器人私聊" ? "椰子" : c.name }));
  }

  async resolveOriginalChatForToken(tokenMeta) {
    if (!tokenMeta?.chatTs) return null;
    // Tier 0: instant hit from permanent localStorage chat creation-time index
    const cachedHit = findChatByCreateTs(this.chatIndex, tokenMeta.chatTs);
    if (cachedHit) return cachedHit;

    // Build candidate list: known chats from roadboard links first, then active 100 chats
    const candidates = [...this.knownSourceChats()];
    const seen = new Set(candidates.map(c => c.chatId));

    if (!this.activeChatsCache || Date.now() - this.activeChatsCache.fetchedAt > 5 * 60 * 1000) {
      const r = await this.execLark(
        ["im", "+chat-list", "--types=p2p,group", "--sort", "active_time", "--as", "user", "--page-size", "100", "--format", "json"],
        { timeout: 14000 }
      );
      if (r.code === 0) {
        const chats = JSON.parse(r.stdout || "{}")?.data?.chats ?? [];
        this.activeChatsCache = {
          fetchedAt: Date.now(),
          chats: chats.filter(c => c?.chat_id).map(c => ({ chatId: c.chat_id, name: c.name || "飞书群聊" })),
        };
      }
    }
    for (const c of this.activeChatsCache?.chats ?? []) {
      if (!seen.has(c.chatId)) {
        seen.add(c.chatId);
        candidates.push(c);
      }
    }

    // Index unindexed chats in gentle batches of 4, stopping immediately on match!
    const unindexed = candidates.filter(c => !this.chatIndex.byChatId[c.chatId]);
    const wantMins = new Set([
      localMinuteKey(tokenMeta.chatTs),
      localMinuteKey(tokenMeta.chatTs + 60),
      localMinuteKey(tokenMeta.chatTs - 60),
    ]);

    for (let i = 0; i < unindexed.length; i += 4) {
      const batch = unindexed.slice(i, i + 4);
      const results = await Promise.all(batch.map(async c => {
        try {
          const r = await this.execLark(
            ["im", "+chat-messages-list", "--chat-id", c.chatId, "--as", "user",
             "--order", "asc", "--page-size", "1", "--no-reactions", "--format", "json"],
            { timeout: 10000 }
          );
          if (r.code !== 0) return null;
          const msgs = JSON.parse(r.stdout || "{}")?.data?.messages ?? [];
          const firstMin = msgs[0]?.create_time || "";
          if (firstMin) {
            this.chatIndex.byChatId[c.chatId] = { name: c.name, firstMin };
            if (wantMins.has(firstMin)) return { chatId: c.chatId, name: c.name };
          }
        } catch {}
        return null;
      }));
      saveChatIndex(this.chatIndex);
      const hit = results.find(Boolean);
      if (hit) return hit;
    }
    return null;
  }

  async resolveBotDispatchThread(token, linkTs) {
    if (!token || !linkTs) return null;
    const encodedTok = encodeURIComponent(token);
    const start = isoUtc(linkTs - 60);
    const end = isoUtc(linkTs + 600);
    for (const bc of this.knownBotChats()) {
      const probe = await this.execLark(
        ["im", "+chat-messages-list", "--chat-id", bc.chatId, "--as", "user",
         "--start", start, "--end", end, "--order", "asc", "--page-size", "20", "--no-reactions", "--format", "json"],
        { timeout: 12000 }
      );
      if (probe.code !== 0) continue;
      const pdata = JSON.parse(probe.stdout || "{}");
      const hit = (pdata?.data?.messages ?? []).find(m => {
        const c = m?.content || "";
        return m.thread_id && (c.includes(token) || c.includes(encodedTok));
      });
      if (hit?.thread_id) {
        return {
          threadId: hit.thread_id,
          chatName: bc.chatName,
          threadUrl: `https://applink.feishu.cn/client/thread/open?open_chat_id=${bc.chatId}&open_thread_id=${hit.thread_id}&openchatid=${bc.chatId}&openthreadid=${hit.thread_id}&thread_position=-1`,
        };
      }
    }
    return null;
  }

  buildItems(live) {
    const links = this.links;
    if (!links) return [];
    const sessionsByTask = links.sessions ?? {};
    const items = [];
    const sources = links.sources ?? [];

    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      if (!s?.url) continue;
      const parsed = parseFeishuUrl(s.url);
      const tokenMeta = decodeFeishuTokenMeta(parsed.token);
      const threadId = s.thread || parsed.threadId || null;
      const chatId = parsed.chatId || null;
      const sessionTargets = new Set();
      const tasks = [];

      for (const target of s.targets ?? []) {
        if (target.startsWith("hc:")) {
          sessionTargets.add(this.translateSessionFromRemote(target));
        } else {
          const info = this.tasksById.get(target) ?? { id: target, text: target, topic: "" };
          tasks.push(info);
          for (const sid of sessionsByTask[target] ?? []) {
            if (sid.startsWith("hc:")) sessionTargets.add(this.translateSessionFromRemote(sid));
          }
        }
      }

      const sessions = [...sessionTargets]
        .map(t => resolveSessionTarget(t, live))
        .filter(Boolean)
        .sort((a, b) => Number(b.online) - Number(a.online) || Number(b.focused) - Number(a.focused));

      if (sessions.length === 0) continue;

      const onlineCount = sessions.filter(x => x.online).length;
      const hasFocused = sessions.some(x => x.focused);
      const replies = Array.isArray(s.replies) ? s.replies : [];
      const cacheKey = threadId ? `thread:${threadId}` : chatId ? `chat:${chatId}:${i}` : `url:${s.url}`;
      const cached = this.msgCache.get(cacheKey);
      const effectiveChat = (s.chat || "").trim()
        || cached?.resolvedChat
        || (threadId ? "飞书话题" : chatId ? "飞书会话" : "飞书消息链接");

      items.push({
        key: `${s.url}#${i}`,
        cacheKey,
        index: i,
        url: s.url,
        threadUrl: cached?.resolvedThreadUrl || null,
        chat: effectiveChat,
        hasChatName: Boolean((s.chat || "").trim() || cached?.resolvedChat),
        sender: (s.sender || "").trim(),
        title: (s.title || "").trim(),
        excerpt: (s.excerpt || "").trim(),
        threadId,
        chatId: chatId || cached?.resolvedChatId || null,
        token: parsed.token,
        tokenMeta,
        watch: Boolean(s.watch),
        replies,
        sessions,
        tasks,
        onlineCount,
        hasFocused,
        canFetchMessages: Boolean(threadId || chatId || tokenMeta),
      });
    }

    items.sort((a, b) =>
      Number(b.hasFocused) - Number(a.hasFocused) ||
      Number(b.onlineCount > 0) - Number(a.onlineCount > 0) ||
      b.replies.length - a.replies.length ||
      b.index - a.index
    );
    return items;
  }

  scheduleAutoPrefetch(cx, { force = false } = {}) {
    if (checking() || !this.links) return;
    const live = collectLiveSessions();
    const all = this.buildItems(live);
    const candidates = all.filter(item =>
      (item.threadId || item.tokenMeta) && (item.onlineCount > 0 || this.filterMode === "all")
    );
    for (const item of candidates) {
      this.enqueueFetch(item, cx, { force });
    }
  }

  enqueueFetch(item, cx, { force = false } = {}) {
    if (!item.canFetchMessages) return;
    const prev = this.msgCache.get(item.cacheKey);
    if (prev?.loading) return;
    if (!force && prev?.messages?.length && Date.now() - (prev.fetchedAt || 0) < CACHE_TTL_MS) return;
    if (this.fetchQueue.some(q => q.item.cacheKey === item.cacheKey)) return;

    this.fetchQueue.push({ item, force });
    this.drainFetchQueue(cx);
  }

  drainFetchQueue(cx) {
    while (this.inFlight < MAX_CONCURRENT_FETCH && this.fetchQueue.length > 0) {
      const { item } = this.fetchQueue.shift();
      this.runFetch(item, cx);
    }
  }

  runFetch(item, cx) {
    const prev = this.msgCache.get(item.cacheKey);
    this.inFlight++;
    this.msgCache.set(item.cacheKey, { ...(prev || {}), loading: true, error: null });
    cx.notify();

    cx.spawn(async next => {
      try {
        // Case 1: Pure `token=` message link -> resolve the REAL ORIGINAL CHAT & ORIGINAL MESSAGES first!
        if (!item.threadId && item.token && item.tokenMeta) {
          const [origChat, botThread] = await Promise.all([
            this.resolveOriginalChatForToken(item.tokenMeta),
            this.resolveBotDispatchThread(item.token, item.tokenMeta.linkTs),
          ]);

          if (origChat?.chatId) {
            const end = isoUtc(item.tokenMeta.linkTs + 15);
            const res = await this.execLark(
              ["im", "+chat-messages-list", "--chat-id", origChat.chatId, "--as", "user",
               "--end", end, "--order", "desc", "--page-size", "8", "--no-reactions", "--format", "json"],
              { timeout: 14000 }
            );
            if (res.code === 0) {
              const rawMsgs = (JSON.parse(res.stdout || "{}")?.data?.messages ?? [])
                .filter(m => !m.deleted)
                .reverse()
                .map(m => mapRawMessage(m, item.url));
              if (rawMsgs.length > 0) {
                this.msgCache.set(item.cacheKey, {
                  loading: false,
                  error: null,
                  mode: "original-chat",
                  hasMore: false,
                  resolvedChatId: origChat.chatId,
                  resolvedChat: origChat.name,
                  resolvedThreadId: botThread?.threadId || null,
                  resolvedThreadUrl: botThread?.threadUrl || null,
                  messages: rawMsgs,
                  fetchedAt: Date.now(),
                });
                saveDiskCache(this.msgCache);
                return;
              }
            }
          }

          // Fallback to 椰子 dispatch thread ONLY if original chat wasn't found in active chats
          if (botThread?.threadId) {
            const res = await this.execLark(
              ["im", "+threads-messages-list", "--thread-id", botThread.threadId, "--as", "user",
               "--order", "asc", "--page-size", "20", "--no-reactions", "--format", "json"],
              { timeout: 14000 }
            );
            if (res.code === 0) {
              const parsed = JSON.parse(res.stdout || "{}");
              const messages = (parsed?.data?.messages ?? []).filter(m => !m.deleted).map(m => mapRawMessage(m, item.url));
              this.msgCache.set(item.cacheKey, {
                loading: false,
                error: null,
                mode: "bot-thread",
                hasMore: Boolean(parsed?.data?.has_more),
                resolvedChatId: null,
                resolvedChat: botThread.chatName,
                resolvedThreadId: botThread.threadId,
                resolvedThreadUrl: botThread.threadUrl,
                messages,
                fetchedAt: Date.now(),
              });
              saveDiskCache(this.msgCache);
              return;
            }
          }

          this.msgCache.set(item.cacheKey, {
            loading: false,
            error: null,
            mode: "original-chat",
            hasMore: false,
            resolvedChatId: origChat?.chatId || null,
            resolvedChat: origChat?.name || null,
            resolvedThreadId: botThread?.threadId || null,
            resolvedThreadUrl: botThread?.threadUrl || null,
            messages: [],
            fetchedAt: Date.now(),
          });
          return;
        }

        // Case 2: Standard Thread (`omt_...`) or Chat (`oc_...`) link
        const fetchArgs = item.threadId
          ? ["im", "+threads-messages-list", "--thread-id", item.threadId, "--as", "user", "--order", "asc", "--page-size", "20", "--no-reactions", "--format", "json"]
          : ["im", "+chat-messages-list", "--chat-id", item.chatId, "--as", "user", "--order", "desc", "--page-size", "12", "--no-reactions", "--format", "json"];

        const res = await this.execLark(fetchArgs, { timeout: 14000 });
        if (res.code !== 0) {
          const msg = res.stderr?.trim() || res.stdout?.trim() || `lark-cli exited ${res.code}`;
          this.msgCache.set(item.cacheKey, {
            loading: false,
            error: msg.slice(0, 180),
            mode: item.threadId ? "thread" : "original-chat",
            hasMore: Boolean(prev?.hasMore),
            messages: prev?.messages ?? [],
            fetchedAt: Date.now(),
          });
        } else {
          const parsed = JSON.parse(res.stdout || "{}");
          const hasMore = Boolean(parsed?.data?.has_more);
          const rawMsgs = (parsed?.data?.messages ?? []).filter(m => !m.deleted);
          let messages;
          if (item.threadId && hasMore && rawMsgs.length > 0) {
            const root = mapRawMessage(rawMsgs[0], item.url);
            const tailRes = await this.execLark(
              ["im", "+threads-messages-list", "--thread-id", item.threadId, "--as", "user", "--order", "desc", "--page-size", "12", "--no-reactions", "--format", "json"],
              { timeout: 14000 }
            );
            if (tailRes.code === 0) {
              const tailData = JSON.parse(tailRes.stdout || "{}");
              const tailMsgs = (tailData?.data?.messages ?? [])
                .filter(m => !m.deleted && m.message_id !== root.id)
                .reverse()
                .map(m => mapRawMessage(m, item.url));
              messages = [root, ...tailMsgs];
            } else {
              messages = rawMsgs.map(m => mapRawMessage(m, item.url));
            }
          } else {
            const ordered = item.threadId ? rawMsgs : [...rawMsgs].reverse();
            messages = ordered.map(m => mapRawMessage(m, item.url));
          }
          this.msgCache.set(item.cacheKey, {
            loading: false,
            error: null,
            mode: item.threadId ? "thread" : "original-chat",
            hasMore,
            messages,
            fetchedAt: Date.now(),
          });
          saveDiskCache(this.msgCache);
        }
      } catch (err) {
        this.msgCache.set(item.cacheKey, {
          loading: false,
          error: String(err?.message || err),
          mode: prev?.mode || "thread",
          hasMore: Boolean(prev?.hasMore),
          resolvedChatId: prev?.resolvedChatId || null,
          resolvedChat: prev?.resolvedChat || null,
          resolvedThreadId: prev?.resolvedThreadId || null,
          resolvedThreadUrl: prev?.resolvedThreadUrl || null,
          messages: prev?.messages ?? [],
          fetchedAt: Date.now(),
        });
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.drainFetchQueue(next);
        next.notify();
      }
    });
  }

  toggleMessages(item, cx) {
    if (this.expanded.has(item.cacheKey)) {
      this.expanded.delete(item.cacheKey);
      cx.notify();
      return;
    }
    this.expanded.add(item.cacheKey);
    this.enqueueFetch(item, cx, { force: false });
    cx.notify();
  }

  jumpTopMatch(cx) {
    const live = collectLiveSessions();
    const all = this.buildItems(live);
    const query = this.searchInput.value?.() ?? "";
    const matched = all.filter(item => matchesQuery(item, query, this.msgCache.get(item.cacheKey)));
    const target = matched.find(item => item.onlineCount > 0)?.sessions.find(s => s.online);
    if (target) {
      focusSession(target);
      this.setNotice(`Jumped to ${target.label}`, cx);
    } else if (matched.length > 0) {
      this.setNotice("Matched binding is offline", cx);
    } else {
      this.setNotice("No bound session matches", cx);
    }
  }

  pasteAndJump(cx) {
    const clip = (cx.read_from_clipboard?.() || "").trim();
    if (!clip) {
      this.setNotice("Clipboard is empty", cx);
      return;
    }
    const live = collectLiveSessions();
    const all = this.buildItems(live);
    const hits = all.filter(item => matchesUrl(item, clip));
    if (hits.length === 0) {
      this.searchInput.set_value(clip);
      this.filterMode = "all";
      this.setNotice("No bound session for this Feishu URL", cx);
      return;
    }
    const liveSessions = hits.flatMap(h => h.sessions.filter(s => s.online));
    if (liveSessions.length === 1) {
      focusSession(liveSessions[0]);
      this.setNotice(`Jumped to ${liveSessions[0].label}`, cx);
    } else {
      this.searchInput.set_value(clip);
      if (liveSessions.length === 0) this.filterMode = "all";
      this.setNotice(liveSessions.length > 1 ? `${liveSessions.length} live sessions matched` : "Bound session is offline", cx);
    }
  }

  bindClipboardToFocused(cx) {
    const focus = focused();
    const address = focus?.agent || focus?.terminal || focus?.shown;
    const term = terminals().find(t => t.address === address);
    if (!address || !term?.created_ms) {
      this.setNotice("Focus a terminal/agent session first", cx);
      return;
    }
    const url = (cx.read_from_clipboard?.() || "").trim();
    if (!url.startsWith("https://") || url.length > 4096) {
      this.setNotice("Copy a Feishu link first", cx);
      return;
    }
    const session = this.translateSessionToRemote(`hc:${address}:${term.created_ms}`);
    cx.spawn(async next => {
      try {
        const res = await this.execRoadboard(["links", JSON.stringify({ op: "save", session, sources: [{ url }] })], { timeout: 6000 });
        if (res.code !== 0) throw new Error(res.stderr || "save failed");
        setShared(SOURCES_KEY, Date.now());
        this.refresh(next, { force: true });
        notify({ title: "Feishu link bound", body: term.title || term.name || address, level: "info" });
      } catch {
        this.setNotice("Could not bind Feishu link", cx);
      }
    });
  }

  renderCard(item, t, cx) {
    const dark = isDarkTheme(t);
    const isExpanded = this.expanded.has(item.cacheKey);
    const cache = this.msgCache.get(item.cacheKey);
    const msgs = cache?.messages ?? [];
    const mode = cache?.mode || (item.threadId ? "thread" : "original-chat");

    // Determine primary preview messages & expandable extra messages by mode:
    // - "original-chat" (resolved token= link): show the 2 original messages right at linkTs so full original context is immediately visible!
    // - "thread" / "bot-thread": show root Feishu card/post (skipping "✅ 已绑定" stub if bot thread has substantive reply)
    let primaryMsgs = [];
    let extraMsgs = [];
    let latestPreview = null;

    if (mode === "original-chat" && msgs.length > 0) {
      const previewCount = Math.min(2, msgs.length);
      primaryMsgs = msgs.slice(-previewCount);
      extraMsgs = msgs.slice(0, msgs.length - previewCount);
      latestPreview = extraMsgs.length > 0 ? extraMsgs[extraMsgs.length - 1] : null;
    } else if (msgs.length > 0) {
      const isBindStub = Boolean(msgs.length > 1 && /^✅\s*已绑定/.test(msgs[0]?.parsed?.title || ""));
      primaryMsgs = [isBindStub ? msgs[1] : msgs[0]];
      extraMsgs = isBindStub ? [msgs[0], ...msgs.slice(2)] : msgs.slice(1);
      latestPreview = msgs.length > 1 ? msgs[msgs.length - 1] : null;
    }

    const fallbackText = item.excerpt && item.excerpt !== "[交互卡片]"
      ? item.excerpt
      : (item.title && item.title !== "[交互卡片]" && item.title !== "派发话题" ? item.title : "");
    const fallbackParsed = fallbackText ? parseFeishuMessage(fallbackText, "text") : null;

    const cardShellBg = item.hasFocused
      ? (dark ? t.selected : "#EDF4FF")
      : (dark ? t.raised : "#F5F6F8");

    return v_flex()
      .id(`lark-card-${item.index}`)
      .mx(8).mb(9).p(8).gap(7).rounded(10)
      .bg(cardShellBg)
      .border_1().border_color(item.hasFocused ? t.accent : t.border)
      // Top Meta Bar
      .child(h_flex().items_center().gap(5).min_w(0)
        .child(image("custom-icons/lark.svg").w(14).h(12).flex_none())
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().text_color(t.foreground).child(item.chat))
        .when(Boolean(item.threadId), el => el.child(
          div().px(4).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
            .text_size(9).text_color(t.muted).flex_none().child("话题")
        ))
        .when(!item.threadId && mode === "original-chat" && primaryMsgs.length > 0, el => el.child(
          div().px(4).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
            .text_size(9).text_color(t.muted).flex_none().child("原群")
        ))
        .when(item.hasFocused, el => el.child(
          div().px(5).py(1).rounded(4).bg(t.accent + "24")
            .text_size(9).font_semibold().text_color(t.accent).flex_none().child("当前")
        ))
        .when(Boolean(item.threadUrl), el => el.child(
          div().id(`lark-open-thread-${item.index}`).px(4).py(1).rounded(4).cursor_pointer().flex_none()
            .text_size(10).text_color(t.muted).hover(st => st.bg(t.hover).text_color(t.foreground))
            .tooltip("打开椰子派发话题")
            .on_click((_e, next) => next.open_url(item.threadUrl))
            .child("椰子↗")
        ))
        .child(div().id(`lark-open-${item.index}`).px(5).py(1).rounded(4).cursor_pointer().flex_none()
          .text_size(10).text_color(t.muted).hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip("在飞书中打开原始消息")
          .on_click((_e, next) => next.open_url(item.url))
          .child(item.threadUrl ? "原消息↗" : "飞书↗"))
        .child(div().id(`lark-copy-${item.index}`).px(4).py(1).rounded(4).cursor_pointer().flex_none()
          .text_size(10).text_color(t.dim).hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip("Copy Feishu URL")
          .on_click((_e, next) => {
            next.write_to_clipboard(item.url);
            this.setNotice("Copied Feishu URL", next);
          })
          .child("复制")))

      // Expanded earlier original-chat messages (chronologically ABOVE the latest 2 original messages)
      .when(isExpanded && mode === "original-chat" && extraMsgs.length > 0, el => el.child(
        v_flex().gap(5).pl(8).border_l_2().border_color(t.accent + "55").min_w(0)
          .child(h_flex().items_center().justify_between()
            .child(div().text_size(10).font_semibold().text_color(t.muted).child(`更早 ${extraMsgs.length} 条原群上下文`))
            .child(div().id(`lark-reload-orig-${item.index}`).px(5).py(1).rounded(4).cursor_pointer()
              .text_size(10).text_color(t.accent).hover(st => st.bg(t.hover))
              .on_click((_e, next) => this.enqueueFetch(item, next, { force: true }))
              .child(cache?.loading ? "刷新中…" : "刷新")))
          .children(extraMsgs.map((m, mi) =>
            renderFeishuNativeBlock(
              m.parsed,
              { sender: m.sender, time: m.time, compact: false, idPrefix: `orig-pre-${item.index}-${mi}` },
              t, cx
            )
          ))
      ))

      // Primary Native Feishu Card(s) / Original Message Bubble(s)
      .when(primaryMsgs.length > 0, el => el.child(
        v_flex().gap(5).min_w(0).children(primaryMsgs.map((m, mi) =>
          renderFeishuNativeBlock(
            m.parsed,
            {
              sender: m.sender,
              time: m.time,
              compact: !isExpanded,
              idPrefix: `root-${item.index}-${mi}`,
              onHeaderClick: (_e, next) => this.toggleMessages(item, next),
            },
            t, cx
          )
        ))
      ))
      .when(primaryMsgs.length === 0 && Boolean(cache?.loading), el => el.child(
        h_flex().p(9).gap(6).rounded(8).items_center().bg(dark ? t.background : "#ffffff").border_1().border_color(t.border)
          .child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.accent).spin(900))
          .child(div().text_size(11).text_color(t.muted)
            .child(item.token ? "正在定位原群并拉取原始消息…" : "正在加载飞书卡片内容…"))
      ))
      .when(primaryMsgs.length === 0 && !cache?.loading && Boolean(fallbackParsed), el => el.child(
        renderFeishuNativeBlock(
          fallbackParsed,
          { sender: item.sender || item.chat, time: "", compact: true, idPrefix: `fb-${item.index}` },
          t, cx
        )
      ))
      .when(primaryMsgs.length === 0 && !cache?.loading && !fallbackParsed, el => el.child(
        v_flex().p(8).gap(3).rounded(8).bg(dark ? t.background : "#ffffff").border_1().border_color(t.border)
          .child(div().text_size(11).font_medium().text_color(t.muted).child("未在最近 100 个活跃群聊中找到该链接对应原群"))
          .child(div().text_size(10).text_color(t.dim).truncate().child(item.url))
      ))

      // Reply / Context Toggle Strip
      .when(item.canFetchMessages && (extraMsgs.length > 0 || !item.threadId || Boolean(cache?.error)), el => el.child(
        h_flex()
          .id(`lark-replies-bar-${item.index}`)
          .px(8).py(5).gap(6).rounded(6).items_center().cursor_pointer().min_w(0)
          .bg(isExpanded ? t.selected : (dark ? t.background : "#ffffff"))
          .border_1().border_color(isExpanded ? t.accent : t.border)
          .hover(st => st.bg(t.hover))
          .on_click((_e, next) => this.toggleMessages(item, next))
          .child(div().text_size(10.5).font_semibold().text_color(t.accent).flex_none()
            .child(mode === "original-chat"
              ? (extraMsgs.length > 0 ? `更早 ${extraMsgs.length} 条原群消息` : "查看原群消息")
              : `${cache?.hasMore ? "20+" : extraMsgs.length} 条回复`))
          .when(Boolean(latestPreview), row => row.child(
            div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted)
              .child(`${latestPreview.sender}: ${latestPreview.parsed?.oneLine || ""}`)
          ))
          .when(!latestPreview, row => row.child(div().flex_1()))
          .when(Boolean(latestPreview?.time), row => row.child(
            div().text_size(9.5).text_color(t.dim).flex_none().child(shortTime(latestPreview.time))
          ))
          .child(div().text_size(10).text_color(t.dim).flex_none().child(isExpanded ? "收起 ▴" : "展开 ▾"))
      ))

      // Expanded Thread Replies (for thread / bot-thread modes)
      .when(isExpanded && mode !== "original-chat", el => el.child(
        v_flex().pt(2).gap(6).min_w(0)
          .child(h_flex().items_center().justify_between().px(2)
            .child(div().text_size(10).font_semibold().text_color(t.muted)
              .child(cache?.hasMore ? "最新 12 条回复" : "话题回复记录"))
            .child(div().id(`lark-reload-msg-${item.index}`).px(5).py(1).rounded(4).cursor_pointer()
              .text_size(10).text_color(t.accent).hover(st => st.bg(t.hover))
              .on_click((_e, next) => this.enqueueFetch(item, next, { force: true }))
              .child(cache?.loading ? "刷新中…" : "刷新")))
          .when(Boolean(cache?.error), box => box.child(
            div().p(6).rounded(6).bg(t.blocked + "18").text_size(10.5).text_color(t.blocked).child(cache.error)
          ))
          .when(Boolean(cache?.hasMore), box => box.child(
            div().px(6).py(3).rounded(5).bg(t.hover).text_size(10).text_color(t.dim)
              .child("… 已省略较早回复，点右上「飞书↗」查看完整话题")
          ))
          .when(extraMsgs.length > 0, box => box.child(
            v_flex().gap(5).pl(8).border_l_2().border_color(t.accent + "55").min_w(0)
              .children(extraMsgs.map((m, mi) =>
                renderFeishuNativeBlock(
                  m.parsed,
                  { sender: m.sender, time: m.time, compact: false, idPrefix: `rep-${item.index}-${mi}` },
                  t, cx
                )
              ))
          ))
          .when(!cache?.loading && !cache?.error && extraMsgs.length === 0, box => box.child(
            div().px(4).py(3).text_size(10.5).text_color(t.dim).child("暂无更多回复")
          ))
      ))

      // Bound Herdr Sessions (1-click jump bar!)
      .child(v_flex().gap(4).min_w(0)
        .children(item.sessions.map((s, si) =>
          h_flex()
            .id(`lark-jump-${item.index}-${si}`)
            .h(28).px(8).gap(6).rounded(7).items_center().min_w(0)
            .bg(s.focused ? t.accent + "22" : (dark ? t.background : "#ffffff"))
            .border_1().border_color(s.focused ? t.accent : t.border)
            .when(s.online, row => row.cursor_pointer().hover(st => st.bg(t.hover).border_color(t.accent))
              .on_click(() => focusSession(s)))
            .when(!s.online, row => row.opacity(0.6))
            .tooltip(s.online ? `点击跳转到 Session: ${s.label} (${s.machineTag})` : `已离线 Session: ${s.address}`)
            .child(statusDot(t, s.status))
            .child(div().px(4).py(0.5).rounded(4).bg(t.hover).text_size(9.5).font_medium().text_color(t.muted).flex_none()
              .child(shortMachine(s.machineTag)))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium()
              .text_color(s.online ? t.foreground : t.dim)
              .child(s.label))
            .child(div().text_size(10).flex_none()
              .text_color(s.status === "blocked" ? t.blocked : s.status === "working" ? t.working : s.status === "done" ? t.done : t.dim)
              .child(s.online ? statusText(s.status) : "offline"))
            .when(s.online, row => row.child(
              div().text_size(10.5).text_color(t.accent).flex_none().child("→")
            ))
        )))

      // Bound Roadboard Tasks (if any)
      .when(item.tasks.length > 0, el => el.child(
        h_flex().gap(4).flex_wrap().items_center()
          .children(item.tasks.map((task, ti) =>
            h_flex().id(`lark-task-${item.index}-${ti}`).h(20).px(6).gap(4).rounded(5).items_center()
              .bg(dark ? t.background : "#ffffff").border_1().border_color(t.border).cursor_pointer()
              .hover(st => st.bg(t.hover).border_color(t.accent))
              .on_click(() => openOverlay({ mod: "roadboard", kind: "dialog", width: 0.9, height: 0.9, props: { issue: task.id } }))
              .child(svg("custom-icons/list-checks.svg").size(10).flex_none().text_color(t.muted))
              .child(div().text_size(10).font_medium().text_color(t.muted).max_w(220).truncate().child(`${task.id} · ${task.text}`))
          ))
      ));
  }

  render(cx) {
    const t = theme();
    const live = collectLiveSessions();
    const allItems = this.buildItems(live);
    const liveItems = allItems.filter(item => item.onlineCount > 0);
    const query = this.searchInput.value?.() ?? "";

    const base = (query.trim() || this.filterMode === "all") ? allItems : liveItems;
    const shown = base.filter(item => matchesQuery(item, query, this.msgCache.get(item.cacheKey)));

    const groups = [];
    if (this.groupByChat) {
      const byChat = new Map();
      for (const item of shown) {
        const key = item.chat;
        if (!byChat.has(key)) byChat.set(key, { chat: key, items: [], online: 0, hasFocused: false });
        const g = byChat.get(key);
        g.items.push(item);
        g.online += item.onlineCount;
        if (item.hasFocused) g.hasFocused = true;
      }
      groups.push(...byChat.values());
    }

    const pill = (id, label, active, onClick) =>
      h_flex().id(id).h(22).px(8).rounded(6).items_center().cursor_pointer().flex_none()
        .bg(active ? t.selected : t.background)
        .border_1().border_color(active ? t.accent : t.border)
        .text_size(11).font_medium().text_color(active ? t.accent : t.muted)
        .hover(st => st.bg(t.hover))
        .on_click(onClick)
        .child(label);

    return v_flex().id("lark-panel-root").size_full().min_w(0).bg(t.background).text_color(t.foreground)
      // Header
      .child(h_flex().h(36).px(10).gap(7).flex_none().items_center().border_b_1().border_color(t.border)
        .child(image("custom-icons/lark.svg").w(16).h(13).flex_none())
        .child(div().text_size(12.5).font_semibold().flex_none().child("Lark → Sessions"))
        .child(div().px(5).py(1).rounded(5).bg(t.raised).text_size(10.5).text_color(t.muted).flex_none()
          .child(`${liveItems.length}/${allItems.length}`))
        .when(Boolean(this.remoteHost), el => el.child(
          div().px(5).py(1).rounded(5).bg(t.raised).text_size(9.5).text_color(t.dim).flex_none()
            .tooltip(`Synced via Herdr Mesh peer: ${this.remoteHost}`)
            .child(`via ${shortMachine(this.remoteHost)}`)
        ))
        .child(div().flex_1())
        .child(h_flex().id("lark-paste-jump").h(24).px(7).gap(4).rounded(6).items_center().cursor_pointer().flex_none()
          .bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(t.foreground)
          .hover(st => st.bg(t.hover).border_color(t.accent))
          .tooltip("Read Feishu URL from clipboard and jump to its bound session")
          .on_click((_e, next) => this.pasteAndJump(next))
          .child("Paste URL"))
        .child(div().id("lark-refresh").size(24).rounded(6).flex().items_center().justify_center().cursor_pointer().flex_none()
          .text_color(t.muted).hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip("Refresh links and re-fetch Feishu cards")
          .on_click((_e, next) => this.refresh(next, { force: true, refreshCards: true }))
          .child(svg("mods/workspace-chrome/spinner.svg").size(12).when(this.loading || this.inFlight > 0, el => el.spin(900))))
        .child(div().id("lark-close").size(24).rounded(6).flex().items_center().justify_center().cursor_pointer().flex_none()
          .text_color(t.muted).hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip("Close panel")
          .on_click(() => run("layout.hide", { id: "panel" }))
          .child(svg("mods/pane/close.svg").size(12))))
      // Search & Filter bar
      .child(v_flex().px(8).py(7).gap(6).flex_none().border_b_1().border_color(t.border)
        .child(h_flex().h(28).px(8).gap(6).rounded(6).items_center().bg(t.raised)
          .border_1().border_color(this.searchFocused ? t.accent : t.border)
          .child(Input.new(this.searchInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground))
          .when(Boolean(query), el => el.child(
            div().id("lark-search-clear").size(18).rounded(4).flex().items_center().justify_center().cursor_pointer()
              .text_color(t.dim).hover(st => st.bg(t.hover).text_color(t.foreground))
              .on_click((_e, next) => { this.searchInput.set_value(""); next.notify(); })
              .child(svg("mods/pane/close.svg").size(10))
          )))
        .child(h_flex().items_center().gap(5)
          .child(pill("lark-filter-live", `Live (${liveItems.length})`, this.filterMode === "live", (_e, next) => {
            this.filterMode = "live";
            next.notify();
          }))
          .child(pill("lark-filter-all", `All (${allItems.length})`, this.filterMode === "all", (_e, next) => {
            this.filterMode = "all";
            this.scheduleAutoPrefetch(next);
            next.notify();
          }))
          .child(div().flex_1())
          .child(pill("lark-group-toggle", this.groupByChat ? "By Chat" : "Flat", this.groupByChat, (_e, next) => {
            this.groupByChat = !this.groupByChat;
            next.notify();
          }))))
      // Transient notice banner
      .when(Boolean(this.notice), el => el.child(
        div().px(10).py(5).bg(t.accent + "1e").border_b_1().border_color(t.accent + "44")
          .text_size(11).text_color(t.accent).flex_none().child(this.notice)
      ))
      // Error banner
      .when(Boolean(this.error), el => el.child(
        div().m(8).p(8).rounded(6).bg(t.blocked + "1a").text_size(11).text_color(t.blocked).child(this.error)
      ))
      // Scrollable body
      .child(v_flex().id("lark-panel-scroll").flex_1().min_h(0).pt(7).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .when(shown.length === 0, el => el.child(
          v_flex().p(20).gap(6).items_center()
            .child(div().text_size(12).font_medium().text_color(t.muted)
              .child(this.loading ? "正在加载绑定的飞书对话…" : query ? "没有匹配的飞书绑定" : "当前没有在线 Session 绑定飞书"))
            .when(!this.loading && !query && allItems.length > 0 && this.filterMode === "live", box => box.child(
              div().id("lark-show-all-empty").px(9).py(4).rounded(6).bg(t.raised).border_1().border_color(t.border)
                .cursor_pointer().text_size(11).text_color(t.accent).hover(st => st.bg(t.hover))
                .on_click((_e, next) => {
                  this.filterMode = "all";
                  this.scheduleAutoPrefetch(next);
                  next.notify();
                })
                .child(`查看全部 ${allItems.length} 条历史绑定`)
            ))
        ))
        .when(shown.length > 0 && !this.groupByChat, el => el.children(
          shown.map(item => this.renderCard(item, t, cx))
        ))
        .when(shown.length > 0 && this.groupByChat, el => el.children(
          groups.map((g, gi) => {
            const folded = this.foldedChats.has(g.chat);
            return v_flex().id(`lark-grp-${gi}`).mb(4)
              .child(h_flex().id(`lark-grp-hdr-${gi}`).h(26).px(10).gap(6).items_center().cursor_pointer()
                .hover(st => st.bg(t.hover))
                .on_click((_e, next) => {
                  if (this.foldedChats.has(g.chat)) this.foldedChats.delete(g.chat);
                  else this.foldedChats.add(g.chat);
                  next.notify();
                })
                .child(div().text_size(10).text_color(t.dim).w(10).child(folded ? "▸" : "▾"))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold()
                  .text_color(g.hasFocused ? t.accent : t.muted).child(g.chat))
                .child(div().text_size(10).text_color(t.dim).flex_none()
                  .child(`${g.items.length}`)))
              .when(!folded, box => box.children(g.items.map(item => this.renderCard(item, t, cx))));
          })
        )))
      // Footer
      .child(h_flex().h(30).px(10).gap(6).flex_none().items_center().border_t_1().border_color(t.border).bg(t.chrome)
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim)
          .child("点 Session 跳转 · 点蓝色链接直达"))
        .child(h_flex().id("lark-bind-current").h(22).px(7).rounded(5).items_center().cursor_pointer().flex_none()
          .bg(t.background).border_1().border_color(t.border).text_size(10.5).text_color(t.muted)
          .hover(st => st.bg(t.hover).text_color(t.foreground))
          .tooltip("Bind Feishu URL from clipboard to the currently focused session")
          .on_click((_e, next) => this.bindClipboardToFocused(next))
          .child("+ Bind Here")));
  }
}
