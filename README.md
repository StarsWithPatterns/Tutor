# Tutor

A small static web app that looks at your schoolwork and tutors you through it.

1. Share your screen (or upload / paste a screenshot).
2. Press **Explain what's on my screen**. Tutor grabs one snapshot and sends it to Google's Gemini.
3. You get a rundown of the assignment, the key ideas, and a step-by-step plan, then you can ask follow-up questions.

Tutor explains and guides. It is set up to help you understand and do the work yourself, not to hand over answers. A web page also can't click or type in your other tabs, so it never touches your assignment.

## Your Google AI Studio API key

GitHub Pages can't keep secrets, so there is no key in this repo. Each user pastes their own key in **Settings**:

- Get a key at <https://aistudio.google.com/apikey>.
- The key is stored only in your browser's `localStorage` and is sent only to `generativelanguage.googleapis.com`.
- Use **Forget key** in Settings on shared computers.
- Never commit a key to this repository.

## Model

Default: `gemini-3.8-flash` (from [Google's Gemini model list](https://ai.google.dev/gemini-api/docs/models)). `gemini-3.5-flash-lite` is a cheaper, faster option. You can change it in Settings to any Gemini model that accepts images.

## Deploying on GitHub Pages

The site is plain HTML/CSS/JS with no build step.

1. In the repo, go to **Settings → Pages**.
2. Under **Build and deployment**, pick **Deploy from a branch**, branch `main`, folder `/ (root)`.
3. The site will be at `https://<user>.github.io/Tutor/`.

Screen sharing needs a desktop browser (Chrome, Edge, Firefox, or Safari) and HTTPS, which GitHub Pages provides. On phones, use **Upload screenshot**.

## Running locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```
