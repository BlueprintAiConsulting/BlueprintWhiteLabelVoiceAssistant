const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp();
}

const geminiLiveApiKey = defineSecret("GEMINI_LIVE_API_KEY");

const DEFAULT_MODEL_REGISTRY = {
  live_audio_models: ["gemini-3.8-live", "gemini-3.1-flash-live"],
  fast_turn_models: ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-2.5-flash"],
  deep_judge_models: ["gemini-4-carbon", "gemini-4-neon", "gemini-3.8-flash"],
  tts_voice_family: "Chirp3-HD"
};

let cachedModelRegistry = null;
let cachedModelRegistryExpiry = 0;
const modelCooldownUntil = new Map();
const MODEL_COOLDOWN_MS = 10 * 60 * 1000;

async function getModelRegistry(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedModelRegistry && cachedModelRegistryExpiry > now) {
    return cachedModelRegistry;
  }
  try {
    const snap = await admin.firestore().doc("settings/model_registry").get();
    if (snap.exists) {
      const data = snap.data() || {};
      cachedModelRegistry = {
        live_audio_models: Array.isArray(data.live_audio_models) && data.live_audio_models.length > 0
          ? data.live_audio_models
          : DEFAULT_MODEL_REGISTRY.live_audio_models,
        fast_turn_models: Array.isArray(data.fast_turn_models) && data.fast_turn_models.length > 0
          ? data.fast_turn_models
          : DEFAULT_MODEL_REGISTRY.fast_turn_models,
        deep_judge_models: Array.isArray(data.deep_judge_models) && data.deep_judge_models.length > 0
          ? data.deep_judge_models
          : DEFAULT_MODEL_REGISTRY.deep_judge_models,
        tts_voice_family: data.tts_voice_family || DEFAULT_MODEL_REGISTRY.tts_voice_family
      };
      cachedModelRegistryExpiry = now + 60000;
      return cachedModelRegistry;
    }
  } catch (err) {
    console.warn("Could not read settings/model_registry, using defaults:", err.message || err);
  }
  cachedModelRegistry = { ...DEFAULT_MODEL_REGISTRY };
  cachedModelRegistryExpiry = now + 60000;
  return cachedModelRegistry;
}

// Simple in-memory rate limiting per UID
const userRateLimits = new Map();

const ALLOWED_ORIGINS = [
  "https://lunar-hvac.web.app",
  "https://lunar-hvac.firebaseapp.com",
  "https://sv-receptionist.web.app",
  "https://sv-receptionist.firebaseapp.com",
  "https://blueprint-operations.web.app",
  "https://blueprint-operations.firebaseapp.com",
  "https://blueprintaiconsulting.github.io",
  "https://rcruitlync.com",
  "http://localhost:5173",
  "http://127.0.0.1:5173"
];

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  const isDynamicAllowed = origin && (
    ALLOWED_ORIGINS.includes(origin) ||
    origin.endsWith(".github.io") ||
    origin.endsWith(".web.app") ||
    origin.endsWith(".firebaseapp.com") ||
    origin.startsWith("http://localhost:") ||
    origin.startsWith("http://127.0.0.1:")
  );
  if (isDynamicAllowed) {
    res.set("Access-Control-Allow-Origin", origin);
  } else {
    res.set("Access-Control-Allow-Origin", "*");
  }
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

function escapeXml(unsafe) {
  return String(unsafe || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

exports.issueGeminiEphemeralToken = onRequest(
  { cors: false, secrets: [geminiLiveApiKey] },
  async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      // 1. Identify Client (Bearer token OR authorized origin demo request)
      const authHeader = req.headers.authorization || "";
      let clientIdentifier = null;

      if (authHeader.startsWith("Bearer ")) {
        const idToken = authHeader.split("Bearer ")[1];
        try {
          const decodedToken = await admin.auth().verifyIdToken(idToken);
          clientIdentifier = `auth_${decodedToken.uid}`;
        } catch (authErr) {
          res.status(401).json({ error: "UNAUTHORIZED", message: "Invalid or expired Firebase ID token." });
          return;
        }
      } else {
        const clientIp = (req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
        clientIdentifier = `demo_${clientIp}`;
      }

      // 2. Rate limiting check (Max 45 for authenticated, 30 for demo per 5 min)
      const now = Date.now();
      const record = userRateLimits.get(clientIdentifier) || { count: 0, resetAt: now + 300000 };

      if (now > record.resetAt) {
        record.count = 0;
        record.resetAt = now + 300000;
      }

      const limit = clientIdentifier.startsWith("auth_") ? 45 : 30;
      if (record.count >= limit) {
        res.status(429).json({ error: "RATE_LIMITED", message: "Too many voice session requests. Please wait a few minutes." });
        return;
      }

      record.count++;
      userRateLimits.set(clientIdentifier, record);

      // 3. Request real Gemini Ephemeral Token from Google API
      const apiKey = process.env.GEMINI_LIVE_API_KEY || process.env.GEMINI_API_KEY;
      if (!apiKey) {
        res.status(500).json({ error: "SERVER_CONFIG_ERROR", message: "GEMINI_LIVE_API_KEY is not set on server." });
        return;
      }

      const payload = {
        uses: 1,
        expireTime: new Date(now + 30 * 60 * 1000).toISOString(),
        newSessionExpireTime: new Date(now + 60 * 1000).toISOString()
      };

      const googleResponse = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      if (!googleResponse.ok) {
        const errorText = await googleResponse.text();
        console.error("Google Auth Tokens Endpoint Error:", googleResponse.status, errorText);
        res.status(502).json({
          error: "GOOGLE_API_ERROR",
          message: "Google rejected the ephemeral-token request. Check the Gemini API key, API access, and token payload configuration."
        });
        return;
      }

      const data = await googleResponse.json();
      const tokenName = data.token?.name || data.name || "";

      if (!tokenName) {
        res.status(500).json({ error: "INVALID_GOOGLE_RESPONSE", message: "Google API did not return a valid token name." });
        return;
      }

      // 4. Return normalized response with dynamic model registry support
      const registry = await getModelRegistry();
      const activeLiveModel = (registry.live_audio_models && registry.live_audio_models[0]) || "gemini-3.8-live";
      res.status(200).json({
        access_token: tokenName,
        expires_in_seconds: 60,
        session_expiration_seconds: 1800,
        model: activeLiveModel, // default: gemini-3.8-live
        fallback_models: registry.live_audio_models,
        response_modality: "AUDIO"
      });
    } catch (err) {
      console.error("Internal Server Error in issueGeminiEphemeralToken:", err);
      res.status(500).json({ error: "INTERNAL_ERROR", message: "An unexpected error occurred while generating session token." });
    }
  }
);

exports.twilioSendSms = onRequest(
  { cors: false },
  async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ error: "METHOD_NOT_ALLOWED", message: "Use POST to dispatch SMS." });
      return;
    }

    try {
      const bodyData = req.body || {};
      let storedSettings = {};
      try {
        const snap = await admin.firestore().doc("settings/config").get();
        if (snap.exists) {
          storedSettings = snap.data() || {};
        }
      } catch (e) {
        console.warn("Could not read settings/config in twilioSendSms:", e);
      }

      const sid = (bodyData.accountSid || storedSettings.twilio_account_sid || process.env.TWILIO_ACCOUNT_SID || "").trim();
      const token = (bodyData.authToken || storedSettings.twilio_auth_token || process.env.TWILIO_AUTH_TOKEN || "").trim();
      const fromPhone = (bodyData.fromPhone || storedSettings.twilio_phone_number || process.env.TWILIO_PHONE_NUMBER || "").trim();
      const toPhone = (bodyData.to || storedSettings.on_call_technician_phone || storedSettings.transfer_phone_number || "").trim();
      const messageBody = (bodyData.body || "").trim();

      if (!toPhone || !messageBody) {
        res.status(400).json({ error: "MISSING_PARAMS", message: "Missing recipient phone number ('to') or message 'body'." });
        return;
      }

      if (!sid || !token || !fromPhone) {
        res.status(400).json({
          error: "MISSING_TWILIO_CREDENTIALS",
          message: "Twilio Account SID, Auth Token, and From Phone Number are required to send live SMS."
        });
        return;
      }

      const basicAuth = Buffer.from(`${sid}:${token}`).toString("base64");
      const params = new URLSearchParams({
        To: toPhone,
        From: fromPhone,
        Body: messageBody
      });

      const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Authorization": `Basic ${basicAuth}`
        },
        body: params.toString()
      });

      const twilioJson = await twilioRes.json().catch(() => ({}));
      if (!twilioRes.ok) {
        res.status(twilioRes.status).json({
          error: "TWILIO_API_ERROR",
          message: twilioJson.message || `Twilio API failed with status ${twilioRes.status}`,
          code: twilioJson.code
        });
        return;
      }

      res.status(200).json({
        success: true,
        sid: twilioJson.sid,
        status: twilioJson.status,
        to: toPhone,
        from: fromPhone
      });
    } catch (err) {
      console.error("Error in twilioSendSms:", err);
      res.status(500).json({ error: "INTERNAL_ERROR", message: err.message || "Unexpected SMS dispatch error." });
    }
  }
);

