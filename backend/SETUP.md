# Enable cloud fallback

The GitHub Pages interface works immediately with local OpenCV. The six cloud cards remain **Not configured** until this backend is deployed and connected. Visitors never enter provider API keys. The website owner pays for cloud image calls.

The browser first tries OpenCV, then calls this backend only after local failure and when cloud fallback is enabled. The backend tries Gemini → OpenAI → FLUX → Seedream → Qwen Image → Grok Imagine, skips missing configurations, and stops after receiving an image. Status events stream back to the cards. API errors are sanitized; keys and image data are not logged or stored by this code. Providers apply their own retention policies.

## 1. Set up Cloudflare

Create a Cloudflare account. In its dashboard create a **Turnstile** widget with the hostname `hussein420shams.github.io`. Choose the Managed widget type. Keep the secret key private; the site key is public.

Open `backend/wrangler.toml` and put the public site key in `TURNSTILE_SITE_KEY`. `ALLOWED_ORIGIN` is already set to `https://hussein420shams.github.io` (no repository path or trailing slash).

Turnstile and a per-IP rate limiter protect the paid endpoint. The backend refuses cloud calls if either is missing. The rate limiter is approximate, per Cloudflare location, and is not a billing cap. Set spending limits in each provider's dashboard. Check Cloudflare's current Workers pricing and CPU limits for your usage; backend hosting and provider generation are separate from free GitHub Pages hosting.

## 2. Authenticate and add secrets

From PowerShell:

```powershell
cd "C:\Collage\Level 4\Semester 1\Computer Vision\Bonus Task\backend"
npx wrangler@4 login
npx wrangler@4 deploy
npx wrangler@4 secret put TURNSTILE_SECRET_KEY
```

Each `secret put` command prompts for the secret. Paste it there, never into this chat, `index.html`, or Git. The first deployment is deliberately inactive until protection and provider secrets are configured.

Add any subset of the providers you have access to:

```powershell
npx wrangler@4 secret put GEMINI_API_KEY
npx wrangler@4 secret put OPENAI_API_KEY
npx wrangler@4 secret put BFL_API_KEY
npx wrangler@4 secret put SEEDREAM_API_KEY
npx wrangler@4 secret put QWEN_API_KEY
npx wrangler@4 secret put XAI_API_KEY
```

Run only the commands for keys you actually have. A key must have the selected model enabled and enough quota or billing credit. Having a key does not guarantee generation access.

## 3. Check model settings

Defaults are editable server-side in `wrangler.toml`:

| Provider | Model setting | Additional setup |
| --- | --- | --- |
| Gemini | `GEMINI_MODEL = "gemini-nano-banana-2.1"` | Enable an image-capable model for this key. |
| OpenAI | `OPENAI_MODEL = "gpt-image-2.6-flare"` | Image-editing model access. |
| FLUX | `FLUX_MODEL = "flux-2-pro"` | BFL API account/credit. |
| Seedream | `SEEDREAM_MODEL` | Required: copy the exact image model/deployment ID from BytePlus ModelArk. The adapter uses the Singapore API. |
| Qwen | `QWEN_MODEL = "qwen-image-3.0-pro"` | Required: set `QWEN_BASE_URL` to your region's OpenAI-compatible base URL, e.g. `https://YOUR_WORKSPACE.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`. Model and key must belong to that region. |
| Grok | `GROK_MODEL = "grok-imagine-image-2.0"` | xAI image-editing API access. |

After editing settings:

```powershell
npx wrangler@4 deploy
```

Copy the printed HTTPS Worker URL. The backend exposes `GET /config` and `POST /merge`. Cross-origin requests are restricted to the configured site origin, and merge requests also require server-validated Turnstile tokens and rate limiting. Do not treat CORS alone as authentication.

## 4. Connect the GitHub Pages interface

At the top of `index.html`, change this public configuration:

```html
<meta name="panorama-backend" content="">
```

to:

```html
<meta name="panorama-backend" content="https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev">
```

This is the backend address, **not an API key**. Then publish:

```powershell
cd "C:\Collage\Level 4\Semester 1\Computer Vision\Bonus Task"
git add index.html backend .gitignore
git commit -m "Connect panorama cloud fallback"
git push
```

After GitHub Pages deploys, refresh with Ctrl+F5. Configured providers show Waiting; missing ones show Not configured. A cloud-fallback checkbox and verification widget appear only when cloud services are available. The fixed prompt is kept in the backend; visitors cannot edit it.

## Checks and limits

- Local OpenCV merging and the new status cards were tested in the browser with overlapping photos, producing a 900 × 440 panorama. The fallback code has automated tests using mocked provider responses. Live paid provider calls still need a smoke test after you add credentials; model access and regional endpoints vary by account.
- Run automated backend checks with Node 22+ using `node --test backend/worker.test.mjs` from the repository root.
- Each provider has a 150-second timeout. A provider is attempted once, so quota/credential failures do not trigger repeated charges. A timeout does not prove the remote provider stopped; an already-submitted job may still incur charges.
- Cancel stops future fallback calls and aborts the connection. It cannot guarantee cancellation of a provider's already-running job.
- The server validates image encoding and signatures; the browser decodes the returned image before displaying success. An image response does not prove geometrically accurate stitching. Review AI output for changed details.
- No files, keys, or image payloads should be committed as test data. `.gitignore` excludes `.env`, `.dev.vars`, dependency folders, and Wrangler state.

## API references

- [Gemini image generation](https://ai.google.dev/gemini-api/docs/image-generation)
- [OpenAI image edits](https://developers.openai.com/api/reference/resources/images/methods/edit)
- [FLUX multi-image editing](https://docs.bfl.ai/flux_2/flux2_image_editing)
- [Seedream image generation](https://docs.byteplus.com/en/docs/modelark/image-generation-api)
- [Qwen image generation and editing](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/qwen-image-generation-and-editing-api-reference)
- [Grok multi-image editing](https://docs.x.ai/developers/model-capabilities/images/multi-image-editing)
- [Cloudflare Turnstile validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)
- [Cloudflare rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
