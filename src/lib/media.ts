import { db } from "../db.js";

export interface MediaAsset {
  id: number;
  public_url: string;
  media_type: "image" | "video";
  language: string | null;
}

export interface MediaCandidate {
  group_id: number;
  slug: string;
  score: number;
  title: string;
  description: string;
  assets: MediaAsset[];
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip diacritics for matching
    .replace(/ș|ş/g, "s")
    .replace(/ț|ţ/g, "t")
    .replace(/ă/g, "a")
    .replace(/â|î/g, "i");
}

function topicBoost(slug: string, queryText: string): number {
  const q = norm(queryText);
  let boost = 0;

  const has = (...words: string[]) => words.some((w) => q.includes(norm(w)));

  const wantsKiv = has(
    "kiv",
    "supap",
    "клапан",
    "valv",
    "pret",
    "price",
    "cost",
    "цен",
    "сколько",
    "1500",
    "3000",
    "kit",
    "комплект",
    "ce include",
    "что входит",
    "what is included",
    "cum arata supapa",
    "как выглядит клапан",
  );
  const wantsHole = has(
    "gaur",
    "foraj",
    "carot",
    "дыр",
    "сверл",
    "perete",
    "hole",
    "drill",
    "praf",
    "пыл",
    "dust",
    "curat",
    "чист",
  );
  const wantsFacade = has(
    "fațad",
    "fatad",
    "facade",
    "fasad",
    "фасад",
    "integrit",
    "deterior",
    "desprind",
    "откол",
    "скол",
    "поврежд",
    "chip",
    "crack",
    "break",
    "riscul",
    "risk",
    "metod",
    "method",
    "arăta",
    "arata",
    "look",
    "выгляд",
    "exterior",
    "interior",
    "внутр",
    "снаруж",
  );
  const wantsInstall = has(
    "instal",
    "montaj",
    "установ",
    "монтаж",
    "process",
    "proces",
    "cum se monteaza",
    "как устанавли",
  );
  const wantsMold = has(
    "muceg",
    "плесен",
    "mold",
    "umeze",
    "влаж",
    "сырост",
    "condens",
    "конденс",
    "colt",
    "угл",
    "corner",
    "miros",
    "запах",
    "negru",
    "черне",
    "black",
  );
  const wantsResult = has(
    "rezultat",
    "result",
    "результат",
    "dupa",
    "после",
    "after",
    "final",
  );

  const wantsSystemLook = has(
    "cum arata",
    "как выглядит",
    "how does it look",
    "how it looks",
    "show",
    "arata",
    "покажи",
    "пример",
    "exemplu",
    "photo",
    "foto",
    "poza",
    "imagine",
    "sistem",
    "sistema",
    "system",
  );

  if (slug.includes("kiv_125")) {
    if (wantsKiv) boost += 0.18;
    if (has("pret", "price", "cost", "цен", "сколько", "1500", "3000"))
      boost += 0.06;
    if (wantsSystemLook) boost += 0.05;
  }
  if (slug.includes("clean_core_drilling")) {
    if (wantsHole || wantsFacade) boost += 0.18;
    if (wantsFacade) boost += 0.12;
    if (wantsInstall) boost += 0.06;
    if (has("gaur", "дыр", "hole", "drill", "сверл")) boost += 0.06;
  }
  if (slug.includes("clean_drilling_interior_to_exterior")) {
    if (wantsHole || wantsFacade) boost += 0.18;
    if (wantsFacade) boost += 0.12;
    if (wantsInstall || wantsResult || wantsSystemLook) boost += 0.08;
    if (has("gaur", "дыр", "hole", "drill", "сверл", "proces", "process")) boost += 0.06;
  }
  if (slug.includes("nursery_dual_valve")) {
    if (wantsInstall || wantsResult) boost += 0.1;
    if (has("dormitor", "camera", "спаль", "детск", "bedroom", "nursery"))
      boost += 0.05;
    if (wantsKiv && wantsSystemLook) boost += 0.14;
    if (
      wantsKiv &&
      (has("instalat", "установ", "installed", "perete", "стен", "wall") ||
        wantsSystemLook)
    )
      boost += 0.06;
  }
  if (
    slug.includes("mold") ||
    slug.includes("humidity") ||
    slug.includes("corner")
  ) {
    if (wantsMold) boost += 0.16;
  }
  if (slug.includes("severe_mold") || slug.includes("under_wallpaper")) {
    if (has("tapet", "обои", "wallpaper")) boost += 0.05;
  }
  if (slug.includes("corner_mold_humidity")) {
    if (
      has(
        "condens",
        "конденс",
        "fereastr",
        "окн",
        "window",
        "colt",
        "угл",
        "corner",
      )
    )
      boost += 0.06;
  }

  // Small penalty for obviously unrelated picks when a strong intent exists.
  const strongKiv =
    wantsKiv &&
    has(
      "kiv",
      "supap",
      "клапан",
      "pret",
      "price",
      "цен",
      "1500",
      "3000",
      "kit",
      "комплект",
    );
  const strongHole =
    wantsHole && has("gaur", "дыр", "hole", "drill", "сверл", "foraj");
  const strongFacade =
    wantsFacade &&
    has(
      "fațad",
      "fatad",
      "facade",
      "fasad",
      "фасад",
      "metod",
      "method",
      "arăta",
      "arata",
      "look",
      "выгляд",
      "riscul",
      "risk",
    );
  const strongMold =
    wantsMold &&
    has(
      "muceg",
      "плесен",
      "mold",
      "umeze",
      "влаж",
      "сырост",
      "condens",
      "конденс",
    );
  if (strongKiv && !slug.includes("kiv_125")) boost -= 0.05;
  if (
    strongHole &&
    !slug.includes("clean_core_drilling") &&
    !slug.includes("clean_drilling_interior_to_exterior")
  )
    boost -= 0.04;
  if (
    strongFacade &&
    !slug.includes("clean_core_drilling") &&
    !slug.includes("clean_drilling_interior_to_exterior")
  )
    boost -= 0.06;
  if (
    strongMold &&
    !(
      slug.includes("mold") ||
      slug.includes("humidity") ||
      slug.includes("corner")
    )
  )
    boost -= 0.05;

  return boost;
}