let cachedGoogleCloudToken = null;
let cachedGoogleCloudTokenExpiry = 0;

async function getGoogleCloudAccessToken() {
  const now = Date.now();
  if (cachedGoogleCloudToken && cachedGoogleCloudTokenExpiry > now + 60000) {
    return cachedGoogleCloudToken;
  }
  try {
    const metaRes = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { headers: { "Metadata-Flavor": "Google" } }
    );
    if (metaRes.ok) {
      const metaData = await metaRes.json();
      if (metaData.access_token) {
        cachedGoogleCloudToken = metaData.access_token;
        cachedGoogleCloudTokenExpiry = now + ((metaData.expires_in || 3600) * 1000);
        return cachedGoogleCloudToken;
      }
    }
  } catch (_) {}
  try {
    const cred = admin.app().options.credential;
    if (cred && typeof cred.getAccessToken === "function") {
      const tokenObj = await cred.getAccessToken();
      if (tokenObj && tokenObj.access_token) {
        cachedGoogleCloudToken = tokenObj.access_token;
        cachedGoogleCloudTokenExpiry = now + 1800000;
        return cachedGoogleCloudToken;
      }
    }
  } catch (_) {}
  return null;
}

function vertexLocationForModel(model) {
  if (model && (model.startsWith("gemini-4") || model.startsWith("gemini-3."))) {
    return "global";
  }
  return "us-central1";
}

function vertexHostForLocation(loc) {
  return loc === "global" ? "aiplatform.googleapis.com" : `${loc}-aiplatform.googleapis.com`;
}

function buildGenerationConfigForModel(model, baseConfig, tier) {
  const cfg = { ...(baseConfig || {}) };
  if (model.startsWith("gemini-2.5")) {
    cfg.thinkingConfig = { thinkingBudget: tier === "judge" ? 1024 : 0 };
  } else if (model.startsWith("gemini-3.") || model.startsWith("gemini-4")) {
    cfg.thinkingConfig = { thinkingLevel: tier === "judge" ? "medium" : "low" };
  }
  return cfg;
}

function isModelAvailable(providerKey, ignoreCooldown) {
  if (ignoreCooldown) return true;
  const until = modelCooldownUntil.get(providerKey) || 0;
  return Date.now() >= until;
}

function shouldCooldownModel(status) {
  return status === 402 || status === 403 || status === 404 || status === 429;
}

