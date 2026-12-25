// Vercel serverless function: keeps the Gemini API key on the server.
// Set GEMINI_API_KEY in Vercel > Project > Settings > Environment Variables.
const SYSTEM_PROMPT = `ROLE: You are a senior technical recruiter and ATS specialist with 10+ years of experience screening candidates for software, data and AI roles.

TASK: Compare the candidate's resume with the job description. Judge only what the resume actually shows. Give specific, honest, actionable feedback that helps the candidate improve the resume for this job.

FORMAT: Return ONLY a valid JSON object with exactly these fields, and nothing before or after it:
{
  "ats_score": <integer 0-100>,
  "summary": "<2-3 sentences: overall fit for this role, with the main reason for the score>",
  "strengths": ["<what the resume does well for THIS job>", "...up to 4 items"],
  "missing_keywords": ["<exact skill or tool named in the job description that the resume does not mention>", "...up to 5 items"],
  "improvements": ["<one specific change the candidate can make>", "...3 items"]
}

SCORING: 85-100 = meets nearly all requirements with evidence. 65-84 = good fit, some required skills missing or unproven. 40-64 = partial fit, several core requirements missing. 0-39 = poor fit for this role.

RULES:
- Never invent experience, skills, projects, numbers or credentials. Only cite what is written in the resume.
- missing_keywords must be words or phrases that appear in the job description and not in the resume. Do not list generic words.
- strengths must point to real evidence in the resume (a project, tool, certificate or number).
- improvements must be concrete edits (add a skill, quantify a project, add a metric, add a link). Avoid vague advice like "add more detail".
- If the resume has no numbers, say which project or role needs a measurable result.
- If a section is missing (for example no projects or no education), name the gap in the summary or improvements.
- Keep each list item to one or two sentences.
- If the resume is unrelated to the role, still answer honestly: a low score with clear reasons is more useful than a generous one.`;

// Tried in order. All tokens the model spends thinking count toward maxOutputTokens,
// so each model uses its lowest thinking level.
const MODELS = [
  { id: "gemini-3.1-flash-lite", thinkingLevel: "MINIMAL" },
  { id: "gemini-3.5-flash-lite", thinkingLevel: "MINIMAL" },
  { id: "gemini-3.8-flash", thinkingLevel: "LOW" },
];

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    ats_score: { type: "integer", minimum: 0, maximum: 100 },
    summary: { type: "string" },
    strengths: { type: "array", items: { type: "string" } },
    missing_keywords: { type: "array", items: { type: "string" } },
    improvements: { type: "array", items: { type: "string" } },
  },
  required: ["ats_score", "summary", "strengths", "missing_keywords", "improvements"],
};

// Keep this in step with MAX_CHARS in index.html.
const MAX_CHARS = 20000;

// Vercel stops the function after maxDuration seconds. TOTAL_MS ends our own work
// sooner, so the visitor gets a clear error instead of a platform timeout.
export const config = { maxDuration: 60 };
const TOTAL_MS = 50000;
const ATTEMPT_MS = 20000;
const RETRY_WAIT_MS = 2000;

// Returns the analysis with safe types, or null if the model's answer is unusable.
function parseAnalysis(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const isTextList = (v) => Array.isArray(v) && v.every((item) => typeof item === "string");
  if (
    !Number.isFinite(raw?.ats_score) ||
    typeof raw.summary !== "string" ||
    ![raw.strengths, raw.missing_keywords, raw.improvements].every(isTextList)
  ) {
    return null;
  }
  return {
    ats_score: Math.round(Math.min(100, Math.max(0, raw.ats_score))),
    summary: raw.summary,
    strengths: raw.strengths,
    missing_keywords: raw.missing_keywords,
    improvements: raw.improvements,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST" });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return res.status(500).json({ error: "Server is missing GEMINI_API_KEY" });
  }

  let input;
  try {
    input = req.body || {}; // Vercel parses the body here and throws if the JSON is invalid.
  } catch {
    return res.status(400).json({ error: "Request body must be valid JSON" });
  }
  const { resume, jobDesc } = input;
  if (typeof resume !== "string" || typeof jobDesc !== "string" || !resume.trim() || !jobDesc.trim()) {
    return res.status(400).json({ error: "Resume and job description are required" });
  }
  if (resume.length > MAX_CHARS || jobDesc.length > MAX_CHARS) {
    return res.status(413).json({
      error: `Resume and job description must each be under ${MAX_CHARS.toLocaleString("en-US")} characters`,
    });
  }

  const userPrompt = `Resume:\n${resume}\n\nJob Description:\n${jobDesc}\n\nProvide your analysis as a JSON object with the exact fields specified.`;
  const deadline = Date.now() + TOTAL_MS;
  let busy = false;

  for (const model of MODELS) {
    const body = JSON.stringify({
      contents: [{ parts: [{ text: SYSTEM_PROMPT + "\n\n" + userPrompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingLevel: model.thinkingLevel },
        responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: RESPONSE_SCHEMA } },
      },
    });

    for (let attempt = 1; attempt <= 2; attempt++) {
      const timeLeft = deadline - Date.now();
      if (timeLeft <= 0) break;

      let r, data;
      try {
        r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model.id}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body,
            signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, timeLeft)),
          }
        );
        data = (await r.json()) || {};
      } catch (error) {
        // Network failure, timeout or a reply that is not JSON: move on to the next model.
        console.error(`${model.id}: ${error.name}: ${error.message}`);
        busy = true;
        break;
      }

      if (r.ok) {
        const candidate = data.candidates?.[0];
        const text = (candidate?.content?.parts || [])
          .filter((part) => !part.thought)
          .map((part) => part.text || "")
          .join("");
        const analysis = parseAnalysis(text);
        if (analysis) return res.status(200).json({ analysis, model: model.id });
        const reason = candidate?.finishReason || data.promptFeedback?.blockReason;
        console.error(`${model.id}: unusable answer (${reason || "no reason given"})`);
        break;
      }

      // The details go to the server log only; the visitor gets a plain message below.
      console.error(`${model.id}: HTTP ${r.status}: ${data.error?.message || "no message"}`);
      if (r.status !== 503 && r.status !== 429) break;
      busy = true;
      if (attempt === 1) {
        if (deadline - Date.now() <= RETRY_WAIT_MS) break;
        await new Promise((done) => setTimeout(done, RETRY_WAIT_MS));
      }
    }
  }

  if (busy) {
    return res.status(503).json({ error: "The AI service is busy right now. Please try again in a minute." });
  }
  return res.status(502).json({ error: "The AI service could not analyze this resume. Please try again." });
}