function pickAssetsForQuery(
  slug: string,
  queryText: string,
  ordered: MediaAsset[],
  maxAssets: number,
): MediaAsset[] {
  if (ordered.length <= maxAssets) return ordered.slice(0, maxAssets);
  const q = norm(queryText);

  // For the drilling group, prefer the inside-hole photo when user asks about the hole/drilling/cleanliness inside,
  // prefer the exterior photo when they ask about facade/outside.
  if (slug.includes("clean_core_drilling")) {
    const wantsExterior = [
      "exterior",
      "fatad",
      "fasad",
      "afara",
      "outside",
      "снаруж",
      "фасад",
      "grila",
      "решетк",
    ].some((w) => q.includes(norm(w)));
    const wantsHole = [
      "gaur",
      "дыр",
      "hole",
      "drill",
      "сверл",
      "interior",
      "perete",
      "внутр",
      "стен",
      "praf",
      "пыл",
      "dust",
    ].some((w) => q.includes(norm(w)));
    // Heuristic based on known file naming/order: [inside_hole, exterior]
    const inside = ordered.find((a) => /3690/.test(a.public_url)) ?? ordered[0];
    const outside =
      ordered.find((a) => /3691/.test(a.public_url)) ??
      ordered[1] ??
      ordered[0];
    if (wantsExterior && !wantsHole)
      return [outside, inside].filter(Boolean).slice(0, maxAssets);
    if (wantsHole) return [inside, outside].filter(Boolean).slice(0, maxAssets);
  }

  return ordered.slice(0, maxAssets);
}

