// Feishu / Lark native card & message parser and GPUI renderer.
// Turns `lark-cli` decoded `<card title="...">` and `post`/`text` payloads into
// authentic Feishu-style cards with semantic colored headers, structured Key-Value rows,
// clickable blue hyperlinks, @mention chips, and avatar message bubbles.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";

const AVATAR_COLORS = [
  "#3370FF", "#00B6B6", "#34C724", "#FF8800", "#7F3BF5", "#F54A45", "#0B9ED9", "#D83931",
];

export function isDarkTheme(t) {
  const hex = (t?.background || "").replace("#", "");
  if (hex.length < 6) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
}

function avatarColor(name) {
  let hash = 0;
  const s = name || "L";
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function avatarInitial(name) {
  const clean = (name || "?").trim();
  if (!clean) return "?";
  // Prefer last char for 2-3 char Chinese names (like Feishu!), first char otherwise
  if (/^[一-鿿]{2,3}$/.test(clean)) return clean.slice(-1);
  return [...clean][0].toUpperCase();
}

export function shortTime(raw) {
  if (!raw) return "";
  // "2026-12-22 12:57" -> "12-22 12:57"
  const m = String(raw).match(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2})/);
  return m ? m[1] : String(raw);
}

function detectCardTone(title, body) {
  const hay = `${title || ""} ${body || ""}`;
  if (/失败|报错|异常|告警|错误|❌|crash|failed|error|oom|panic/i.test(title || "")) return "red";
  if (/✅|成功|已绑定|完成|通过|passed|done|merged/i.test(title || "")) return "green";
  if (/⏱|仍在|运行中|超时|等待|⚠️|warning|running|pending|blocking/i.test(title || "")) return "orange";
  if (/失败|报错|异常/i.test(hay.slice(0, 120))) return "red";
  return "blue";
}

function tonePalette(tone, dark) {
  if (dark) {
    switch (tone) {
      case "red":    return { headerBg: "#F54A452B", border: "#F54A4555", title: "#FF857D", sub: "#FFB4AE", accent: "#F54A45", link: "#6EA8FF" };
      case "green":  return { headerBg: "#2EA1212B", border: "#2EA12155", title: "#6BE063", sub: "#A3ECA0", accent: "#34C724", link: "#6EA8FF" };
      case "orange": return { headerBg: "#FF88002B", border: "#FF880055", title: "#FFB347", sub: "#FFD28F", accent: "#FF8800", link: "#6EA8FF" };
      default:       return { headerBg: "#3370FF2B", border: "#3370FF55", title: "#75A3FF", sub: "#ADC8FF", accent: "#3370FF", link: "#6EA8FF" };
    }
  }
  switch (tone) {
    case "red":    return { headerBg: "#FDECEE", border: "#F7C5C3", title: "#C92A2A", sub: "#A83B38", accent: "#F54A45", link: "#245BDB" };
    case "green":  return { headerBg: "#E8F8EB", border: "#B7E4C0", title: "#1B7A2F", sub: "#367844", accent: "#2EA121", link: "#245BDB" };
    case "orange": return { headerBg: "#FFF3E0", border: "#FAD29C", title: "#B85D00", sub: "#9A6326", accent: "#FF8800", link: "#245BDB" };
    default:       return { headerBg: "#EBF2FF", border: "#C4D7FF", title: "#1F54C9", sub: "#4A6DB3", accent: "#3370FF", link: "#245BDB" };
  }
}

