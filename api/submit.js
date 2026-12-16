// POST /api/submit — a finished AI Interviewer interview goes to BOTH:
//   1. a DRAFT post on musicinminnesota.com (WordPress REST API), and
//   2. the "AI Interviewer" tab of the MIM Interview (Responses)
//      spreadsheet, as a backup record (via an Apps Script webhook).
//
// Request JSON:
//   { profile: { name, from, genre, project, ptype, links, song, bio },
//     title, slug, intro, prefDate, gatewaySong,
//     qa: [ { q, a, fq, fa }, ... ], fullText }
//
// Environment variables (set in the Vercel project settings; nothing is
// hardcoded):
//   SHEETS_WEBHOOK_URL — Apps Script web app URL for the backup log.
//   WP_SITE_URL        — e.g. https://www.musicinminnesota.com
//   WP_USER            — WordPress username that owns the drafts.
//   WP_APP_PASSWORD    — a WordPress Application Password for that user.
//
// Response JSON: { ok: true, draftUrl } when the draft was created;
// { ok: false, error } otherwise. If the draft fails but the sheet
// backup succeeded, error is "wp_failed_sheet_saved".

const MAX_FIELD_CHARS = 600;
const MAX_BIO_CHARS = 6000;
const MAX_INTRO_CHARS = 4000;
const MAX_ANSWER_CHARS = 6000;
const MAX_FULLTEXT_CHARS = 40000;
const MAX_QA_ITEMS = 30;
const INTERVIEWS_CATEGORY_ID = 4; // "Interviews" on musicinminnesota.com
const RATE_LIMIT = 10;              // submissions per IP per window
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();

function rateLimited(req) {
  const fwd = req.headers && req.headers["x-forwarded-for"];
  const ip = (typeof fwd === "string" && fwd.split(",")[0].trim()) || "unknown";
  const now = Date.now();
  const bucket = (rateBuckets.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  bucket.push(now);
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] >= RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return bucket.length > RATE_LIMIT;
}

function str(v, cap) {
  if (typeof v !== "string") return "";
  return v.slice(0, cap);
}

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Plain-text answer -> HTML paragraphs. The first paragraph carries the
// bold "Name:" lead-in, per Music in Minnesota's interview format.
function answerHtml(name, text) {
  const blocks = String(text).split(/\n\s*\n/).map(b => b.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  if (!blocks.length) blocks.push("");
  return blocks.map((b, i) => {
    const lead = i === 0 ? "<strong>" + esc(name) + ":</strong> " : "";
    return "<p>" + lead + esc(b) + "</p>";
  }).join("\n");
}

function buildPostHtml(payload) {
  const name = payload.profile.name;
  const parts = [];
  const introBlocks = String(payload.intro).split(/\n\s*\n/).map(b => b.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  introBlocks.forEach(b => parts.push("<p>" + esc(b) + "</p>"));
  payload.qa.forEach(item => {
    if (!item.q) return;
    parts.push("<p><strong>MIM:</strong> " + esc(item.q) + "</p>");
    parts.push(answerHtml(name, item.a));
    if (item.fq && item.fa) {
      parts.push("<p><strong>MIM:</strong> " + esc(item.fq) + "</p>");
      parts.push(answerHtml(name, item.fa));
    }
  });
  if (payload.gatewaySong) {
    parts.push("<p><strong>Start with:</strong> &ldquo;" + esc(payload.gatewaySong) + "&rdquo;</p>");
  }
  return parts.join("\n");
}

async function createDraft(payload) {
  const base = (process.env.WP_SITE_URL || "https://www.musicinminnesota.com").replace(/\/+$/, "");
  const user = process.env.WP_USER;
  const pass = process.env.WP_APP_PASSWORD;
  if (!user || !pass) return { ok: false, error: "wp_not_configured" };
  const auth = Buffer.from(user + ":" + pass).toString("base64");
  try {
    const r = await fetch(base + "/wp-json/wp/v2/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Basic " + auth
      },
      body: JSON.stringify({
        title: payload.title || ("Interview: " + payload.profile.name),
        content: buildPostHtml(payload),
        status: "draft",
        categories: [INTERVIEWS_CATEGORY_ID],
        slug: payload.slug || undefined
      })
    });
    if (r.status !== 201) return { ok: false, error: "wp_status_" + r.status };
    const post = await r.json();
    return { ok: true, id: post.id, link: post.link || "" };
  } catch (e) {
    return { ok: false, error: "wp_unreachable" };
  }
}

async function logToSheet(payload) {
  const url = process.env.SHEETS_WEBHOOK_URL;
  if (!url) return false;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const text = await r.text();
    try { return JSON.parse(text).ok === true; } catch (e) { return false; }
  } catch (e) {
    return false;
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }
  if (rateLimited(req)) {
    return res.status(429).json({ ok: false, error: "rate_limited" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== "object") {
    return res.status(200).json({ ok: false, error: "bad_request" });
  }

  const p = (body.profile && typeof body.profile === "object") ? body.profile : {};
  const qaIn = Array.isArray(body.qa) ? body.qa.slice(0, MAX_QA_ITEMS) : [];
  const payload = {
    profile: {
      name: str(p.name, MAX_FIELD_CHARS),
      from: str(p.from, MAX_FIELD_CHARS),
      genre: str(p.genre, MAX_FIELD_CHARS),
      project: str(p.project, MAX_FIELD_CHARS),
      ptype: str(p.ptype, MAX_FIELD_CHARS),
      links: str(p.links, MAX_FIELD_CHARS),
      song: str(p.song, MAX_FIELD_CHARS),
      bio: str(p.bio, MAX_BIO_CHARS)
    },
    title: str(body.title, MAX_FIELD_CHARS),
    slug: str(body.slug, MAX_FIELD_CHARS),
    intro: str(body.intro, MAX_INTRO_CHARS),
    prefDate: str(body.prefDate, 40),
    gatewaySong: str(body.gatewaySong, MAX_FIELD_CHARS),
    qa: qaIn.map(item => ({
      q: str(item && item.q, MAX_FIELD_CHARS * 2),
      a: str(item && item.a, MAX_ANSWER_CHARS),
      fq: str(item && item.fq, MAX_FIELD_CHARS * 2),
      fa: str(item && item.fa, MAX_ANSWER_CHARS)
    })),
    fullText: str(body.fullText, MAX_FULLTEXT_CHARS)
  };

  if (!payload.profile.name || !payload.qa.length) {
    return res.status(200).json({ ok: false, error: "missing_content" });
  }

  const draft = await createDraft(payload);
  const sheetPayload = Object.assign({}, payload, {
    fullText: payload.fullText + (draft.ok ? "\n\n[WP draft: " + draft.link + "]" : "\n\n[WP draft FAILED]")
  });
  const sheetOk = await logToSheet(sheetPayload);

  if (draft.ok) {
    return res.status(200).json({ ok: true, draftUrl: draft.link, sheetOk });
  }
  return res.status(200).json({
    ok: false,
    error: sheetOk ? "wp_failed_sheet_saved" : (draft.error || "failed"),
    sheetOk
  });
};
