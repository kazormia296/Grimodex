# Grimodex Privacy Notice

Last updated: 2027-01-02
Version: v2.1

This notice explains where the Grimodex desktop application and Web Editor trial store data and what is transmitted when the User configures AI. The Terms of Use control if this notice conflicts with them.

This revision accompanies re-consent to Terms of Use v2.1 and clarifies that the free edition makes no license verification requests.

Addendum of 2026-10-25: The storage location of unsent chat input drafts has been added to the "Storage locations" table. This only states storage on the User's device; it does not change what is transmitted or how data is processed.

## 1. Scope of the service

The Web Editor is a trial for experiencing the editor and handing work off to Grimodex. It is not an AI subscription and does not include Developer-funded AI usage, a shared API key, or cloud manuscript analysis. To use AI, the User must configure an API key or endpoint under their control for a supported HTTP provider. CLI providers that require a native subprocess are not available in the Web Editor.

## 2. Storage locations

| Surface                                                 | Principal data                                                                                               | Storage                                                       | Standard retention                                                                                                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Electron application                                    | Text, settings, chat history, editing metadata                                                               | SQLite on the User's device                                   | Until the User deletes it                                                                                                                                                                                                           |
| Web Editor trial                                        | Workspace, text, story-setting materials, chat history, AI responses                                         | IndexedDB in the current browser profile                      | Until the workspace or site data is deleted                                                                                                                                                                                         |
| Web Editor UI and AI configuration (excluding API keys) | Display preferences, selected provider and model, Ollama or OpenAI-compatible endpoint, and similar settings | Local Storage in the current browser profile                  | Until site data is deleted                                                                                                                                                                                                          |
| AI data consent record                                  | Policy version, route, provider, actual destination, and acceptance time                                     | Local Storage in the current browser profile                  | Until site data is deleted                                                                                                                                                                                                          |
| Unsent chat input drafts in the Electron application    | Partially written chat input (text, mentions, and a selected command)                                        | Local Storage in the application profile on the User's device | Until the message is accepted for sending, the input is cleared, the conversation or work is deleted, the chat history is cleared, or the draft is removed as one of the oldest when the count (50) or total size limit is exceeded |

Unsent chat input drafts in the Electron application are not transmitted externally until the User performs a send action. Saved drafts are not included in audit records, backups, exports, or synchronization. Drafts may remain in the application profile (up to 50) even after a workspace folder is deleted. See "User choices and deletion" for how to remove them. When the chat history is cleared, text shown in the input at that moment is not deleted; it is saved again as a draft for a new chat (clearing the input deletes it).

The Web Editor's IndexedDB is not cloud synchronization or a backup. Deleting browser site data or a browser profile may make the data unrecoverable. The Web Editor does not upload or store manuscripts on the Developer's servers.

The handoff file created by “Continue in Grimodex” is generated in the browser and saved to a download location selected by the User. The User controls its storage, sharing, deletion, and backup after download.

A BYOK API key entered in the Web Editor is held only in the current page's runtime memory. It is not stored in IndexedDB, Local Storage, or the Developer's servers, and must be entered again after the page reloads or closes.

## 3. Data sent to AI

The Web Editor does not enable AI automatically, process text with AI without a User action, or send text externally without a User action. Only after the User configures AI, accepts the pre-request disclosure, and makes a request does the Web Editor send some or all of the following to the selected destination:

- the User's instruction, conversation history, and system instructions;
- text, scenes, Codex entries, settings, and other context selected for the request; and
- when the selected provider requires authentication, the User's own API key required to authenticate that request.

The pre-request disclosure enumerates the categories that will be sent. If the User declines, the applicable AI request is not transmitted.

## 4. AI processors, retention, and model training

### Ollama

Requests are sent to the Ollama endpoint configured by the User. A normal local configuration processes them on the User's device or User-managed network, but a remote Ollama endpoint also receives the data at the remote operator. Storage, retention, logging, and model-training use depend on the selected server, model, and operating configuration.