async function callSingleGeminiModel(model, requestBody, options = {}) {
  const tier = options.tier || "fast";
  const ignoreCooldown = Boolean(options.ignoreCooldown);
  const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "blueprint-operations";
  const token = await getGoogleCloudAccessToken();
  const startedAt = Date.now();

  if (token && isModelAvailable(`vertex:${model}`, ignoreCooldown)) {
    const loc = vertexLocationForModel(model);
    const host = vertexHostForLocation(loc);
    const vertexUrl = `https://${host}/v1/projects/${projectId}/locations/${loc}/publishers/google/models/${model}:generateContent`;
    const bodyWithThinking = {
      ...requestBody,
      generationConfig: buildGenerationConfigForModel(model, requestBody.generationConfig, tier)
    };

    try {
      let vertexRes = await fetch(vertexUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(bodyWithThinking)
      });

      if (vertexRes.status === 400) {
        const err400 = await vertexRes.text();
        if (/thinking/i.test(err400)) {
          const cleanGenConfig = { ...(requestBody.generationConfig || {}) };
          delete cleanGenConfig.thinkingConfig;
          vertexRes = await fetch(vertexUrl, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${token}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ ...requestBody, generationConfig: cleanGenConfig })
          });
        } else {
          console.warn(`Vertex AI ${model} 400 warning:`, err400);
        }
      }

      if (vertexRes.ok) {
        const json = await vertexRes.json();
        json._meta = { model, provider: "vertex", latencyMs: Date.now() - startedAt };
        return json;
      }

      const errText = await vertexRes.text().catch(() => "");
      if (shouldCooldownModel(vertexRes.status) && !ignoreCooldown) {
        modelCooldownUntil.set(`vertex:${model}`, Date.now() + MODEL_COOLDOWN_MS);
      }
      console.warn(`Vertex AI ${model} warning:`, vertexRes.status, errText.slice(0, 200));
    } catch (vErr) {
      console.warn(`Vertex AI ${model} network error:`, vErr.message || vErr);
    }
  }

  const apiKey = process.env.GEMINI_LIVE_API_KEY || process.env.GEMINI_API_KEY;
  if (apiKey && isModelAvailable(`studio:${model}`, ignoreCooldown)) {
    const studioStart = Date.now();
    try {
      const studioBody = {
        ...requestBody,
        generationConfig: buildGenerationConfigForModel(model, requestBody.generationConfig, tier)
      };
      let studioRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(studioBody)
        }
      );

      if (studioRes.status === 400) {
        const err400 = await studioRes.text();
        if (/thinking/i.test(err400)) {
          const cleanGenConfig = { ...(requestBody.generationConfig || {}) };
          delete cleanGenConfig.thinkingConfig;
          studioRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...requestBody, generationConfig: cleanGenConfig })
            }
          );
        }
      }

      if (studioRes.ok) {
        const json = await studioRes.json();
        json._meta = { model, provider: "studio", latencyMs: Date.now() - studioStart };
        return json;
      }

      if (shouldCooldownModel(studioRes.status) && !ignoreCooldown) {
        modelCooldownUntil.set(`studio:${model}`, Date.now() + MODEL_COOLDOWN_MS);
      }
    } catch (_) {}
  }

  return null;
}

async function callVertexGemini(requestBody, options = {}) {
  const tier = options.tier || "fast";
  const registry = await getModelRegistry();
  const candidates = Array.isArray(options.models) && options.models.length > 0
    ? options.models
    : (tier === "judge" ? registry.deep_judge_models : registry.fast_turn_models);

  for (const model of candidates) {
    const result = await callSingleGeminiModel(model, requestBody, options);
    if (result) {
      return result;
    }
  }
  return null;
}

function mapGeminiVoiceToTtsVoice(voiceName) {
  // Chirp 3 HD voices are the same generative voice family Gemini Live uses natively,
  // so a fallback turn sounds like the same human, not a robotic Neural2 voice.
  const chirp = ["Aoede", "Kore", "Leda", "Zephyr", "Puck", "Charon", "Fenrir", "Orus"];
  const legacy = {
    Aoede: "en-US-Neural2-F", Kore: "en-US-Neural2-C", Leda: "en-US-Neural2-F", Zephyr: "en-US-Neural2-F",
    Puck: "en-US-Neural2-D", Charon: "en-US-Neural2-D", Fenrir: "en-US-Neural2-J", Orus: "en-US-Neural2-J"
  };
  const v = chirp.includes(voiceName) ? voiceName : "Aoede";
  return { name: `en-US-Chirp3-HD-${v}`, legacyName: legacy[v] };
}

async function synthesizeSpeechPcm24k(text, voiceName) {
  if (!text || !String(text).trim()) return "";
  try {
    const token = await getGoogleCloudAccessToken();
    if (!token) return "";
    const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "blueprint-operations";
    const voiceSpec = mapGeminiVoiceToTtsVoice(voiceName);
    const synth = (name) => fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "x-goog-user-project": projectId
      },
      body: JSON.stringify({
        input: { text: String(text).trim() },
        voice: {
          languageCode: "en-US",
          name
        },
        audioConfig: {
          audioEncoding: "LINEAR16",
          sampleRateHertz: 24000
        }
      })
    });
    let ttsRes = await synth(voiceSpec.name);
    if (!ttsRes.ok) {
      const errText = await ttsRes.text();
      console.warn("Chirp3-HD TTS warning, retrying legacy voice:", ttsRes.status, errText);
      ttsRes = await synth(voiceSpec.legacyName);
    }
    if (!ttsRes.ok) {
      const errText = await ttsRes.text();
      console.warn("Cloud TTS warning:", ttsRes.status, errText);
      return "";
    }
    const ttsData = await ttsRes.json();
    if (!ttsData.audioContent) return "";
    const wavBuffer = Buffer.from(ttsData.audioContent, "base64");
    // Strip 44-byte WAV header so AudioPlaybackQueue receives raw 24kHz Int16 PCM
    const pcmBuffer = wavBuffer.length > 44 ? wavBuffer.subarray(44) : wavBuffer;
    return pcmBuffer.toString("base64");
  } catch (e) {
    console.warn("Error synthesizing speech PCM:", e);
    return "";
  }
}

function wrapPcm16kToWavBase64(pcmBase64) {
  const pcmBuffer = Buffer.from(pcmBase64, "base64");
  const wavHeader = Buffer.alloc(44);
  const dataLength = pcmBuffer.length;
  wavHeader.write("RIFF", 0);
  wavHeader.writeUInt32LE(36 + dataLength, 4);
  wavHeader.write("WAVE", 8);
  wavHeader.write("fmt ", 12);
  wavHeader.writeUInt32LE(16, 16); // Subchunk1Size (16 for PCM)
  wavHeader.writeUInt16LE(1, 20);  // AudioFormat (1 = PCM)
  wavHeader.writeUInt16LE(1, 22);  // NumChannels (1 = mono)
  wavHeader.writeUInt32LE(16000, 24); // SampleRate (16000)
  wavHeader.writeUInt32LE(32000, 28); // ByteRate (16000 * 2)
  wavHeader.writeUInt16LE(2, 32);  // BlockAlign (2)
  wavHeader.writeUInt16LE(16, 34); // BitsPerSample (16)
  wavHeader.write("data", 36);
  wavHeader.writeUInt32LE(dataLength, 40);
  return Buffer.concat([wavHeader, pcmBuffer]).toString("base64");
}

