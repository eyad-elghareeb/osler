# Privacy Policy

**Effective date:** 15 December 2026
**Platform:** Osler Medical Study Platform
**Applies to:** the Osler web app, the installed PWA, and the optional cloud services that back them.

---

## 1. Introduction

This Privacy Policy explains what information Osler ("the Platform", "we", "us", or "our") collects, how it is used, who it is shared with, and the choices you have. Osler is **local-first**: your study material and progress live on your device by default, and cloud features are optional. We are committed to collecting as little as possible and to being explicit about the small amount of data that leaves your device when you opt in.

This policy is written for both students using the study app and administrators running an Osler instance. Where a feature is admin-controlled, that is noted below.

## 2. Data We Collect

### 2.1 Data stored locally on your device

Study progress and app state are stored in your browser's **IndexedDB** through the platform's storage layer. This includes:

- Study progress — questions answered, scores, and spaced-repetition schedules
- Per-tab access session state in `sessionStorage`; an opaque refresh token in `localStorage` lets a new tab or browser session obtain a fresh access token and expires after 30 days without use
- App preferences — theme, language, quiz settings, keyboard shortcuts, toggles
- Notes, study plans, and locally imported content
- Offline content caches downloaded for use without a network connection

This data **never leaves your device** unless you sign in and enable cloud sync, or you explicitly export it. The one narrow exception is anonymous presence: a local guest sends a one-time-per-day anonymous install id and chosen display name to the instance's presence endpoint so the instance administrator can count local-only guests by name. No study records, notes or preferences are sent.

### 2.2 Account data (cloud mode only)

If you sign in and use cloud mode, we store:

- **Username and display name** — for identification
- **Email address** (optional) — for account recovery and verification
- **Hashed password** — passwords are hashed before storage; plaintext passwords are never retained
- **Google account identifier** — only if you choose "Sign in with Google"; we receive a stable identifier and basic profile information from Google
- **Study progress and preferences** — synced to our servers to enable cross-device access
- **AI configuration** — which model each AI feature uses, and the provider key you attach if you attach one (see §2.6)
- **Audit logs** — records of administrative actions (admin accounts only), including action type, target, and timestamp. An admin-initiated account deletion leaves its audit record in place for security and accountability.

### 2.3 Support tickets

If you submit a support ticket, we store the content of your message and the context you attach (for example, a question or pack identifier). This is used solely to respond to your request. Message bodies and links in the administrative email log are not retained — that log records recipients, subjects, and delivery outcomes only.

### 2.4 Usage analytics (privacy-preserving, opt-out)

The Platform collects **anonymised performance and usage telemetry** only when a cloud backend is configured and you have not opted out. It is designed to contain no personally identifiable information:

- **What is collected:** event type (page view, route change, web vital, API call, JavaScript error, presence heartbeat), the page pathname with query strings and fragments removed, numeric timing/measurement values, metric and endpoint names, browser family, device class, and effective connection type.
- **What is never collected:** your username, email, IP address, full user-agent string, query parameters, URL fragments, cookies, referrers, or any free text that could identify you.
- **Identifiers:** events carry a random per-tab session identifier that rotates every 30 minutes. It is not a user account identifier and is not joined to your account.
- **Safeguards:** paths are normalised (IDs, emails and tokens are replaced with placeholders), and error details are scrubbed for emails, JWTs, and tokens on the client before transmission. Server-side scrubbing is applied again on receipt.
- **Presence:** an optional heartbeat records that a tab is open so the "visitors now" count is accurate; it stores only the rotating session identifier, with no path or measurement.
- **Sampling:** successful network calls are sampled; failed and slow calls are always recorded. This keeps the volume of stored data low.

**Your controls.** Analytics honour `Do Not Track` and `Global Privacy Control` signals automatically. You can opt out at any time in **Settings → Privacy / Analytics**; the choice is stored locally and applies immediately. Analytics collection is disabled in local development builds. Events are delivered in batches over an encrypted connection and are best-effort: if you are offline, using an ad-blocker, or the backend is unreachable, events are silently dropped. Analytics never blocks the interface.

### 2.5 Third-party integrations

Osler can be configured to use the following third parties. Some are always part of the hosting platform; others are optional and only used when enabled or when you choose to use the feature.