- [Ollama Privacy Policy](https://ollama.com/privacy)

### OpenAI-compatible endpoints

Requests are sent to the actual Base URL configured by the User. If an API key is required, it is held only in the current page's runtime memory. Storage, retention, logging, model-training use, processing location, and CORS support depend on the endpoint operator and model. Before transmitting data, Grimodex displays the normalized Base URL and asks again for consent if the destination changes.

### OpenAI / Anthropic BYOK

Requests are sent to the provider selected by the User and authenticated with the User's own API key. Grimodex does not pay the AI usage charges; usage, contracts, and billing are governed by the relationship between the User and each provider.

Provider-side storage, retention, and model-training use vary by account, contract, settings, model, and the provider's current policies. Grimodex does not make a universal guarantee about them. Review the pre-request disclosure and the following policies before sending data.

- [OpenAI API data controls](https://platform.openai.com/docs/models/default-usage-policies-by-endpoint)
- [How OpenAI uses data for model improvement](https://openai.com/policies/how-your-data-is-used-to-improve-model-performance/)
- [Anthropic model-training policy](https://privacy.anthropic.com/en/articles/7996868-is-my-data-used-for-model-training)
- [Anthropic retention periods](https://privacy.anthropic.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)

### OpenRouter BYOK

Requests are sent to OpenRouter using the User's own API key and may then be processed by downstream inference providers selected by the model and the User's routing settings. Storage, retention, and model-training use depend on OpenRouter and the selected downstream provider's settings and current policies.

- [OpenRouter data collection and privacy](https://openrouter.ai/docs/guides/privacy/data-collection)

### Sakana BYOK

Requests are sent to the Sakana AI API using the User's own API key. Available models, downstream processors, storage, retention, and model-training use depend on the account settings and Sakana AI's current policies. Grimodex does not provide a production relay server that receives the manuscript or API key.

- [Sakana AI Privacy Policy](https://console.sakana.ai/privacy-policy)

### AI Novelist BYOK

Requests are sent to the AI Novelist (Bit192) API using the User's own API key. Request formats and capabilities differ between its legacy and v1 APIs and by model. Storage, retention, and model-training use depend on the service's current policies.

- [AI Novelist API documentation](https://ai-novel.com/account_api_help.php)
- [AI Novelist Terms of Use](https://ai-novel.com/terms_of_use.html)

## 5. Explicit consent

Under quality requirement `GDX-AI-CONSENT-001`, Grimodex displays the following before transmitting data to an external AI provider or configured Ollama endpoint:

1. the data that will be sent;
2. the AI provider, processing purpose, and destination;
3. application-side and destination-side storage and retention;
4. whether the data is used for model training; and
5. links to the relevant usage and privacy policies.

Consent is bound to the policy version, route, provider, and actual destination (the configured endpoint for Ollama or an OpenAI-compatible provider). If any of them changes, the Web Editor asks again. If the User declines, processing stops before a provider call.

The browser consent record does not include manuscripts, prompts, AI responses, or API keys. Once data has been sent, the selected destination's retention and deletion policies apply.

## 6. Non-AI communications

When the static Web Editor page is requested, its hosting provider may record standard connection information such as IP address, time, and User-Agent. The Web Editor does not send manuscript text to deliver the page.

The Electron application may connect to external services for update checks and semantic-search model downloads. The packaged app retrieves public model information (context length and capabilities) from GitHub (raw.githubusercontent.com) after launch and every 24 hours. Turn off "Auto-update model information" in the AI settings to stop this. The application makes no license verification requests. These communications do not transmit manuscript text, although the destination may record standard connection information.

## 7. User choices and deletion

- If the User declines the AI consent dialog, that AI request is not sent.
- Web Editor data can be erased by deleting the workspace or the browser's site data.
- A downloaded handoff file must be deleted from the device or storage location where the User saved it.
- Unsent chat input drafts in the Electron application are deleted when the User clears the input, deletes the conversation or work, or clears the chat history (when the chat history is cleared, text shown in the input at that moment is saved again as a draft for a new chat instead of being deleted; clearing the input deletes it). If a workspace folder was deleted first, quit the application and delete the `Local Storage` folder in the application profile (the user data folder). This may also delete other records stored there, such as display or consent records.
- Reloading or closing the page removes a BYOK API key held in the Web Editor's runtime memory.
- On a device where a license was previously activated, `license.json`, which contains the license key, remains in the app profile (user data folder). If you no longer need it, quit the app and delete the file. Editing is not affected.
- Data already sent to a configured destination is governed by that destination's retention and deletion policy.

## 8. Contact

For questions about this notice, use an Issue in the [Grimodex GitHub repository](https://github.com/kazormia296/Grimodex). Do not paste a manuscript or API key into an Issue.
