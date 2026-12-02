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

const MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash"];

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Use POST" });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return res.status(500).json({ error: "Server is missing GEMINI_API_KEY" });
  }

  const { resume = "", jobDesc = "" } = req.body || {};
  if (!resume.trim() || !jobDesc.trim()) {
    return res.status(400).json({ error: "Resume and job description are required" });
  }

  const userPrompt = `Resume:\n${resume}\n\nJob Description:\n${jobDesc}\n\nProvide your analysis as a JSON object with the exact fields specified.`;
  const body = JSON.stringify({
    contents: [{ parts: [{ text: SYSTEM_PROMPT + "\n\n" + userPrompt }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
  });

  let lastError = "All models are busy. Please try again.";
  for (const model of MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body }
      );
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) { lastError = "Empty response from AI"; break; }
        return res.status(200).json({ text, model });
      }
      lastError = data.error?.message || `API error: ${r.status}`;
      const busy = r.status === 503 || r.status === 429;
      if (!busy) break;
      await new Promise((done) => setTimeout(done, 2000 * attempt));
    }
  }
  return res.status(502).json({ error: lastError });
}