function extractLinksAndClean(text) {
  const links = [];
  let s = String(text || "");
  // Extract markdown links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    const cleanLabel = label.trim();
    const isUrlLabel = /^https?:\/\//i.test(cleanLabel);
    const shortLabel = isUrlLabel ? shortenUrl(cleanLabel) : (cleanLabel.length > 48 ? `${cleanLabel.slice(0, 47)}…` : cleanLabel);
    links.push({ label: shortLabel, url });
    return isUrlLabel ? "" : "";
  });
  // Extract bare URLs left over
  s = s.replace(/https?:\/\/[^\s<>()]+/g, url => {
    links.push({ label: shortenUrl(url), url });
    return "";
  });
  // Strip raw inline backticks while preserving content
  s = s.replace(/`([^`]+)`/g, "$1");
  // Clean remaining markdown bold
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  return { text: s.replace(/\s+/g, " ").trim(), links };
}

function shortenUrl(url) {
  try {
    const clean = url.replace(/^https?:\/\//, "");
    const [host, ...rest] = clean.split("/");
    const tail = rest.filter(Boolean).slice(-2).join("/");
    const label = tail ? `${host.split(".")[0]}/${tail}` : host;
    return label.length > 40 ? `${label.slice(0, 39)}…` : label;
  } catch {
    return url.slice(0, 36);
  }
}

export function parseFeishuMessage(rawContent, msgType = "text") {
  const raw = String(rawContent || "").trim();
  const cardMatch = raw.match(/^<card\b([^>]*)>([\s\S]*?)<\/card>\s*$/i);

  if (cardMatch || msgType === "interactive") {
    const attrs = cardMatch?.[1] || "";
    const inner = (cardMatch?.[2] ?? raw).trim();
    const attrVal = name => {
      const m = attrs.match(new RegExp(`${name}="([^"]*)"`, "i"));
      return m ? m[1].trim() : "";
    };
    const rawTitle = attrVal("title");
    const subtitle = attrVal("subtitle") || "";

    const fields = [];
    const notes = [];
    const quotes = [];
    const badges = [];
    const mentions = [];
    const buttons = [];

    for (const rawLine of inner.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line) continue;

      // Collect @Name(ou_xxx) mentions
      line = line.replace(/@([^(\s]+)\(ou_[a-zA-Z0-9]+\)/g, (_m, name) => {
        if (!mentions.includes(name)) mentions.push(name);
        return "";
      }).trim();
      if (!line) continue;

      // Card action button row: "[📋 查看终端画面] [⏹ 打断执行]"
      if (/^(?:\[[^\]()]+\]\s*)+$/.test(line) && !line.includes("](")) {
        for (const m of line.matchAll(/\[([^\]]+)\]/g)) {
          buttons.push(m[1].trim());
        }
        continue;
      }

      // Single pill badge line: "「Running」"
      const badgeMatch = line.match(/^「([^」]+)」$/);
      if (badgeMatch) {
        badges.push(badgeMatch[1].trim());
        continue;
      }

      // Key-Value line: "**用例**：【CN】..." or "**模型**: [name](url)"
      const kvMatch = line.match(/^\*\*([^*]{1,28})\*\*\s*[：:]\s*(.+)$/);
      if (kvMatch) {
        const key = kvMatch[1].trim();
        const { text, links } = extractLinksAndClean(kvMatch[2]);
        fields.push({ key, text, links });
        continue;
      }

      // Quote line or inline "> quote"
      if (line.startsWith(">")) {
        const { text, links } = extractLinksAndClean(line.replace(/^>+\s*/, ""));
        if (text || links.length) quotes.push({ text, links });
        continue;
      }

      // Regular paragraph line (may contain embedded "> quote" or inline "### Heading")
      const splitQuote = line.split(/\s*>\s+/);
      for (const seg of splitQuote[0].split(/(?=###\s+)/)) {
        const cleaned = seg.replace(/^#{1,4}\s+/, "").trim();
        const { text, links } = extractLinksAndClean(cleaned);
        if (text || links.length) notes.push({ text, links, heading: /^#{1,4}\s+/.test(seg) });
      }
      for (let qi = 1; qi < splitQuote.length; qi++) {
        const q = extractLinksAndClean(splitQuote[qi]);
        if (q.text || q.links.length) quotes.push(q);
      }
    }

    const title = rawTitle
      || (fields[0] ? `${fields[0].key}：${fields[0].text || fields[0].links[0]?.label || ""}` : "")
      || notes[0]?.text?.slice(0, 48)
      || badges[0]
      || "飞书交互卡片";

    const searchText = [
      title, subtitle, ...badges, ...mentions, ...buttons,
      ...fields.flatMap(f => [f.key, f.text, ...f.links.map(l => l.label)]),
      ...notes.map(n => n.text),
      ...quotes.map(q => q.text),
    ].filter(Boolean).join(" ");

    const oneLineCandidate = rawTitle
      ? (fields[0] ? `${rawTitle} · ${fields[0].text || fields[0].links[0]?.label || ""}` : rawTitle)
      : (notes[0]?.text || (fields[0] ? `${fields[0].key}: ${fields[0].text}` : title));

    return {
      kind: "card",
      title,
      subtitle,
      tone: detectCardTone(title, inner),
      badges,
      fields,
      notes,
      quotes,
      mentions,
      buttons,
      searchText,
      oneLine: oneLineCandidate.length > 90 ? `${oneLineCandidate.slice(0, 89)}…` : oneLineCandidate,
    };
  }

  // Regular text / post message
  const mentions = [];
  const links = [];
  const lines = [];
  let imageCount = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;

    // Count & strip ![Image](img_...) markers
    line = line.replace(/!\[[^\]]*\]\([^)]+\)/g, () => {
      imageCount++;
      return "";
    });
    // Strip [图片 N]
    line = line.replace(/\[图片(?:\s*\d+)?\]/g, () => {
      imageCount++;
      return "";
    });
    // Extract @Name(ou_xxx) or leading @Name
    line = line.replace(/@([^(\s]+)\(ou_[a-zA-Z0-9]+\)/g, (_m, name) => {
      if (!mentions.includes(name)) mentions.push(name);
      return `@${name}`;
    });
    // Extract markdown links & raw URLs
    const extracted = extractLinksAndClean(line);
    for (const lk of extracted.links) {
      if (!links.some(x => x.url === lk.url)) links.push(lk);
    }
    const clean = extracted.text.replace(/@_user_\d+/g, "").replace(/\s+/g, " ").trim();
    if (clean) lines.push(clean);
  }

  const oneLine = lines.join(" ").trim() || (imageCount ? `[${imageCount} 张图片]` : links[0]?.label || raw.slice(0, 80));
  const searchText = [...lines, ...mentions, ...links.map(l => `${l.label} ${l.url}`)].join(" ");

  return {
    kind: "message",
    lines,
    links,
    mentions,
    imageCount,
    searchText,
    oneLine: oneLine.length > 90 ? `${oneLine.slice(0, 89)}…` : oneLine,
  };
}

