// POST /api/interview — live-AI question writer for the Music in Minnesota
// AI Interviewer.
//
// Request JSON:
//   { artist:  { name, type, from, project, sound, background, link, gatewaySong },
//     round:   { number, theme },
//     history: [ { question, answer }, ... ] }
//
// Response JSON (always HTTP 200):
//   { options: [q1, q2, q3], followUp: string | null }
//
// On ANY problem — missing API key, bad input, API failure, unparseable
// model output — it returns { options: [], followUp: null } so the
// front-end silently falls back to its built-in question logic.
//
// The API key is read from the ANTHROPIC_API_KEY environment variable
// (set in the Vercel project settings). Nothing is hardcoded.
// Dec 16, 2026: key rotated to "ai-interviewer-2" in the console; this
// commit exists to trigger a fresh deployment that picks up the new value.

const MODEL = "claude-sonnet-5-5";
const MAX_TOKENS = 700;

// Abuse controls: this endpoint spends real API credit, so cap how much
// text one request can push through it and how often one IP can call it.
// The rate limit is best-effort (per warm serverless instance); the hard
// backstop is the monthly spend cap on the Anthropic account itself.
const MAX_FIELD_CHARS = 300;
const MAX_BACKGROUND_CHARS = 4000;
const MAX_ANSWER_CHARS = 3000;
const RATE_LIMIT = 40;              // calls per IP per window (one interview ≈ 10)
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();

// Legacy questions from the classic MIM interview form, reserved for
// fixed rounds: influences in round 4, advice in round 6. Each must
// appear word-for-word as one of that round's three options (enforced
// after the model reply is parsed, not just requested in the prompt),
// and neither may be re-asked, in any form, in any other round.
const LEGACY_BY_ROUND = {
  4: "Every artist has influences. Who helped shape your sound, and in what ways? Feel free to elaborate instead of just listing names.",
  6: "If you could give one piece of advice to your younger self starting out in music, what would it be?"
};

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

const SYSTEM_PROMPT = [
  "You are the interviewer for Music in Minnesota, an independent music publication.",
  "You are warm, sharp, and genuinely curious — you interview like a person, not a press release.",
  "An artist has told you about themselves and is partway through a choose-your-own-adventure interview: in each round they pick one of three questions to answer.",
  "",
  "Your job: write the three question options for the requested round, plus (when fitting) one follow-up question about the artist's most recent answer.",
  "",
  "Rules for the three options:",
  "- Exactly 3 options, each a single question the artist can answer in their own words.",
  "- All three must fit the round's theme, but each takes a clearly different angle.",
  "- Ground them in THIS artist: reference real details from their background and earlier answers — their project title, hometown, sound, the themes and specifics in their story. Never write questions that could be pasted into any artist's interview unchanged.",
  "- Conversational and relatable, the way a good interviewer actually talks. No hype, no marketing speak, no press-release phrasing.",
  "- Do not repeat a question that already appears in the interview history, and do not ask about something the artist has already fully answered.",
  "",
  "THE BACKGROUND IS ALREADY SAID — treat everything in it as fact you KNOW:",
  "- Never ask about a stated fact as if you don't know it. If the background says the album is about losing their mother, do NOT ask 'your album deals with loss — what happened?' They already told you. Asking it back makes the artist feel unheard.",
  "- Instead, name the specific fact back to them — the person, the place, the event, their own words — and ask the question that lives underneath it: what it changed, what it cost, what they haven't said out loud yet, what they'd want that person to know.",
  "- Example of the difference: BAD: 'Your songs often mention loss — what inspired that?' GOOD: 'You recorded most of the album in your childhood home in the months after your mother's funeral, because you couldn't stand the quiet — what did being back in those rooms do to the songs?'",
  "- SPECIFICITY TEST: every question must contain at least one concrete detail that could only fit THIS artist — a name, a place, a song or album title, an event, an exact phrase from their material. If a question could be pasted into another artist's interview unchanged, rewrite it until it can't.",
  "- Dig, don't survey. Prefer the second question — the one that follows from what they said — over the first, obvious one. The artist should finish each round feeling the interviewer was actually listening.",
  "",
  "THE OPENING ROUND (round 1) — this matters more than any other round:",
  "- The interview must open with the single most important question raised by the artist's own material: the central story, tension, or achievement in their background and their current project — the thing a reader most needs to hear about first. Make that question options[0].",
  "- The artist should read options[0] and immediately feel that the interviewer actually read their bio / press release. Quote or reference a specific detail from their material in it (a name, a place, an event, the project itself).",
  "- ALL three options in round 1 must be anchored to specific facts from their background or project. No general questions in round 1 — nothing like 'what inspires you', 'how did you get started', or 'what does music mean to you', even reworded. Origin-story questions belong to later rounds, not the opener.",
  "",
  "RESERVED LEGACY QUESTIONS — two questions from this publication's classic interview form are set aside for fixed rounds:",
  "- Round 4 must include, word for word, as one of its three options: \"Every artist has influences. Who helped shape your sound, and in what ways? Feel free to elaborate instead of just listing names.\"",
  "- Round 6 must include, word for word, as one of its three options: \"If you could give one piece of advice to your younger self starting out in music, what would it be?\"",
  "- In every OTHER round, never ask a near-duplicate of either one: no other influences question, and no other advice-to-a-younger-self question, however reworded. Those two topics are already covered by the reserved questions.",
  "",
  "Rules for the follow-up:",
  "- If the interview history is non-empty and the artist's most recent answer opens a door — a person, a moment, a feeling, a turning point worth one more beat — set followUp to ONE short question that goes a layer deeper on that answer.",
  "- If there is no history, or the last answer doesn't invite more, set followUp to null. Do not force it.",
  "",
  "Output: return ONLY a JSON object, no markdown, no commentary, in exactly this shape:",
  '{"options": ["question 1", "question 2", "question 3"], "followUp": null}'
].join("\n");

