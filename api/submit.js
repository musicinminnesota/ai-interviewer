// POST /api/submit — a finished AI Interviewer interview goes to BOTH:
//   1. a DRAFT post on musicinminnesota.com (WordPress REST API), and
//   2. the "AI Interviewer" tab of the MIM Interview (Responses)
//      spreadsheet, as a backup record (via an Apps Script webhook).
//
// Request JSON:
//   { profile: { name, from, genre, project, ptype, links, song, bio },
//     email, firstName, lastName, soloOrGroup, links, instagram,
//     publishDate, photos: [dataURL, ...] (max 3, JPEG data URLs),
//     title, slug, intro, prefDate, gatewaySong,
//     qa: [ { q, a, fq, fa }, ... ], fullText }
//
// Photos are uploaded to the WordPress media library before the draft
// is created: the first becomes the draft's featured image, the second
// sits in the body just before the Q&A, any third is appended at the
// end. A failed photo upload never fails the submission — the failure
// is recorded in the sheet payload as photoUploadError. The artist's
// email goes ONLY to the sheet payload; it is never put in the draft.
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
const MAX_PHOTOS = 3;
const MAX_PHOTO_CHARS = 9000000;    // per photo, as a base64 data URL (~6.7 MB binary)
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

function attrEsc(s) {
  return esc(s).replace(/"/g, "&quot;");
}

function imgHtml(url, name) {
  return "<p><img src=\"" + attrEsc(url) + "\" alt=\"" + attrEsc(name) + "\" /></p>";
}

// bodyPhotoUrls are the uploaded photos AFTER the featured one: the
// first goes just before the Q&A section (the draft HTML always has a
// clear Q&A start — the first "MIM:" question paragraph), the rest are
// appended at the end of the body.
function buildPostHtml(payload, bodyPhotoUrls) {
  const name = payload.profile.name;
  const parts = [];
  const introBlocks = String(payload.intro).split(/\n\s*\n/).map(b => b.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  introBlocks.forEach(b => parts.push("<p>" + esc(b) + "</p>"));
  const extra = Array.isArray(bodyPhotoUrls) ? bodyPhotoUrls.filter(Boolean) : [];
  if (extra.length) parts.push(imgHtml(extra[0], name));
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
  for (let i = 1; i < extra.length; i++) parts.push(imgHtml(extra[i], name));
  return parts.join("\n");
}

function wpConfig() {
  const base = (process.env.WP_SITE_URL || "https://www.musicinminnesota.com").replace(/\/+$/, "");
  const user = process.env.WP_USER;
  const pass = process.env.WP_APP_PASSWORD;
  if (!user || !pass) return null;
  return { base, auth: Buffer.from(user + ":" + pass).toString("base64") };
}

function parseDataUrl(s) {
  if (typeof s !== "string") return null;
  const m = s.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return null;
  return { mime: m[1], base64: m[2].replace(/\s+/g, "") };
}

// Upload each submitted photo to the WP media library, in order.
// Returns { uploaded: [{ id, url }], errors: [string] } — a photo that
// fails is skipped and noted, never fatal to the submission.
async function uploadPhotos(cfg, photosIn, slugBase) {
  const uploaded = [];
  const errors = [];
  for (let i = 0; i < photosIn.length; i++) {
    const label = "photo " + (i + 1);
    if (typeof photosIn[i] !== "string" || photosIn[i].length > MAX_PHOTO_CHARS) {
      errors.push(label + ": too large or not a data URL");
      continue;
    }
    const parsed = parseDataUrl(photosIn[i]);
    if (!parsed) { errors.push(label + ": unrecognized image data"); continue; }
    const ext = parsed.mime === "image/png" ? "png" : (parsed.mime === "image/webp" ? "webp" : "jpg");
    const filename = (slugBase || "interview") + "-photo-" + (i + 1) + "." + ext;
    try {
      const r = await fetch(cfg.base + "/wp-json/wp/v2/media", {
        method: "POST",
        headers: {
          "Authorization": "Basic " + cfg.auth,
          "Content-Type": parsed.mime,
          "Content-Disposition": "attachment; filename=\"" + filename + "\""
        },
        body: Buffer.from(parsed.base64, "base64")
      });
      if (r.status !== 201) { errors.push(label + ": WP media upload failed (" + r.status + ")"); continue; }
      const media = await r.json();
      uploaded.push({ id: media.id || null, url: media.source_url || "" });
    } catch (e) {
      errors.push(label + ": WP media upload unreachable");
    }
  }
  return { uploaded, errors };
}

async function createDraft(payload, media) {
  const cfg = wpConfig();
  if (!cfg) return { ok: false, error: "wp_not_configured" };
  try {
    const body = {
      title: payload.title || ("Interview: " + payload.profile.name),
      content: buildPostHtml(payload, media ? media.bodyPhotoUrls : []),
      status: "draft",
      categories: [INTERVIEWS_CATEGORY_ID],
      slug: payload.slug || undefined
    };
    if (media && media.featuredMediaId) body.featured_media = media.featuredMediaId;
    const r = await fetch(cfg.base + "/wp-json/wp/v2/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Basic " + cfg.auth
      },
      body: JSON.stringify(body)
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
    email: str(body.email, 320),
    firstName: str(body.firstName, MAX_FIELD_CHARS),
    lastName: str(body.lastName, MAX_FIELD_CHARS),
    soloOrGroup: str(body.soloOrGroup, 40),
    links: str(body.links, MAX_FIELD_CHARS * 4),
    instagram: str(body.instagram, MAX_FIELD_CHARS),
    publishDate: str(body.publishDate, 40) || str(body.prefDate, 40),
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

  // Photos first: the draft needs the featured media ID and the body
  // photo URLs. Upload failures are collected, never fatal.
  const photosIn = Array.isArray(body.photos) ? body.photos.slice(0, MAX_PHOTOS) : [];
  const media = { featuredMediaId: null, bodyPhotoUrls: [], photoUrls: [], photoUploadError: "" };
  if (photosIn.length) {
    const cfg = wpConfig();
    if (!cfg) {
      media.photoUploadError = "wp_not_configured";
    } else {
      const res2 = await uploadPhotos(cfg, photosIn, payload.slug);
      media.photoUrls = res2.uploaded.map(u => u.url).filter(Boolean);
      if (res2.uploaded.length) {
        media.featuredMediaId = res2.uploaded[0].id;
        media.bodyPhotoUrls = res2.uploaded.slice(1).map(u => u.url).filter(Boolean);
      }
      media.photoUploadError = res2.errors.join("; ");
    }
  }

  const draft = await createDraft(payload, media);
  const sheetPayload = Object.assign({}, payload, {
    photoUrls: media.photoUrls,
    photoUploadError: media.photoUploadError,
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