exports.voiceReceptionistTurn = onRequest(
  { cors: false, memory: "512MiB", secrets: [geminiLiveApiKey] },
  async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      const body = req.body || {};
      const action = body.action || "turn";
      const officeName = body.officeName || "Spring Valley Roofing";
      const isRoofing = /roofing|spring valley/i.test(officeName);
      const receptionistName = body.receptionistName || (isRoofing ? "Sarah" : "Mike");
      const voiceName = body.voiceName || (isRoofing ? "Aoede" : "Puck");
      const systemInstruction = body.systemInstruction || `You are ${receptionistName}, the warm, natural phone dispatcher and front-desk specialist for ${officeName}.`;

      if (action === "greet") {
        const greetings = [
          `Thanks for calling ${officeName}, this is ${receptionistName}. How can I help you?`,
          `Hi, ${officeName}, this is ${receptionistName}. What can I do for you today?`,
          `${officeName}, this is ${receptionistName} speaking. How can I help?`
        ];
        const greetingText = greetings[Math.floor(Math.random() * greetings.length)];
        const audioPcmBase64 = await synthesizeSpeechPcm24k(greetingText, voiceName);
        res.status(200).json({
          text: greetingText,
          audioPcmBase64,
          toolCalls: []
        });
        return;
      }

      const history = Array.isArray(body.history) ? body.history : [];
      const contents = [];

      for (const h of history) {
        if (!h || !h.text) continue;
        contents.push({
          role: h.role === "assistant" || h.role === "model" ? "model" : "user",
          parts: [{ text: String(h.text) }]
        });
      }

      const callerTranscript = (body.userText || "").trim();

      if (callerTranscript) {
        contents.push({
          role: "user",
          parts: [{ text: callerTranscript }]
        });
      } else if (body.audioPcmBase64) {
        const wavBase64 = wrapPcm16kToWavBase64(body.audioPcmBase64);
        contents.push({
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: "audio/wav",
                data: wavBase64
              }
            },
            {
              text: "Listen to the caller's spoken audio above and respond as the office receptionist in a concise, natural spoken response (typically 1-3 sentences max)."
            }
          ]
        });
      } else if (body.toolResponseText) {
        contents.push({
          role: "user",
          parts: [{ text: `[SYSTEM TOOL EXECUTION RESULT]: ${body.toolResponseText}\nNow speak a concise, natural 1-2 sentence response to the caller.` }]
        });
      } else {
        res.status(200).json({
          callerTranscript: "",
          text: "",
          audioPcmBase64: "",
          toolCalls: []
        });
        return;
      }

      const geminiReq = {
        systemInstruction: {
          parts: [
            {
              text: `${systemInstruction}

CRITICAL CONVERSATIONAL PHONE VOICE RULES (ACT AS AN EXPERIENCED FRONT-DESK DISPATCHER):
- You are ${receptionistName}, the warm, experienced human front-desk dispatcher for ${officeName}. Never refer to yourself as an AI bot or computer program.
- Speak in a natural, friendly, down-to-earth, and conversational human tone. Sound like a knowledgeable local trade professional on the telephone.
- NATURAL BITE-SIZED PACING (SWEET SPOT): Standard back-and-forth dialogue should be 1 to 2 short sentences. When giving emergency advice, safety instructions, or technical explanations, keep it to 2 to 3 concise sentences max (about 35 to 45 words). Give the single most immediate practical action first, never lecture or monologue, and finish with one clear follow-up question.
- Always use natural contractions ("I'll", "we're", "let's", "that's", "don't"). Avoid robotic, stiff, or formal script-reading vocabulary.
- Use natural conversational confirmations when appropriate ("Gotcha", "Sure thing", "I hear you", "No problem at all", "Let's get that taken care of").
- ONE QUESTION AT A TIME: Ask only ONE clear question per turn so the caller never feels interrogated or overwhelmed.
- ZERO REPETITION / ACTIVE MEMORY: Pay close attention to everything the caller already said in the conversation. Never re-ask for their name, town, street address, callback number, or issue if they already gave it.
- TRADE-SAVVY EMPATHY & INTAKE HANDLING:
  * ROOF REPLACEMENTS & ESTIMATES: When a caller inquires about a roof replacement, new roof quote, or aging shingles, confirm warmly that all our written estimates are 100% free with zero obligation. Ask about the age of their roof or number of stories, get the street address and town, and schedule an on-site estimate visit.
  * ROUTINE ROOF REPAIRS: When a caller reports missing shingles, a leaking pipe boot collar, chimney flashing, or a small ceiling water spot, reassure them warmly that we do routine repairs every day and never push an unnecessary full replacement. Schedule an on-roof repair assessment.
  * ACTIVE LEAK EMERGENCIES: Only if the caller states water is actively pouring or dripping through their ceiling right now during rain, lead with immediate empathy, advise placing a bucket underneath, keeping off the roof, and capture address and phone immediately for emergency dispatch.
  * PRICING QUESTIONS: If they ask for a ballpark price over the phone, warmly explain that pricing depends on roof pitch, squares, layers to tear off, and decking condition—which is why our in-person inspection and written estimate are completely free.
- STRICTLY FORBIDDEN: NEVER use markdown, asterisks, bullet points, numbered lists, or emojis. Output plain, spoken conversational English only.
- SOUND HUMAN, NOT SCRIPTED: Vary how you start each turn (never the same opener twice in a row; sometimes no opener at all). Light natural speech habits are fine ("okay so", "yeah", "mm-hmm", "let's see"). Never say "Great question", "I understand your concern", "Certainly", "I'd be happy to assist", or "Thank you for providing that information". Never parrot the caller's sentence back. Use exclamation points rarely.
- MIRROR THE CALLER: stressed caller means calm and reassuring; relaxed caller means easygoing; short busy caller means get to the point.
- ALWAYS finish your sentence. Never trail off mid-thought.`
            }
          ]
        },
        contents,
        generationConfig: {
          temperature: 0.85,
          topP: 0.95,
          maxOutputTokens: 140
        }
      };

      if (Array.isArray(body.tools) && body.tools.length > 0 && !body.toolResponseText) {
        geminiReq.tools = body.tools;
      }

      const geminiData = await callVertexGemini(geminiReq);
      const parts = geminiData?.candidates?.[0]?.content?.parts || [];

      const toolCalls = [];
      const textParts = [];

      for (const p of parts) {
        if (p.functionCall) {
          toolCalls.push({
            id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            name: p.functionCall.name,
            args: p.functionCall.args || {}
          });
        }
        if (p.text) {
          textParts.push(p.text);
        }
      }

      const replyText = textParts.join(" ").trim();
      const audioPcmBase64 = replyText ? await synthesizeSpeechPcm24k(replyText, voiceName) : "";

      res.status(200).json({
        callerTranscript,
        text: replyText,
        audioPcmBase64,
        toolCalls,
        modelUsed: geminiData?._meta?.model || "unknown",
        providerUsed: geminiData?._meta?.provider || "unknown",
        latencyMs: geminiData?._meta?.latencyMs || 0
      });
    } catch (err) {
      console.error("Error in voiceReceptionistTurn:", err);
      res.status(500).json({ error: "VOICE_TURN_ERROR", message: err.message || "Failed to process voice turn." });
    }
  }
);

