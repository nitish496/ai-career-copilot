// Vercel serverless function: keeps the Gemini API key on the server.
// Set GEMINI_API_KEY in Vercel > Project > Settings > Environment Variables.
const SYSTEM_PROMPT = `You are an expert career coach and ATS (Applicant Tracking System) specialist with 10+ years of experience helping professionals land their dream jobs at top companies.

Your task: Analyze the provided resume against the job description and provide detailed, actionable feedback.

You MUST return your analysis as a valid JSON object with these exact fields:
{
  "ats_score": <number 0-100, where 100 is perfect match>,
  "summary": "<2-3 sentence overall assessment, specific and data-backed>",
  "strengths": ["<strength 1>", "<strength 2>", "<strength 3>", "<strength 4>"],
  "missing_keywords": ["<keyword 1>", "<keyword 2>", "<keyword 3>", "<keyword 4>", "<keyword 5>"],
  "improvements": ["<specific actionable improvement 1>", "<specific actionable improvement 2>", "<specific actionable improvement 3>"]
}

Rules:
- Be SPECIFIC and DATA-BACKED. Use numbers where possible (e.g., "3 years experience" not "good experience")
- Focus on ACTIONABLE advice, not generic feedback
- missing_keywords must be actual keywords from the job description that are NOT in the resume
- strengths must highlight what the resume does WELL
- improvements must be specific changes the candidate can make
- Keep each item concise (1-2 sentences max)
- If information is missing, note it as a gap
- Do NOT include any text outside the JSON object`;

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
