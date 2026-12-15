# AI Interviewer — Music in Minnesota

A choose-your-own-adventure interview for artists, built for
[musicinminnesota.com](https://www.musicinminnesota.com).

The artist shares their background, then works through 10 rounds. Each round
offers 3 question options; the artist picks the one they want to answer. At
the end, the app assembles the finished interview in Music in Minnesota
format, ready to copy, download, or email.

Questions come from two layers:

1. **Live AI** — `api/interview.js` (a Vercel serverless function) asks
   Claude to write questions grounded in the artist's own background and
   earlier answers, plus an occasional follow-up.
2. **Built-in logic** — the page carries its own question engine. If the AI
   call fails or returns nothing usable, the interview quietly continues on
   built-in questions. Artists never see an error either way.

## Project layout

- `public/index.html` — the whole app (one static file, no dependencies)
- `api/interview.js` — serverless function that calls the Anthropic API
- `vercel.json` — minimal Vercel config

## Environment variable (required for live AI)

Set this in the Vercel project settings — never in code:

| Name | Value |
| --- | --- |
| `ANTHROPIC_API_KEY` | Your Anthropic API key |

Without it, the site still works fully on the built-in question logic; the
function simply returns no AI questions.

The endpoint caps input sizes and rate-limits per IP (40 calls/hour; one
interview uses about 10), falling back to built-in questions when a cap is
hit. Still set a monthly spend cap on the Anthropic account — that is the
hard backstop.

## Deploy

1. Push this folder to a GitHub repository.
2. In [Vercel](https://vercel.com), choose **Add New → Project** and import
   that repository. No framework preset or build settings are needed —
   `public/` is served as the site and `api/` becomes the function.
3. In the project's **Settings → Environment Variables**, add
   `ANTHROPIC_API_KEY`.
4. Deploy. To change the key later, update the variable and redeploy.
