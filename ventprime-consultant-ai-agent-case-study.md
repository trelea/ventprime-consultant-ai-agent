# VentPrime Consultant AI Agent — AI Lead Consultant for a Natural Ventilation Specialist

**Client:** VentPrime (ventprime.md) · Chișinău, Moldova
**Industry:** Residential construction services — natural ventilation design & installation
**Scope:** Multilingual AI consultant agent (Messenger + Facebook comments), RAG knowledge base, lead qualification & staff notification
**Stack:** TypeScript · Hono · Cloudflare Workers + Durable Objects · Turso/libSQL · OpenRouter · Meta Graph API · Telegram Bot API · Cloudflare R2

## 1. Short Description

VentPrime Consultant is a multilingual AI agent that acts as VentPrime's first-line consultant inside Facebook Messenger: it answers technical and pricing questions in Romanian, Russian, and English from a verified company knowledge base, understands voice messages and photos of real rooms, and turns conversations into structured, quality-scored installation and consultation leads delivered to the VentPrime team in Telegram.

## 2. Short Challenge

VentPrime is a family company with 5+ years installing natural ventilation valves across Moldova, yet every inquiry arrived the same way: free-text Messenger messages — often voice notes or photos of mould, condensation, or an existing wall opening — in one of three languages. Answering each one meant repeating the same pricing, wall-drilling, and safety explanations by hand, re-asking for the customer's name, phone, address, and preferred installation day, and relaying incomplete details to the team. Price and technical questions specific to each home (wall material and thickness, kitchen hoods, gas-boiler rooms, existing holes) made generic replies risky, while after-hours inquiries waited until staff were back online.

## 3. Solution

The agent centralizes every customer conversation into one consultant-grade flow. A trilingual knowledge base (27 documents across Romanian, Russian, and English, including Moldovan norm NCM G.04.00:2026 context) is chunked, embedded, and retrieved per question, then re-ranked before the model answers — so prices and edge-case rules stay consistent with what VentPrime publishes. Voice notes are transcribed and photos/videos analyzed into the same text pipeline the chat already uses, so a customer can simply send a photo of a damp corner and get a real answer. When a conversation shows buying intent, the agent runs a guided intake (consultation or installation), validates Moldovan phone numbers, names, and addresses, records a preferred installation schedule, scores lead quality, and summarizes the conversation — then delivers a clean, factual lead packet, including the customer's own photos, to the VentPrime team's Telegram chat. Behind the scenes, a per-customer Durable Object merges burst messages and media into one coherent turn, and a scheduled queue guarantees that no lead or photo is silently dropped.

## 4. Metrics

- [METRIC_TO_CONFIRM] — median first-response time, before vs. after agent deployment
- [METRIC_TO_CONFIRM] — qualified consultation/installation leads captured via Messenger per month
- [METRIC_TO_CONFIRM] — share of conversations fully handled without staff intervention
- [METRIC_TO_CONFIRM] — lead completeness rate (name, valid +373 phone, address, preferred schedule)
- [METRIC_TO_CONFIRM] — staff hours saved per week on repetitive inquiries and manual lead relay

Verified technical benchmarks (from the repository, not production analytics):

- 3 languages (RO/RU/EN) · 27 knowledge-base documents · ~20,000 words of verified company content
- Automated price-consistency check passes across all three languages (`check:kb`); TypeScript compiles clean
- Lead notifications dispatched on a 5-minute scheduled queue with retry/recovery of unsent photos
- 90-day retention purge for archived customer media

## 5. Client Context & Executive Summary

VentPrime designs and installs natural ventilation systems — manually adjustable wall valves, diamond core drilling, and turnkey projects — for apartments and houses throughout Moldova. Their standard offer (two valves per room, from 1,500 MDL per valve depending on wall material; 800 MDL for fitting into an existing compatible hole; ozone treatment at 750 MDL per room) sits in a category full of confusion: customers conflate natural valves with heat-recovery units, kitchen hoods, and bathroom fans, and Moldovan-specific rules (e.g., ventilation openings for rooms with gas boilers) require an authorized specialist's on-site confirmation, never a chatbot guarantee.

The delivered system handles the full pre-sales conversation inside the channels customers already use. It answers from VentPrime's own published facts, asks only the intake questions the business actually needs, and hands staff a ready-to-call lead — with conversation summary, preferred schedule, and customer photos attached.

