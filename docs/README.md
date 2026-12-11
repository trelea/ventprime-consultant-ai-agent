# VentPrime — Consultant AI Agent Knowledge Base

This directory contains the knowledge base used by the VentPrime consultant AI agent (RAG system). Each topic is provided in **three language versions**: Romanian (`ro/`), Russian (`ru/`) and English (`en/`).

## Structure

```
docs/
├── README.md
├── ro/   (Romanian — primary market)
├── ru/   (Russian)
└── en/   (English)
```

Each language folder contains the same 9 files:

| File | Content |
|---|---|
| `intro.md` | Company overview, value proposition, key facts, pricing, how to start |
| `technology.md` | How natural ventilation works without electricity, valve construction, adjustment, maintenance |
| `services.md` | Main service + 4-step process, additional services, pricing, how to get a quote |
| `about-us.md` | Company profile, philosophy, experience, why choose us |
| `reviews.md` | Client testimonials and common themes |
| `contacts.md` | Contact details, form fields, consultation, pricing, quote without visit |
| `faq.md` | Frequently asked questions (8 Q&A) |
| `edge-cases.md` | Special cases: valves fitted into existing compatible holes (800 MDL/point) and ventilation openings for rooms with gas boilers (800 MDL existing hole / 1,500 MDL new drilling; size/position/type and gas-safety compliance confirmed on site by an authorized specialist, never guaranteed by the bot) + the intake questions for each case |
| `ventilation-moldova.md` | Ventilation knowledge base for Moldova: VentPrime blog content (natural ventilation vs. recuperator, condensation, fresh air with closed windows, ozone treatment) + Moldovan norms (NCM G.04.00:2026), practical airing tips, market context |

## Company at a glance

- **Name:** VentPrime
- **Specialization:** design and installation of natural ventilation systems
- **Experience:** over 5 years
- **Service area:** Chișinău and all of Moldova
- **Phone:** +373 68 487 322
- **E-mail:** contact@ventprime.md
- **Address:** Str. Nicolae Zelinski 33/2, Chișinău, Moldova
- **Website:** https://ventprime.md
- **Languages:** Romanian, Russian, English

## Notes

- All facts and prices are taken from the VentPrime website (`vent-prime` project): `messages/{ro,ru,en}.json`, `lib/blogs.ts`, `lib/contact.ts`, `lib/site.ts`, `lib/seo.ts`, `lib/structured-data.ts` and the section components.
- Prices are indicative and depend on wall material and thickness; final price is calculated individually.
- No information was invented; fields not present in the source (e.g. working hours) are intentionally omitted.
- `ventilation-moldova.md` additionally incorporates verified real-world sources: NCM G.04.00:2026 (Moldova), Radio Moldova (2026), UTM studies (2021, 2025), CNED feasibility study, and local market references.
