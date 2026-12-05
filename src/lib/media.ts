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

async function loadGroupAssets(groupId: number, lang: string, maxAssets: number): Promise<MediaAsset[]> {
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
      media_type: (a.media_type === "video" ? "video" : "image") as "image" | "video",
      language: a.language ?? null,
    };
    if (item.language === lang) preferred.push(item);
    else if (item.language == null) neutral.push(item);
    else other.push(item);
  }
  const ordered = [...preferred, ...neutral, ...other];
  const picked: MediaAsset[] = [];
  const seen = new Set<number>();
  for (const a of ordered) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    picked.push(a);
    if (picked.length >= maxAssets) break;
  }
  return picked;
}

export async function getMediaCandidates(opts: {
  queryEmbedding: number[];
  language: string;
  maxGroups?: number;
  maxAssetsPerGroup?: number;
}): Promise<MediaCandidate[]> {
  const maxGroups = Math.max(1, Math.min(opts.maxGroups ?? 3, 5));
  const maxAssetsPerGroup = Math.max(1, Math.min(opts.maxAssetsPerGroup ?? 2, 2));
  const lang = ["ro", "ru", "en"].includes(opts.language) ? opts.language : "ru";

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

  const scored = rows
    .map((row) => {
      if (!row.embedding) return null;
      let vec: number[];
      try { vec = JSON.parse(row.embedding) as number[]; } catch { return null; }
      const score = cosine(opts.queryEmbedding, vec);
      return { group_id: row.group_id, slug: row.slug, title: row.title, description: row.description, score };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxGroups);

  const out: MediaCandidate[] = [];
  for (const row of scored) {
    const assets = await loadGroupAssets(row.group_id, lang, maxAssetsPerGroup);
    if (assets.length === 0) continue;
    out.push({ ...row, assets });
  }
  return out;
}