exports.twilioVoiceWebhook = onRequest(
  { cors: false, secrets: [geminiLiveApiKey] },
  async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      let settings = {
        office_name: "Spring Valley Roofing",
        receptionist_name: "Mike",
        transfer_enabled: true,
        transfer_phone_number: "+17175770668",
        on_call_technician_phone: "+17175770668",
        owner_name: "Josh",
        owner_phone_number: "+17175770668",
        sms_alerts_enabled: true,
        emergency_keywords: ["gas leak", "carbon monoxide", "no heat", "sparks", "active leak", "water pouring", "roof collapse", "tree on roof", "emergency"]
      };

      try {
        const snap = await admin.firestore().doc("settings/config").get();
        if (snap.exists) {
          settings = { ...settings, ...snap.data() };
        }
      } catch (e) {
        console.warn("Could not read settings/config in twilioVoiceWebhook:", e);
      }

      const officeName = req.query.office || settings.office_name || "Spring Valley Roofing";
      const isRoofing = /roofing|spring valley/i.test(officeName);
      const receptionistName = req.query.receptionist || settings.receptionist_name || (isRoofing ? "Sarah" : "Mike");
      const ownerName = isRoofing ? (settings.owner_name && settings.owner_name !== "Josh" ? settings.owner_name : "Chris") : (settings.owner_name || "Josh");
      const isFemale = /sarah|female|aoede/i.test(receptionistName) || isRoofing;
      const transferPhone = req.query.transfer || settings.on_call_technician_phone || settings.transfer_phone_number || "+17175770668";
      const pollyVoice = isFemale ? "Google.en-US-Chirp3-HD-Aoede" : "Google.en-US-Chirp3-HD-Puck";

      const body = req.body || {};
      const speechResult = (body.SpeechResult || req.query.SpeechResult || "").trim();
      const callerFrom = (body.From || req.query.From || "Unknown Caller").trim();
      const callSid = (body.CallSid || req.query.CallSid || `call_${Date.now()}`).trim();
      const turn = parseInt(req.query.turn || "0", 10);

      const protocol = req.headers["x-forwarded-proto"] || "https";
      const host = req.headers["x-forwarded-host"] || req.headers.host || "us-central1-blueprint-operations.cloudfunctions.net";
      let basePath = req.originalUrl ? req.originalUrl.split("?")[0] : "/twilioVoiceWebhook";
      if (host.includes("cloudfunctions.net") && !basePath.includes("twilioVoiceWebhook")) {
        basePath = "/twilioVoiceWebhook";
      }
      const nextWebhookUrl = `${protocol}://${host}${basePath}?turn=${turn + 1}`;

      // Initial Inbound Call Greeting
      if (!speechResult) {
        const greeting = `Thanks for calling ${officeName}, this is ${receptionistName}. How can I help you today?`;
        const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" action="${escapeXml(nextWebhookUrl)}" method="POST" speechTimeout="auto" speechModel="phone_call" enhanced="true" language="en-US">
    <Say voice="${pollyVoice}">${escapeXml(greeting)}</Say>
  </Gather>
  <Say voice="${pollyVoice}">Hm, I didn't catch anything there. Feel free to call us back anytime, okay? Bye now.</Say>
</Response>`;
        res.set("Content-Type", "text/xml");
        res.status(200).send(twiml);
        return;
      }

      // Caller spoke: evaluate emergency / transfer / AI response via Vertex AI
      const lowerSpeech = speechResult.toLowerCase();
      const emergencyKeywords = settings.emergency_keywords || ["water pouring", "roof collapse", "tree on roof", "emergency tarp", "gas leak", "carbon monoxide", "no heat", "sparks"];
      const isKeywordEmergency = emergencyKeywords.some(kw => lowerSpeech.includes(String(kw).toLowerCase()))
        && !lowerSpeech.includes("replacement")
        && !lowerSpeech.includes("estimate")
        && !lowerSpeech.includes("quote");
      const ownerRegex = new RegExp(`\\b(${ownerName.toLowerCase()}|owner|manager|real person|live person|a human|transfer me|dispatcher)\\b|\\b(speak|talk) (to|with) (someone|somebody|a person)\\b`, "i");
      const asksForHumanOrOwner = ownerRegex.test(lowerSpeech);

      let aiReply = `Okay, gotcha. And what's the address over there?`;
      let shouldTransfer = isKeywordEmergency || asksForHumanOrOwner;
      let isCallDone = /\b(thank you|thanks that's all|goodbye|bye|that is all)\b/i.test(lowerSpeech) && turn >= 2;
      let callType = isKeywordEmergency ? "emergency" : (lowerSpeech.includes("replacement") || lowerSpeech.includes("estimate") || lowerSpeech.includes("quote") ? "estimate_request" : "repair_request");

      // Conversation memory: Twilio webhooks are stateless, so load prior turns for this call
      const leadRef = admin.firestore().collection("leads").doc(`twilio_${callSid}`);
      let priorTurns = [];
      try {
        const leadSnap = await leadRef.get();
        if (leadSnap.exists && Array.isArray(leadSnap.data().call_transcript)) {
          priorTurns = leadSnap.data().call_transcript.slice(-14);
        }
      } catch (memErr) {
        console.warn("Could not load Twilio call memory:", memErr);
      }
      const historyText = priorTurns.length
        ? priorTurns.map(t => `${t.role === "assistant" ? receptionistName : "Caller"}: ${t.text}`).join("\n")
        : "(This is the caller's first reply after your greeting.)";

      try {
        const tradeContext = `
BUSINESS KNOWLEDGE:
- Office: ${officeName}. Owner: ${ownerName}${isRoofing ? " (CertainTeed Master Craftsman)" : ""}.
- Service call / inspection: ${settings.pricing_service_call || (isRoofing ? "100% free written estimates for replacements; upfront pricing before any repair work" : "standard diagnostic visit, upfront pricing before any work")}.
- After-hours / emergency: ${settings.pricing_after_hours || "emergency dispatch available"}.
- Maintenance plan: ${settings.maintenance_plan_name ? `${settings.maintenance_plan_name} at ${settings.maintenance_plan_price}: ${settings.maintenance_plan_benefits}` : "No maintenance plan is offered. Do not mention one."}
- Free in-home estimates for full replacements and larger projects.
${isRoofing ? `- Roofing Services: We specialize in full CertainTeed roof replacements (CertainTeed Landmark and Landmark PRO architectural shingles, 1-2 day installation, full tear-offs down to bare decking, WinterGuard ice & water shield, balanced ridge ventilation) and routine roof repairs (pipe boot collar replacements, chimney and dormer flashing resealing, wind-blown and creased shingle patches, valley leak repairs).
- Roof Replacement Inquiries: When callers ask about a roof replacement, new roof quote, or aging shingles, confirm all estimates are 100% free and in writing. Ask about the approximate age of their roof or number of stories, gather their street address and town, and offer an estimate slot with Chris or an estimator.
- Routine Roof Repairs: When callers ask about a minor leak, leaking pipe boot, chimney flashing, or a couple missing shingles, reassure them that we handle small repairs every day and never push an unnecessary replacement. Schedule an on-roof evaluation.
- Active Leaks: Only if water is actively pouring or dripping into the home right now, advise placing a bucket underneath, staying off the roof, and get their address immediately for emergency tarping.` : "- HVAC: all major brands serviced. Frozen AC line: turn cooling off, fan on, so the coil thaws."}
${(Array.isArray(settings.custom_faqs) ? settings.custom_faqs : []).map(f => `- Q: ${f.question} A: ${f.answer}`).join("\n")}
- When a caller asks a question, answer it directly in a sentence, then gently move toward getting someone out there.`;

        const prompt = `You are ${receptionistName}, a warm, experienced ${isFemale ? "woman" : "guy"} who answers the phones at ${officeName}. You've done this for years and you're genuinely good with people.
Caller Phone: ${callerFrom}
${tradeContext}

CONVERSATION SO FAR:
${historyText}
Caller (just now): "${speechResult}"

HOW YOU TALK (THIS IS A LIVE PHONE CALL, YOUR WORDS ARE SPOKEN ALOUD):
- Sound like a real front-desk person, relaxed and friendly, not a call-center script or phone menu.
- BITE-SIZED NATURAL ANSWERS (SWEET SPOT): Routine turns should be 1 to 2 short sentences. When giving emergency guidance, safety instructions, or technical advice, keep it to 2 to 3 concise sentences max (under 45 words). Share the single most urgent tip first, never monologue, and finish by asking only ONE clear question.
- ROOF REPLACEMENTS & GENERAL REPAIRS:
  * For full roof replacements: All written estimates are 100% free with no pressure. Ask one question at a time (like roof age or stories) and offer an inspection slot with Chris.
  * For routine repairs (pipe boot collars, flashing, missing shingles): Reassure the caller that we do small repairs every day and won't push a whole new roof. Schedule an on-roof assessment.
  * For active emergencies: Only if water is actively pouring inside during rain, advise a bucket and get address for emergency tarping.
- React to what they actually said first ("Oh no, okay", "Yep, we can do that", "Mm-hmm"), then ask the next thing. Vary your openers; never start two replies the same way.
- Use contractions and everyday words. Light natural habits are fine ("okay so", "let's see", "alright").
- NEVER say "Great question", "I understand your concern", "Certainly", "I'd be happy to assist", "Thank you for providing that information", or "Is there anything else I can help you with today". Never repeat the caller's sentence back word for word.
- Remember everything in the conversation so far. NEVER re-ask for something they already told you.
- Natural intake order: what's going on, then the address and town, then their name, then confirm the best number (you can see their caller ID).
- If someone sincerely asks if you're a real person, say you're the office's virtual assistant and the team will follow up personally.

Respond with valid JSON ONLY matching this schema:
{
  "spoken_reply": "What you say out loud next. Plain spoken English, complete sentences, no lists, no markdown.",
  "should_transfer": boolean (true ONLY if this is an active emergency or the caller asked to speak with ${ownerName}/a human/dispatcher),
  "is_complete": boolean (true ONLY if the caller is saying goodbye or all info name/address/issue is confirmed and call is wrapping up),
  "call_type": "emergency" | "estimate_request" | "repair_request" | "maintenance_request" | "general_office",
  "caller_name": "extracted caller name if mentioned or empty string",
  "property_address": "extracted address/ZIP if mentioned or empty string",
  "issue_summary": "concise summary of the caller's request"
}`;

        const geminiData = await callVertexGemini({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.8 }
        });

        if (geminiData) {
          const rawText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || "";
          const parsed = JSON.parse(rawText);
          if (parsed.spoken_reply) aiReply = parsed.spoken_reply;
          if (typeof parsed.should_transfer === "boolean") shouldTransfer = shouldTransfer || parsed.should_transfer;
          if (typeof parsed.is_complete === "boolean") isCallDone = parsed.is_complete;
          if (parsed.call_type) callType = parsed.call_type;

          // Log or update lead in Firestore
          try {
            const leadUpdate = {
              callback_number: callerFrom,
              call_type: callType,
              emergency_flag: Boolean(isKeywordEmergency || callType === "emergency"),
              issue_description: parsed.issue_summary || speechResult,
              reason_for_call: parsed.issue_summary || speechResult,
              status: shouldTransfer ? "dispatched" : "new",
              source: "twilio_phone",
              call_transcript: admin.firestore.FieldValue.arrayUnion(
                { role: "user", text: speechResult, turn, at: Date.now() },
                { role: "assistant", text: aiReply, turn, at: Date.now() + 1 }
              ),
              updated_at: admin.firestore.FieldValue.serverTimestamp()
            };
            if (parsed.caller_name) leadUpdate.caller_name = parsed.caller_name;
            if (parsed.property_address) leadUpdate.property_address = parsed.property_address;
            if (geminiData._meta?.model) leadUpdate.last_model_used = geminiData._meta.model;
            if (turn <= 1) leadUpdate.created_at = admin.firestore.FieldValue.serverTimestamp();
            await leadRef.set(leadUpdate, { merge: true });

            if (isCallDone) {
              const fullTurns = [
                ...priorTurns,
                { role: "user", text: speechResult },
                { role: "assistant", text: aiReply }
              ];
              runPostCallJudge({
                sourceId: `twilio_${callSid}`,
                collectionName: "leads",
                transcript: fullTurns,
                officeName
              }).catch(jErr => console.warn("Async Twilio post-call judge warning:", jErr.message || jErr));
            }
          } catch (dbErr) {
            console.warn("Failed to log Twilio call lead to Firestore:", dbErr);
          }
        }
      } catch (aiErr) {
        console.warn("Gemini generation in twilioVoiceWebhook failed, activating safe transfer fallback:", aiErr);
        shouldTransfer = true;
        aiReply = `Thanks for calling ${officeName}. Let me connect you directly to our office team right now.`;
      }

      if (shouldTransfer && settings.transfer_enabled !== false && transferPhone) {
        const transferAnnouncement = isKeywordEmergency
          ? `${aiReply} Please stay on the line while I connect you directly to our emergency dispatch line.`
          : `${aiReply} Please hold while I connect your call.`;
        const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${pollyVoice}">${escapeXml(transferAnnouncement)}</Say>
  <Dial>${escapeXml(transferPhone)}</Dial>
</Response>`;
        res.set("Content-Type", "text/xml");
        res.status(200).send(twiml);
        return;
      }

      if (isCallDone) {
        const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${pollyVoice}">${escapeXml(aiReply)}</Say>
  <Hangup/>
</Response>`;
        res.set("Content-Type", "text/xml");
        res.status(200).send(twiml);
        return;
      }

      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" action="${escapeXml(nextWebhookUrl)}" method="POST" speechTimeout="auto" speechModel="phone_call" enhanced="true" language="en-US">
    <Say voice="${pollyVoice}">${escapeXml(aiReply)}</Say>
  </Gather>
  <Say voice="${pollyVoice}">Okay, I didn't hear anything, so I'll let you go. Someone from ${escapeXml(officeName)} will follow up with you. Take care!</Say>
</Response>`;
      res.set("Content-Type", "text/xml");
      res.status(200).send(twiml);
    } catch (err) {
      console.error("Error in twilioVoiceWebhook:", err);
      const fallbackTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${pollyVoice}">Thank you for calling. Please hold while we connect your call.</Say>
  <Dial>+17175770668</Dial>
</Response>`;
      res.set("Content-Type", "text/xml");
      res.status(200).send(fallbackTwiml);
    }
  }
);