## 6. Technical Architecture & Solution

**Channels.** Facebook Messenger private chats (primary surface), automated handling of comments on VentPrime's own Page posts (short, language-matched replies rather than long public threads), a tokenized web lead form reached from chat, and a Telegram staff channel for lead delivery. Meta webhook payloads are signature-verified; a per-user Durable Object queues events with graceful fallback to inline handling.

**Conversational RAG.** Knowledge documents are split into 1,500-character chunks with 200-character overlap, embedded with `openai/text-embedding-3-small` via OpenRouter, and stored in Turso (libSQL via Kysely). At query time the agent retrieves the top-15 candidate chunks by cosine similarity, re-ranks them with Cohere Rerank v3.5, and answers with a system prompt built from structured, version-controlled rule modules (facts, flow, topics such as recuperators, hoods, gas boilers, and existing holes). Prices live in a single `PRICES` constant enforced against all three language editions by an automated check — drift fails the build. Language is detected heuristically first, with a smart-detection fallback; replies are validated (e.g., wrong-language or empty replies are rejected and regenerated) and chunked into natural Messenger message sequences with a configurable style-decision layer.

**Multimedia intake.** Voice messages are transcribed (`microsoft/mai-transcribe-2.5`) and archived in Cloudflare R2 by SHA-256 content hash. Images and videos (25 MB / 120s defaults) are analyzed by a vision model producing description, OCR text, tags, and structured facts plus a text embedding — injected into the conversation as a media block so photo-only messages get real answers, and poor-quality photos trigger a retake request. Outbound, the agent can attach relevant before/after example photos from a language-matched media library selected by embedding score. Media bursts are processed with bounded concurrency and merged into a single turn; signed, expiring links gate playback; retention purges after 90 days.

**Lead lifecycle & quality.** Intent detection (consultation vs. installation request) starts structured capture with quick-reply choices. Deterministic Moldova validators normalize phones to +373 format and score name/address/room plausibility, backed by an LLM semantic check for quality verdicts (likely real / suspicious / likely fake) with confidence and reasons. Preferred installation date, weekday, and time are extracted and resolved deterministically in the Europe/Chișinău timezone, with reschedule support. A trilingual conversation summary is generated per lead. Delivery to Telegram runs as a durable phase queue (pending → claimed → submitted) on a 5-minute Cloudflare cron, with automatic requeueing of leads whose customer photos arrived late — and Telegram receives only factual lead data, never the internal quality verdict.

**Reliability engineering.** The agent runs dual-runtime: a Node/Hono server for local development and a Cloudflare Workers build (esbuild, ESM) for production, with per-request database client reset and a lazy DB proxy so Durable Object startup cannot crash before env is bound. Chat completions use a 90-second timeout with one retry, plus reasoning-budget escalation (4×/8× up to 8,000 tokens) after a production incident where reasoning models returned empty replies. Six regression check scripts cover chat retry behavior, lead flow, lead summaries, incoming media, Telegram media delivery, and KB price consistency, alongside a golden prompt-snapshot test for safe prompt refactors. Full request/trace observability is enabled in the Workers configuration.

## 7. Business Impact

Qualitative outcomes the system was built to deliver — to be replaced with measured values before publication:

- Customers get an answer in their own language at any hour, including by voice note or photo, instead of waiting for the 09:00–20:00 working window.
- Staff receive callback-ready leads (validated phone, address, preferred schedule, photo evidence, summary) in one Telegram message, instead of reconstructing details from raw chat threads.
- Pricing and safety-critical answers (gas-boiler openings, existing-hole compatibility) stay consistent with VentPrime's published terms; the agent explicitly defers regulated confirmations to on-site specialists.

| Metric | Value |
|---|---|
| First-response time (median) | [METRIC_TO_CONFIRM] |
| Qualified leads via Messenger / month | [METRIC_TO_CONFIRM] |
| Conversations resolved without staff | [METRIC_TO_CONFIRM] |
| Lead completeness rate | [METRIC_TO_CONFIRM] |
| Staff time saved / week | [METRIC_TO_CONFIRM] |

## 8. Services Delivered

AI product engineering (RAG architecture, prompt/rule system, multilingual UX) · Messenger & Facebook integrations · Voice transcription and vision analysis · Lead capture, validation, and quality scoring · Telegram operations tooling · Cloudflare Workers deployment with Durable Objects, R2 media storage, and scheduled queues