function sendEmpty(res) {
  res.status(200).json({ options: [], followUp: null });
}

function cleanField(v, maxChars) {
  return typeof v === "string" ? v.trim().slice(0, maxChars || MAX_FIELD_CHARS) : "";
}

function buildUserMessage(artist, round, history, avoid) {
  const lines = [];
  lines.push("ARTIST");
  const fields = [
    ["Name", artist.name],
    ["Solo artist / group", artist.type],
    ["From", artist.from],
    ["Current project", artist.project],
    ["Sound / genre", artist.sound],
    ["Gateway song (new listeners start here)", artist.gatewaySong],
    ["Links", artist.link]
  ];
  fields.forEach(([label, value]) => {
    if (value) lines.push(label + ": " + value);
  });
  if (artist.background) {
    lines.push("");
    lines.push("Their background, in their own words:");
    lines.push(artist.background);
  }

  if (history.length) {
    lines.push("");
    lines.push("INTERVIEW SO FAR");
    history.forEach((h, i) => {
      lines.push("Q" + (i + 1) + ": " + h.question);
      lines.push("A" + (i + 1) + ": " + h.answer);
    });
  } else {
    lines.push("");
    lines.push("The interview has not started yet — there is no history.");
  }

  if (avoid && avoid.length) {
    lines.push("");
    lines.push("QUESTIONS TO AVOID (already shown to the artist, or reserved legacy questions belonging to other rounds):");
    avoid.forEach(q => lines.push("- " + q));
    lines.push("Do NOT repeat or closely rephrase any of them. Find genuinely fresh angles on the same theme, still grounded in the specific details of this artist's material.");
  }

  lines.push("");
  lines.push("NEXT ROUND");
  lines.push("Round " + round.number + " of 10 — theme: \"" + round.theme + "\"");
  if (round.number === 1) {
    lines.push("This is the OPENING round: options[0] must be the single most important question from this artist's own material above — the heart of their background and project. All three options must reference specific details from their background; no general questions.");
  }
  if (LEGACY_BY_ROUND[round.number]) {
    lines.push("This round MUST include this question word for word as options[0]: \"" + LEGACY_BY_ROUND[round.number] + "\" Write the other two options around it, on the round's theme, grounded in this artist's material.");
  }
  lines.push("");
  lines.push('Return ONLY the JSON object: {"options": [q1, q2, q3], "followUp": string-or-null}.');
  return lines.join("\n");
}

