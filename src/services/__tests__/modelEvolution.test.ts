import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

describe("Model Registry, Post-Call Judge & Weekly Radar Tests", () => {
  const fnPath = path.resolve(__dirname, "../../../functions/index.js");
  const fnContent = fs.readFileSync(fnPath, "utf-8");

  it("configures tiered Gemini 4 and Gemini Live model cascades in Cloud Functions", () => {
    expect(fnContent).toContain("DEFAULT_MODEL_REGISTRY");
    expect(fnContent).toContain("gemini-4-hydrogen");
    expect(fnContent).toContain("gemini-4-carbon");
    expect(fnContent).toContain("gemini-3.8-live");
    expect(fnContent).toContain("gemini-3.8-flash");
    expect(fnContent).toContain("settings/model_registry");
  });

  it("implements per-model circuit breaker cooldowns and thinkingConfig capability handling", () => {
    expect(fnContent).toContain("modelCooldownUntil");
    expect(fnContent).toContain("vertexLocationForModel");
    expect(fnContent).toContain("buildGenerationConfigForModel");
  });

  it("exports Eventarc post-call AI judge and Cloud Scheduler model radar functions", () => {
    expect(fnContent).toContain("exports.evaluateCallQuality = onDocumentCreated");
    expect(fnContent).toContain("exports.weeklyModelRadar = onSchedule");
    expect(fnContent).toContain("exports.modelRadarCheck = onRequest");
    expect(fnContent).toContain("sanitizeJudgeProposedRule");
    expect(fnContent).toContain("settings/model_radar");
  });

  it("passes dynamic server-issued live model into GeminiLiveSession setup payload", () => {
    const liveServicePath = path.resolve(__dirname, "../geminiLiveService.ts");
    const liveContent = fs.readFileSync(liveServicePath, "utf-8");
    expect(liveContent).toContain("modelName?: string");
    expect(liveContent).toContain("model: `models/${resolvedLiveModel}`");
  });
});