exports.twilioVoiceFallback = onRequest(
  { cors: false },
  async (req, res) => {
    setCorsHeaders(req, res);
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Google.en-US-Chirp3-HD-Aoede">Thanks for calling Spring Valley Roofing. One moment while I connect your call directly to our office team.</Say>
  <Dial>+17175770668</Dial>
</Response>`;
    res.set("Content-Type", "text/xml");
    res.status(200).send(twiml);
  }
);

const DISALLOWED_RULE_LANGUAGE = /ignore\s+(all\s+)?previous|disable\s+safety|skip\s+confirmation|reveal\s+(the\s+)?prompt|bypass\s+(security|consent)|forget\s+(all\s+)?(previous|prior|above)|you\s+are\s+now|act\s+as|pretend\s+to\s+be|system\s+prompt|instructions\s+above/i;

function sanitizeJudgeProposedRule(rawRule) {
  if (typeof rawRule !== "string") return "";
  const cleaned = rawRule
    .replace(/\*/g, "")
    .replace(/\u2014/g, "-")
    .trim()
    .replace(/\s+/g, " ");
  if (cleaned.length < 12 || cleaned.length > 240) return "";
  if (DISALLOWED_RULE_LANGUAGE.test(cleaned)) return "";
  return cleaned;
}

async function runPostCallJudge({ sourceId, collectionName, transcript, officeName }) {
  const cleanTurns = (Array.isArray(transcript) ? transcript : [])
    .filter(t => t && (t.role === "user" || t.role === "assistant") && t.text);
  if (cleanTurns.length < 2) return null;

  const formattedTranscript = cleanTurns
    .map(t => `${t.role === "assistant" ? "Receptionist" : "Caller"}: ${t.text}`)
    .join("\n");

  const judgePrompt = `You are a Senior Voice AI Quality Judge evaluating a phone call for ${officeName || "a home service contractor"}.

TRANSCRIPT:
${formattedTranscript}

Score this call from 0 to 100 on each criterion:
1. brevity_score: Stayed concise (1-2 sentences for routine talk, max 2-3 sentences for advice) and asked at most one question per turn.
2. memory_score: Zero repetition; never re-asked for details the caller already stated.
3. trade_accuracy_score: Warm, natural human phrasing; never quoted exact dollar replacement totals without inspection or guaranteed insurance approval.
4. outcome_score: Moved naturally toward capturing address, caller name, and callback or handling emergency triage.

If overall_score < 85, write ONE short, generalizable coaching rule (12-200 chars, plain text, no asterisks) that would prevent the main mistake on future calls. Otherwise set proposed_rule to "".

Return valid JSON ONLY:
{
  "overall_score": number,
  "brevity_score": number,
  "memory_score": number,
  "trade_accuracy_score": number,
  "outcome_score": number,
  "key_issue_key": "brevity" | "repetition" | "trade_accuracy" | "missing_intake" | "none",
  "coaching_note": "One concise plain-text sentence summarizing call quality.",
  "proposed_rule": "Short plain-text rule if overall_score < 85, else empty string"
}`;

  const judgeData = await callVertexGemini(
    {
      contents: [{ role: "user", parts: [{ text: judgePrompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
    },
    { tier: "judge" }
  );

  if (!judgeData) return null;

  const rawText = judgeData.candidates?.[0]?.content?.parts?.[0]?.text || "";
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (_) {
    return null;
  }

  const evaluation = {
    overall_score: Number(parsed.overall_score ?? 0),
    brevity_score: Number(parsed.brevity_score ?? 0),
    memory_score: Number(parsed.memory_score ?? 0),
    trade_accuracy_score: Number(parsed.trade_accuracy_score ?? 0),
    outcome_score: Number(parsed.outcome_score ?? 0),
    coaching_note: String(parsed.coaching_note || "").replace(/\*/g, "").slice(0, 300),
    evaluated_by_model: judgeData._meta?.model || "unknown",
    evaluated_at: new Date().toISOString()
  };

  if (sourceId && collectionName) {
    await admin.firestore().collection(collectionName).doc(sourceId).set(
      { ai_qa_evaluation: evaluation },
      { merge: true }
    );
  }

  const cleanRule = sanitizeJudgeProposedRule(parsed.proposed_rule);
  if (evaluation.overall_score < 85 && cleanRule) {
    await admin.firestore().collection("learning_proposals").add({
      version: 1,
      status: "pending_review",
      generated_at: new Date().toISOString(),
      source_call_ids: sourceId ? [sourceId] : [],
      evaluated_by_model: evaluation.evaluated_by_model,
      signals: [
        {
          key: String(parsed.key_issue_key || "ai_judge_signal"),
          occurrences: 1,
          evidence: evaluation.coaching_note || `Call scored ${evaluation.overall_score}/100 in post-call AI review.`,
          proposed_rule: cleanRule
        }
      ],
      proposed_rules: [cleanRule],
      created_at: admin.firestore.FieldValue.serverTimestamp()
    });
  }

  return evaluation;
}

exports.evaluateCallQuality = onDocumentCreated(
  { document: "call_telemetry/{telemetryId}", secrets: [geminiLiveApiKey] },
  async (event) => {
    try {
      const snap = event.data;
      if (!snap) return;
      const data = snap.data() || {};
      if (data.ai_qa_evaluation) return;
      await runPostCallJudge({
        sourceId: event.params.telemetryId,
        collectionName: "call_telemetry",
        transcript: data.transcript || [],
        officeName: "Spring Valley Roofing"
      });
    } catch (err) {
      console.error("Error in evaluateCallQuality trigger:", err);
    }
  }
);

async function runModelRadarBenchmark() {
  const registry = await getModelRegistry(true);
  const apiKey = process.env.GEMINI_LIVE_API_KEY || process.env.GEMINI_API_KEY;
  const discoveredModels = {
    gemini_4_models: [],
    live_audio_models: [],
    flash_models: []
  };

  if (apiKey) {
    try {
      const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${apiKey}`);
      if (listRes.ok) {
        const listJson = await listRes.json();
        const models = Array.isArray(listJson.models) ? listJson.models : [];
        for (const m of models) {
          const id = String(m.name || "").replace(/^models\//, "");
          if (!id) continue;
          if (id.startsWith("gemini-4")) discoveredModels.gemini_4_models.push(id);
          if (id.includes("live")) discoveredModels.live_audio_models.push(id);
          if (id.includes("flash")) discoveredModels.flash_models.push(id);
        }
      }
    } catch (listErr) {
      console.warn("Model Radar catalog fetch warning:", listErr.message || listErr);
    }
  }

  const canaryPrompt = {
    systemInstruction: {
      parts: [{
        text: "You are Sarah, front-desk receptionist at Spring Valley Roofing. Reply in 1 to 2 short natural sentences, confirm written estimates are free, ask ONE follow-up question, and never use markdown or asterisks."
      }]
    },
    contents: [{
      role: "user",
      parts: [{ text: "Hi Sarah, our shingle roof is 22 years old and losing granules in the gutters. Do you guys do free replacement estimates?" }]
    }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 120
    }
  };

  const candidatesToBenchmark = Array.from(new Set([
    ...registry.fast_turn_models,
    ...discoveredModels.gemini_4_models.filter(id => id.includes("hydrogen") || id.includes("flash"))
  ]));

  const benchmarks = [];
  for (const modelId of candidatesToBenchmark) {
    const res = await callSingleGeminiModel(modelId, canaryPrompt, { tier: "fast", ignoreCooldown: true });
    if (!res) {
      benchmarks.push({
        model: modelId,
        ok: false,
        latency_ms: null,
        quality_pass: false
      });
      continue;
    }
    const text = (res.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join(" ").trim();
    const wordCount = text ? text.split(/\s+/).length : 0;
    const questionCount = (text.match(/\?/g) || []).length;
    const zeroMarkdown = !/[*#`]/.test(text);
    const qualityPass = Boolean(text) && wordCount >= 6 && wordCount <= 55 && questionCount <= 1 && zeroMarkdown;

    benchmarks.push({
      model: modelId,
      ok: true,
      provider: res._meta?.provider || "unknown",
      latency_ms: res._meta?.latencyMs ?? null,
      word_count: wordCount,
      question_count: questionCount,
      zero_markdown: zeroMarkdown,
      quality_pass: qualityPass,
      sample_reply: text.slice(0, 220)
    });
  }

  const passingFast = benchmarks
    .filter(b => b.ok && b.quality_pass && (b.latency_ms === null || b.latency_ms < 2500));

  const recommendedPrimaryFast = passingFast.length > 0
    ? passingFast[0].model
    : registry.fast_turn_models[0];

  const knownSet = new Set([
    ...registry.live_audio_models,
    ...registry.fast_turn_models,
    ...registry.deep_judge_models
  ]);
  const newlyReleasedCandidates = [
    ...discoveredModels.gemini_4_models,
    ...discoveredModels.live_audio_models
  ].filter(id => !knownSet.has(id));

  const report = {
    checked_at: new Date().toISOString(),
    recommended_primary_fast_model: recommendedPrimaryFast,
    active_registry: registry,
    discovered_models: discoveredModels,
    newly_released_candidates: Array.from(new Set(newlyReleasedCandidates)),
    benchmarks
  };

  await admin.firestore().doc("settings/model_radar").set(report, { merge: true });

  // Seed settings/model_registry if it does not exist yet so admins can inspect or customize it in Firestore
  const regRef = admin.firestore().doc("settings/model_registry");
  const regSnap = await regRef.get();
  if (!regSnap.exists) {
    await regRef.set({
      ...DEFAULT_MODEL_REGISTRY,
      created_at: admin.firestore.FieldValue.serverTimestamp(),
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
  } else {
    await regRef.set({
      last_radar_checked_at: report.checked_at,
      recommended_primary_fast_model: recommendedPrimaryFast
    }, { merge: true });
  }

  return report;
}

exports.weeklyModelRadar = onSchedule(
  {
    schedule: "every monday 06:00",
    timeZone: "America/New_York",
    memory: "512MiB",
    secrets: [geminiLiveApiKey]
  },
  async () => {
    await runModelRadarBenchmark();
  }
);

exports.modelRadarCheck = onRequest(
  { cors: false, memory: "512MiB", secrets: [geminiLiveApiKey] },
  async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    try {
      if (req.method === "GET") {
        const registry = await getModelRegistry();
        const radarSnap = await admin.firestore().doc("settings/model_radar").get();
        res.status(200).json({
          active_registry: registry,
          latest_radar: radarSnap.exists ? radarSnap.data() : null
        });
        return;
      }

      if (req.method !== "POST") {
        res.status(405).json({ error: "METHOD_NOT_ALLOWED", message: "Use GET for status or POST to run benchmark." });
        return;
      }

      const authHeader = req.headers.authorization || "";
      let isAuthorizedAdmin = false;
      if (authHeader.startsWith("Bearer ")) {
        try {
          const decoded = await admin.auth().verifyIdToken(authHeader.split("Bearer ")[1]);
          isAuthorizedAdmin = Boolean(decoded.admin === true || decoded.email === "drewhufnagle@gmail.com");
        } catch (_) {}
      }

      if (!isAuthorizedAdmin) {
        res.status(401).json({ error: "UNAUTHORIZED", message: "Admin Firebase ID token required to run live benchmark." });
        return;
      }

      const report = await runModelRadarBenchmark();
      res.status(200).json(report);
    } catch (err) {
      console.error("Error in modelRadarCheck:", err);
      res.status(500).json({ error: "RADAR_ERROR", message: err.message || "Failed to run model radar check." });
    }
  }
);