| Category | Provider | What it receives / does |
|---|---|---|
| Hosting & storage | **Cloudflare** (Pages, Workers, R2 object storage, D1 databases) | Serves the app, stores published study content and account/sync data, and runs the API. Required for cloud features. |
| Bot protection | **Cloudflare Turnstile** | A challenge widget on sign-in, sign-up, guest verification and password/email flows. It verifies that a request comes from a person; the site key is public and the secret is held only by the server. |
| Authentication | **Google OAuth** | Used only if you choose "Sign in with Google". Google authenticates you and returns a stable identifier and basic profile data. |
| AI assistant & grading | **Cloudflare AI Gateway** and the **AI provider** that serves the model (DeepSeek by default; OpenAI, Google or Workers AI where the instance enables them) | Powers the optional AI tutor, written-answer grading and OSCE dialogue. A request goes from your browser to the instance's server, through Cloudflare's AI Gateway, to the provider. The prompt content (the question and your answer) is sent to generate a response. The instance may pay for the call, or a key you attach is used and billed to your own provider account. Request and response bodies are not logged by default; an administrator can turn payload logging on, in which case Cloudflare keeps a record of both. |
| Peer-to-peer sync | **PeerJS** (`0.peerjs.com`) and **EMQX MQTT** (`broker.emqx.io`) | Used only for the optional cross-device P2P sync transport. These services carry connection signalling and metadata; study data travels directly between your own devices over WebRTC. They never see your account credentials. |
| Video delivery | **YouTube / an optional Invidious host** | When you play a video from one of these providers, the player connects to that provider, which may see that your device requested a video. Other lessons are served from the instance's own storage (Cloudflare R2) or bundled files, with no third party involved. |
| Transactional email | **Resend** (or the configured mail provider) | Used only by the instance to send account, verification and notification emails. The provider receives the recipient address, subject and delivery status — not message bodies or links. |
| Fonts | **Google Fonts** | Font families are self-hosted as part of the app build; your browser does not request them from Google at runtime. |

Osler does **not** use advertising networks, cross-site tracking, or third-party analytics services. Engine enablement and third-party configuration are controlled by the instance administrator.

### 2.6 AI features and your data

The AI tutor, written-answer grading and the other AI features are optional: if you do not use them, nothing is sent to a provider.

When you use an AI feature, your message and the material it refers to are sent from your browser to this instance's server, then to Cloudflare's AI Gateway, and then to the AI provider that serves the model. That happens on every turn; it is how the answer is produced. The instance may pay for those calls, or you may attach your own provider key, in which case the call is billed to your own provider account, is not counted against the instance's allowance, and is never cached or shared with another student.

By default the instance does not store the content of your messages or the answers. An administrator can turn payload logging on, and when it is on Cloudflare keeps a record of the request and the response. Independently of that setting, the provider that was selected may retain data under its own terms, and those terms are not controlled by the instance.

Your tutor conversation is kept in this browser on this device so you can continue where you left off. Clearing it deletes it from this device. It does not delete anything the provider or Cloudflare may have kept.

If you are an administrator using the assistant, that conversation is stored on the instance for 30 days from its last change, is readable only by you, and is deleted immediately when you clear it.

We do not send your prompts to train models. Whether a provider uses them for anything else is governed by that provider's terms: for calls the instance pays for, the provider the administrator chose; for calls on your own key, your provider's terms apply.

When you attach your own provider key, that key and the calls made with it are your responsibility, and your provider's terms and costs apply rather than the instance's.

Limits, spending caps and usage counts are recorded per student so the instance can enforce them.

## 3. Data We Do NOT Collect

We do not:

- Use third-party tracking or advertising cookies
- Sell your data to third parties
- Run advertising networks or cross-site trackers
- Load third-party analytics or social widgets
- Collect your precise location, contacts, or photo library (unless you explicitly grant a permission for a specific feature, such as camera access for photo capture of a written answer)
- Read your browsing activity on other websites or apps

## 4. How We Use Your Data

| Purpose | Data used |
|---|---|
| Delivering study features | Local IndexedDB — never transmitted by default |
| Account authentication | Username, hashed password, or Google identifier |
| Cross-device sync | Study progress and preferences |
| Performance & usage monitoring | Anonymised telemetry described in §2.4 |
| AI tutor & grading | Question text and your answer, sent to the AI provider through Cloudflare's AI Gateway only when you use the feature |
| Sending account emails | Email address, subject, delivery status |
| Responding to support requests | Ticket content and attached context |
| Platform security & integrity | Turnstile verification results, audit logs (admin accounts) |

