# AI Career Copilot

Paste a resume and a job description, and Gemini compares them. You get:

- an ATS match score from 0 to 100
- a short summary
- what the resume does well for this job
- keywords from the job description that the resume does not mention
- three improvements to make

The score is an AI estimate, not the result of a real applicant tracking system.

## How it works

- `index.html` is the whole page: HTML, CSS and JavaScript, with no build step.
- `api/analyze.js` is a Vercel function. It holds the prompt, calls Gemini and checks the answer before sending it to the page. The API key stays on the server.

The function tries `gemini-3.1-flash-lite`, then `gemini-3.5-flash-lite`, then `gemini-3.8-flash`. It moves to the next model if one is busy, times out or gives an unusable answer. It stops after about 50 seconds.

The resume and the job description can be up to 20,000 characters each.

## Deploy on Vercel

1. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/).
2. Import this repo into Vercel. It needs no build settings.
3. In the project's **Settings > Environment Variables**, add `GEMINI_API_KEY`.
4. Deploy.

## Run it locally

You need Node.js and the [Vercel CLI](https://vercel.com/docs/cli). Put your key in a file named `.env`, which Git ignores:

```
GEMINI_API_KEY=your-key
```

Then run:

```sh
vercel dev
```

Opening `index.html` directly shows the page, but the analysis needs the function.

## Test

```sh
npm test
```

The tests use Node's built-in test runner and a fake Gemini, so they need no key and no `npm install`.

## Privacy

The resume and job description are sent to the Gemini API. This app does not store them.