async function loadGroupAssets(
  groupId: number,
  lang: string,
  maxAssets: number,
): Promise<MediaAsset[]> {
  const assets = await db
    .selectFrom("media_assets")
    .select(["id", "public_url", "media_type", "language"])
    .where("group_id", "=", groupId)
    .orderBy("id", "asc")
    .execute();
  const preferred: MediaAsset[] = [];
  const neutral: MediaAsset[] = [];
  const other: MediaAsset[] = [];
  for (const a of assets) {
    const item: MediaAsset = {
      id: a.id,
      public_url: a.public_url,
      media_type: (a.media_type === "video" ? "video" : "image") as
        | "image"
        | "video",
      language: a.language ?? null,
    };
    if (item.language === lang) preferred.push(item);
    else if (item.language == null) neutral.push(item);
    else other.push(item);
  }
  return [...preferred, ...neutral, ...other];
}

export async function getMediaCandidates(opts: {
  queryEmbedding: number[];
  queryText?: string;
  language: string;
  maxGroups?: number;
  maxAssetsPerGroup?: number;
}): Promise<MediaCandidate[]> {
  const maxGroups = Math.max(1, Math.min(opts.maxGroups ?? 3, 5));
  const maxAssetsPerGroup = Math.max(
    1,
    Math.min(opts.maxAssetsPerGroup ?? 2, 2),
  );
  const lang = ["ro", "ru", "en"].includes(opts.language)
    ? opts.language
    : "ru";
  const queryText = opts.queryText ?? "";

  const rows = await db
    .selectFrom("media_group_i18n")
    .innerJoin("media_groups", "media_groups.id", "media_group_i18n.group_id")
    .select([
      "media_group_i18n.group_id as group_id",
      "media_groups.slug as slug",
      "media_group_i18n.title as title",
      "media_group_i18n.description as description",
      "media_group_i18n.embedding as embedding",
    ])
    .where("media_group_i18n.language", "=", lang)
    .execute();

  const ranked = rows
    .map((row) => {
      if (!row.embedding) return null;
      let vec: number[];
      try {
        vec = JSON.parse(row.embedding) as number[];
      } catch {
        return null;
      }
      const semantic = cosine(opts.queryEmbedding, vec);
      const boost = queryText ? topicBoost(row.slug, queryText) : 0;
      const score = semantic + boost;
      return {
        group_id: row.group_id,
        slug: row.slug,
        title: row.title,
        description: row.description,
        score,
        _semantic: semantic,
        _boost: boost,
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .filter((x) => x.score >= 0.18 || x._boost > 0)
    .sort((a, b) => b.score - a.score);

  // Pairing: when the corner mold/humidity example is selected, also include
  // the installed-result example (two valves on the same wall) so the LLM can
  // send both together (problem + final result).
  const selected = ranked
    .slice(0, maxGroups)
    .map(({ _semantic, _boost, ...rest }) => rest);
  const hasCorner = selected.some((r) =>
    r.slug.includes("corner_mold_humidity"),
  );
  if (hasCorner && selected.length < 5) {
    const nurseryRow = rows.find((r) => r.slug.includes("nursery_dual_valve"));
    if (
      nurseryRow &&
      !selected.some((r) => r.slug.includes("nursery_dual_valve"))
    ) {
      selected.push({
        group_id: nurseryRow.group_id,
        slug: nurseryRow.slug,
        title: nurseryRow.title,
        description: nurseryRow.description,
        score: 0.18,
      });
    }
  }
  const scored = selected;

  const out: MediaCandidate[] = [];
  for (const row of scored) {
    const ordered = await loadGroupAssets(
      row.group_id,
      lang,
      maxAssetsPerGroup + 2,
    );
    const assets = pickAssetsForQuery(
      row.slug,
      queryText,
      ordered,
      maxAssetsPerGroup,
    );
    const deduped: MediaAsset[] = [];
    const seen = new Set<number>();
    for (const a of assets) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      deduped.push(a);
      if (deduped.length >= maxAssetsPerGroup) break;
    }
    if (deduped.length === 0) continue;
    out.push({ ...row, assets: deduped });
  }
  return out;
}