We do not use your data for advertising, and we do not make automated decisions that have legal or similarly significant effects about you.

## 5. Data Sharing

We do not share your personal data with third parties except in these limited cases:

- **Service providers** — the infrastructure and service providers listed in §2.5 process data on our behalf under data processing agreements and only for the purposes described there.
- **At your direction** — when you enable a feature such as cloud sync, P2P sync, or AI, the data that feature needs is sent to the corresponding provider.
- **Legal requirements** — if required by law, or to protect the rights, property, or safety of users, the public, or the Platform.
- **Instance administrators** — administrators of your Osler instance can view aggregated telemetry, manage accounts, and respond to support tickets. They cannot read your plaintext password or your locally stored study data.

## 6. Data Retention

- **Local data:** remains on your device until you clear it in Settings → Data or clear your browser storage. An offline cache stays until you remove it.
- **Account data:** retained while your account is active. You may request deletion at any time. Account deletion removes cloud sync data and exam attempts from the instance's separate exams database.
- **Sync data:** retained while cloud sync is enabled so it can reach your other devices; removing your account removes the synced copy.
- **Analytics:** retained in aggregate for operational dashboards. Identifiers are short-lived and rotate every 30 minutes; presence heartbeats are stored compactly and aged out automatically.
- **Turnstile verification results:** retained briefly for abuse prevention.
- **Support tickets:** retained until you or an administrator delete them. Resolved tickets are soft-deleted rather than expiring automatically.
- **Admin audit logs:** retained for 12 months (365 days) for security and accountability, then pruned automatically. Admin deletion records remain after the target account and its exam attempts are removed.
- **Email delivery logs:** recipients, subjects and outcomes are retained for operational troubleshooting; message bodies and links are not stored.

## 7. Your Rights

Depending on your location, you may have rights including:

- **Access** — request a copy of your personal data
- **Correction** — request correction of inaccurate data
- **Deletion** — request deletion of your account and associated data
- **Portability** — export your study data via Settings → Data → Export
- **Objection / opt-out** — disable analytics at any time in Settings, decline optional integrations, and choose local-only mode by not signing in

You can exercise most of these directly in the app using the data export and deletion tools in Settings, or by contacting us through a support ticket. Where a right is exercised through the Platform's self-service tools, no separate request is needed. You may also lodge a complaint with your local data protection authority.

## 8. Security

We implement industry-standard security measures, including:

- All data in transit to the cloud is encrypted via TLS
- Passwords are hashed before storage; plaintext passwords are never retained
- API tokens are stored as hashes (the plaintext is shown only once at creation)
- Bot verification via Cloudflare Turnstile on public authentication flows
- Session and API tokens are stored as hashes; plaintext values are shown only once
- Administrative actions are recorded in audit logs and retained for 12 months

No system is perfectly secure, and we cannot guarantee absolute security. Please use a strong, unique password and keep your device locked.

## 9. Cookies and Local Storage

Osler uses:

- **`sessionStorage`** — for the per-tab access session; **`localStorage`** — for the opaque 30-day idle-expiring refresh token and privacy preferences (including your analytics opt-out)
- **IndexedDB** — for study progress, notes, and app data
- **No third-party or advertising cookies**

Turnstile may set its own short-lived cookies as part of its bot check. A one-time consent notice is shown on first use; that notice is stored locally and no consent record is sent to our servers.

## 10. Children's Privacy

The Platform is not directed to children under 16. We do not knowingly collect personal information from children under 16. If you believe a child has provided us with personal information, please contact us through a support ticket so we can remove it.

## 11. International Transfers

Cloud services are operated by providers that may process data in countries other than your own. Where this happens, the transfer is governed by the provider's data processing terms and applicable legal safeguards. Locally stored study data is not transferred unless you enable cloud sync.

## 12. Changes to This Policy

We may update this Privacy Policy from time to time to reflect changes in the Platform, our providers, or the law. Material changes will be communicated via an in-app notice. The "Effective date" at the top shows when this version took effect, and the archive is available from the project repository. Continued use of the Platform after changes are posted constitutes acceptance.

## 13. Contact

For privacy-related questions, or to exercise your rights:

- Use the support ticket system within the Platform
- Contact the organisation listed in Settings → About, or use the support email configured for your instance

---

*Last updated: 15 December 2026*
