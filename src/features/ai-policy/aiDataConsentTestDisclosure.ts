import type { AiDataDisclosureView } from "./AiDataConsentDialog";

/** 同意の dialog まわりの試験で使う開示の例（試験専用。製品の code からは読まない）。 */
export const testDisclosure: AiDataDisclosureView = {
  schemaVersion: "grimodex/ai-data-disclosure/1",
  policyVersion: "2026-07-19.1",
  route: "byok",
  provider: "openai",
  destination: "https://api.openai.com",
  consentId: "consent_byok_openai_2026_07_19_abcdef",
  usagePolicy: {
    summary: "Selected content is sent only after consent.",
    policyUrl: "https://example.com/policy",
  },
  sentData: [{ category: "prompt", description: "Prompt and context" }],
  processingDestinations: [
    {
      processor: "OpenAI API",
      purpose: "Generate assistance",
      location: "Provider-managed infrastructure",
      privacyPolicyUrl: "https://example.com/privacy",
    },
  ],
  storage: {
    application: {
      storesPrompt: true,
      storesResponse: true,
      location: "Browser IndexedDB",
    },
    provider: {
      summary: "Provider policy applies.",
      policyUrl: "https://example.com/storage",
    },
  },
  retention: {
    application: { uploadMinutes: 0, sourceDays: 0, artifactDays: 0 },
    provider: {
      summary: "Provider retention applies.",
      policyUrl: "https://example.com/retention",
    },
  },
  trainingUse: {
    status: "not-used",
    summary: "Not used by default.",
    policyUrl: "https://example.com/training",
  },
};