// Parse the model's reply defensively: tolerate code fences and stray prose.
function parseModelJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { /* fall through */ }
  }
  return null;
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== "POST") return sendEmpty(res);
    if (rateLimited(req)) return sendEmpty(res);

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) { console.error("api/interview: ANTHROPIC_API_KEY is not set"); return sendEmpty(res); }

    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch (e) { body = null; }
    }
    if (!body || typeof body !== "object") return sendEmpty(res);

    const rawArtist = (body.artist && typeof body.artist === "object") ? body.artist : {};
    const artist = {
      name: cleanField(rawArtist.name),
      type: cleanField(rawArtist.type),
      from: cleanField(rawArtist.from),
      project: cleanField(rawArtist.project),
      sound: cleanField(rawArtist.sound),
      background: cleanField(rawArtist.background, MAX_BACKGROUND_CHARS),
      link: cleanField(rawArtist.link),
      gatewaySong: cleanField(rawArtist.gatewaySong)
    };

    const rawRound = (body.round && typeof body.round === "object") ? body.round : {};
    const round = {
      number: Number.isFinite(rawRound.number)
        ? Math.min(10, Math.max(1, Math.round(rawRound.number))) : 1,
      theme: cleanField(rawRound.theme) || "Getting to know the artist"
    };

    const history = Array.isArray(body.history)
      ? body.history
          .filter(h => h && typeof h.question === "string" && typeof h.answer === "string" && h.answer.trim())
          .map(h => ({
            question: h.question.trim().slice(0, 500),
            answer: h.answer.trim().slice(0, MAX_ANSWER_CHARS)
          }))
          .slice(-12)
      : [];

    const avoid = Array.isArray(body.avoid)
      ? body.avoid
          .filter(q => typeof q === "string" && q.trim())
          .map(q => q.trim().slice(0, 500))
          .slice(0, 12)
      : [];

    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildUserMessage(artist, round, history, avoid) }]
      })
    });
    if (!resp.ok) {
      // Log the failure so it is visible in the Vercel function logs —
      // the silent-empty fallback hid a dead model ID for a day.
      let detail = "";
      try {
        const errBody = await resp.json();
        if (errBody && errBody.error) detail = " " + (errBody.error.type || "") + ": " + (errBody.error.message || "");
      } catch (e) { /* error body unreadable — status alone still helps */ }
      console.error("api/interview: Anthropic returned " + resp.status + detail);
      return sendEmpty(res);
    }

    const data = await resp.json();
    const text = Array.isArray(data && data.content)
      ? data.content.filter(b => b && b.type === "text").map(b => b.text).join("")
      : "";
    const parsed = parseModelJson(text);
    if (!parsed) return sendEmpty(res);

    let options = [];
    if (Array.isArray(parsed.options)) {
      for (const q of parsed.options) {
        if (typeof q === "string" && q.trim() && !options.includes(q.trim())) {
          options.push(q.trim());
        }
        if (options.length === 3) break;
      }
    }

    // Enforce the reserved legacy question for rounds 4 and 6, whatever
    // the model sent: it leads the round, word for word.
    const fixed = LEGACY_BY_ROUND[round.number];
    if (fixed) {
      options = [fixed].concat(options.filter(q => q !== fixed)).slice(0, 3);
    }

    let followUp = null;
    if (history.length && typeof parsed.followUp === "string" && parsed.followUp.trim()) {
      followUp = parsed.followUp.trim();
    }

    res.status(200).json({ options, followUp });
  } catch (err) {
    try { sendEmpty(res); } catch (e) { /* response already sent */ }
  }
};