function renderLinkChip(lk, palette, t, cx, id) {
  return h_flex()
    .id(id)
    .px(6).py(2).gap(3).rounded(4).items_center().cursor_pointer()
    .bg(palette.link + "14").border_1().border_color(palette.link + "38")
    .hover(st => st.bg(palette.link + "26"))
    .tooltip(lk.url)
    .on_click((e, next) => {
      e?.stop_propagation?.();
      next.open_url(lk.url);
    })
    .child(div().text_size(10).text_color(palette.link).flex_none().child("↗"))
    .child(div().text_size(10.5).font_medium().text_color(palette.link).max_w(220).truncate().child(lk.label));
}

export function renderFeishuNativeBlock(parsed, { sender, time, compact = false, idPrefix = "fc", onHeaderClick = null }, t, cx) {
  const dark = isDarkTheme(t);
  const cardBg = dark ? t.background : "#ffffff";

  if (parsed.kind === "card") {
    const p = tonePalette(parsed.tone, dark);
    const maxFields = compact ? 5 : parsed.fields.length;
    const shownFields = parsed.fields.slice(0, maxFields);
    const hiddenFieldCount = Math.max(0, parsed.fields.length - shownFields.length);

    return v_flex()
      .id(`${idPrefix}-card`)
      .rounded(8).overflow_hidden()
      .bg(cardBg)
      .border_1().border_color(p.border)
      // Feishu Native Tinted Header Banner (click to expand/collapse!)
      .child(v_flex().id(`${idPrefix}-hdr`).px(10).py(7).gap(2).bg(p.headerBg).border_b_1().border_color(p.border)
        .when(Boolean(onHeaderClick), el => el.cursor_pointer().on_click(onHeaderClick))
        .child(h_flex().items_center().gap(6).min_w(0)
          .child(div().w(3).h(13).rounded(2).bg(p.accent).flex_none())
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(p.title).child(parsed.title))
          .when(Boolean(time), row => row.child(
            div().text_size(9.5).text_color(p.sub).flex_none().child(shortTime(time))
          )))
        .when(Boolean(parsed.subtitle), row => row.child(
          div().pl(9).text_size(10.5).text_color(p.sub).truncate().child(parsed.subtitle)
        )))
      // Feishu Card Body
      .child(v_flex().px(10).py(8).gap(5).min_w(0)
        // Optional top status badges (e.g., Running)
        .when(parsed.badges.length > 0, box => box.child(
          h_flex().gap(4).flex_wrap().children(parsed.badges.map((b, bi) =>
            div().id(`${idPrefix}-b-${bi}`).px(6).py(1).rounded(4).bg(p.headerBg)
              .text_size(10).font_medium().text_color(p.title).child(b)
          ))
        ))
        // Structured Key: Value rows (authentic Feishu card style)
        .when(shownFields.length > 0, box => box.child(
          v_flex().gap(4).min_w(0).children(shownFields.map((f, fi) =>
            v_flex().id(`${idPrefix}-kv-${fi}`).gap(2).min_w(0)
              .child(h_flex().items_start().gap(5).min_w(0)
                .child(div().text_size(10.5).font_semibold().text_color(t.muted).flex_none().child(`${f.key}：`))
                .when(Boolean(f.text), row => row.child(
                  div().flex_1().min_w(0).text_size(11).text_color(t.foreground).child(f.text)
                )))
              .when(f.links.length > 0, row => row.child(
                h_flex().gap(4).flex_wrap().pl(2)
                  .children(f.links.map((lk, li) => renderLinkChip(lk, p, t, cx, `${idPrefix}-kvl-${fi}-${li}`)))
              ))
          ))
        ))
        .when(hiddenFieldCount > 0, box => box.child(
          div().text_size(10).text_color(t.dim).child(`+${hiddenFieldCount} 项字段，展开话题查看全部`)
        ))
        // Body paragraphs
        .when(parsed.notes.length > 0, box => box.child(
          v_flex().gap(3).min_w(0).children(parsed.notes.slice(0, compact ? 3 : 10).map((n, ni) =>
            v_flex().id(`${idPrefix}-n-${ni}`).gap(3).min_w(0)
              .when(Boolean(n.text), row => row.child(
                div().text_size(n.heading ? 11.5 : 11)
                  .when(Boolean(n.heading), el => el.font_semibold())
                  .text_color(t.foreground)
                  .child(compact && n.text.length > 160 ? `${n.text.slice(0, 159)}…` : n.text)
              ))
              .when(n.links.length > 0, row => row.child(
                h_flex().gap(4).flex_wrap().children(n.links.map((lk, li) => renderLinkChip(lk, p, t, cx, `${idPrefix}-nl-${ni}-${li}`)))
              ))
          ))
        ))
        // Quote / note callout
        .when(parsed.quotes.length > 0, box => box.child(
          v_flex().gap(3).pl(7).border_l_2().border_color(p.border)
            .children(parsed.quotes.slice(0, compact ? 1 : 4).map((q, qi) =>
              div().id(`${idPrefix}-q-${qi}`).text_size(10.5).text_color(t.muted).child(q.text)
            ))
        ))
        // @Mentions row
        .when(parsed.mentions.length > 0, box => box.child(
          h_flex().gap(4).flex_wrap().pt(1).children(parsed.mentions.map((name, mi) =>
            div().id(`${idPrefix}-at-${mi}`).px(5).py(1).rounded(4).bg(p.link + "16")
              .text_size(10).font_medium().text_color(p.link).child(`@${name}`)
          ))
        ))
        // Card action button preview strip
        .when(parsed.buttons.length > 0 && !compact, box => box.child(
          h_flex().gap(5).flex_wrap().pt(3).border_t_1().border_color(t.border)
            .children(parsed.buttons.map((b, bi) =>
              div().id(`${idPrefix}-btn-${bi}`).px(7).py(2).rounded(5)
                .bg(t.raised).border_1().border_color(t.border)
                .text_size(10).text_color(t.muted).child(b)
            ))
        ))
        // Subtle bot/sender attribution footer
        .when(Boolean(sender), box => box.child(
          h_flex().items_center().gap(4).pt(2)
            .child(div().size(14).rounded_full().bg(avatarColor(sender)).flex().items_center().justify_center()
              .text_size(8.5).font_semibold().text_color("#ffffff").child(avatarInitial(sender)))
            .child(div().text_size(10).text_color(t.dim).truncate().child(sender))
        )));
  }

  // Native Feishu Avatar + Message Bubble
  const p = tonePalette("blue", dark);
  const shownLines = compact ? parsed.lines.slice(0, 4) : parsed.lines;
  const senderLabel = sender || "飞书消息";

  return v_flex()
    .id(`${idPrefix}-msg`)
    .p(9).gap(5).rounded(8)
    .bg(cardBg)
    .border_1().border_color(t.border)
    // Sender Avatar + Name + Time
    .child(h_flex().items_center().gap(6).min_w(0)
      .child(div().size(20).rounded_full().bg(avatarColor(senderLabel)).flex().items_center().justify_center().flex_none()
        .text_size(10).font_semibold().text_color("#ffffff").child(avatarInitial(senderLabel)))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().text_color(t.foreground).child(senderLabel))
      .when(Boolean(time), row => row.child(
        div().text_size(9.5).text_color(t.dim).flex_none().child(shortTime(time))
      )))
    // Message body lines
    .when(shownLines.length > 0, box => box.child(
      v_flex().gap(3).pl(26).min_w(0).children(shownLines.map((ln, li) =>
        div().id(`${idPrefix}-ln-${li}`).text_size(11.5).text_color(t.foreground)
          .child(compact && ln.length > 180 ? `${ln.slice(0, 179)}…` : ln)
      ))
    ))
    // Image badge if post included images
    .when(parsed.imageCount > 0, box => box.child(
      h_flex().pl(26).child(
        div().px(6).py(2).rounded(4).bg(t.hover).text_size(10).text_color(t.muted)
          .child(`🖼 ${parsed.imageCount} 张图片`)
      )
    ))
    // Clickable links
    .when(parsed.links.length > 0, box => box.child(
      h_flex().pl(26).gap(4).flex_wrap()
        .children(parsed.links.slice(0, compact ? 3 : 8).map((lk, li) =>
          renderLinkChip(lk, p, t, cx, `${idPrefix}-ml-${li}`)
        ))
    ));
}
