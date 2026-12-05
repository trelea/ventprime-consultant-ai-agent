import "dotenv/config";

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { db } from "../src/db.js";
import { embedText } from "../src/lib/embeddings.js";

type Lang = "ro" | "ru" | "en";
const LANGS: Lang[] = ["ro", "ru", "en"];

interface ManifestI18n {
  title: string;
  description: string;
  tags?: string | null;
}

interface ManifestAsset {
  file: string;
  media_type: "image" | "video";
  language?: Lang | null;
}

interface Manifest {
  slug: string;
  service_slug?: string | null;
  i18n: Record<Lang, ManifestI18n>;
  assets: ManifestAsset[];
}

interface Stats {
  groups: number;
  i18nInserted: number;
  i18nUpdated: number;
  i18nSkipped: number;
  assetsInserted: number;
  assetsUpdated: number;
  assetsSkipped: number;
  uploads: number;
  uploadsSkipped: number;
  errors: { slug: string; message: string }[];
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function normalizeText(s: string): string {
  return s.replace(/\r\n/g, "\n").trim();
}

function contentHash(i: ManifestI18n): string {
  return sha256(
    [
      normalizeText(i.title),
      normalizeText(i.description),
      normalizeText(i.tags ?? ""),
    ].join("\n"),
  );
}

function guessMime(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

function requireEnv(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

function getR2() {
  const accountId =
    process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  const publicBase = process.env.R2_PUBLIC_BASE_URL;

  if (!accountId)
    throw new Error("Missing env var R2_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID)");
  if (!accessKeyId) throw new Error("Missing env var R2_ACCESS_KEY_ID");
  if (!secretAccessKey) throw new Error("Missing env var R2_SECRET_ACCESS_KEY");
  if (!bucket) throw new Error("Missing env var R2_BUCKET");
  if (!publicBase)
    throw new Error(
      "Missing env var R2_PUBLIC_BASE_URL (e.g. https://media.example.com)",
    );

  const endpoint =
    process.env.R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`;

  const client = new S3Client({
    region: "auto",
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });

  return { client, bucket, publicBase: publicBase.replace(/\/$/, "") };
}

async function objectExists(
  client: S3Client,
  bucket: string,
  key: string,
): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err: any) {
    const status = err?.$metadata?.httpStatusCode;
    const name = err?.name;
    if (status === 404 || name === "NotFound" || name === "NoSuchKey")
      return false;
    // Some S3-compatible stores return 403 for missing objects with certain perms; treat as missing only when explicit.
    throw err;
  }
}

async function uploadObject(
  client: S3Client,
  bucket: string,
  key: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

function validateManifest(m: Manifest, folder: string): void {
  if (!m.slug) throw new Error(`manifest missing slug (${folder})`);
  if (!m.i18n) throw new Error(`manifest missing i18n (${folder})`);
  for (const lang of LANGS) {
    const entry = m.i18n[lang];
    if (
      !entry ||
      !normalizeText(entry.title) ||
      !normalizeText(entry.description)
    ) {
      throw new Error(`manifest missing ${lang} title/description (${folder})`);
    }
  }
  if (!Array.isArray(m.assets) || m.assets.length === 0) {
    throw new Error(`manifest missing assets (${folder})`);
  }
  for (const a of m.assets) {
    if (!a.file) throw new Error(`asset missing file (${folder})`);
    if (a.media_type !== "image" && a.media_type !== "video") {
      throw new Error(`asset has invalid media_type (${folder}:${a.file})`);
    }
    if (a.language != null && !LANGS.includes(a.language as Lang)) {
      throw new Error(`asset has invalid language (${folder}:${a.file})`);
    }
  }
}

async function loadManifests(
  root: string,
): Promise<{ dir: string; manifest: Manifest }[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const out: { dir: string; manifest: Manifest }[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    const manifestPath = path.join(dir, "manifest.json");
    try {
      await fs.access(manifestPath);
    } catch {
      continue;
    }
    const raw = await fs.readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as Manifest;
    validateManifest(manifest, dir);
    out.push({ dir, manifest });
  }
  out.sort((a, b) => a.manifest.slug.localeCompare(b.manifest.slug));
  return out;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const skipUpload = process.argv.includes("--skip-upload");
  const assetsRoot = path.join(process.cwd(), "assets");

  const manifests = await loadManifests(assetsRoot);
  if (manifests.length === 0) {
    console.log("No manifests found under assets/*/manifest.json");
    return;
  }

  // For real DB writes we need a deterministic public base URL.
  const publicBaseEnv = process.env.R2_PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!dryRun && !publicBaseEnv) {
    throw new Error(
      "Missing env var R2_PUBLIC_BASE_URL (e.g. https://pub-xxxx.r2.dev or https://media.example.com)",
    );
  }

  // R2 client needed unless dry-run or explicit skip-upload.
  const r2 = dryRun || skipUpload ? null : getR2();

  const stats: Stats = {
    groups: 0,
    i18nInserted: 0,
    i18nUpdated: 0,
    i18nSkipped: 0,
    assetsInserted: 0,
    assetsUpdated: 0,
    assetsSkipped: 0,
    uploads: 0,
    uploadsSkipped: 0,
    errors: [],
  };

  for (const { dir, manifest } of manifests) {
    const slug = manifest.slug;
    try {
      console.log(`\n[group] ${slug}`);

      // Upsert group
      let groupId: number;
      if (dryRun) {
        const existingGroup = await db
          .selectFrom("media_groups")
          .select("id")
          .where("slug", "=", slug)
          .executeTakeFirst();
        groupId = existingGroup?.id ?? -1;
        console.log(
          `  [group] ${existingGroup ? "would update" : "would insert"} (${slug})`,
        );
      } else {
        const existingGroup = await db
          .selectFrom("media_groups")
          .selectAll()
          .where("slug", "=", slug)
          .executeTakeFirst();

        if (existingGroup) {
          groupId = existingGroup.id;
          await db
            .updateTable("media_groups")
            .set({
              service_slug: manifest.service_slug ?? null,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", groupId)
            .execute();
        } else {
          const inserted = await db
            .insertInto("media_groups")
            .values({
              slug,
              service_slug: manifest.service_slug ?? null,
              updated_at: new Date().toISOString(),
            })
            .returning("id")
            .executeTakeFirstOrThrow();
          groupId = inserted.id;
        }
      }
      stats.groups++;

      // Upsert i18n rows (3 languages)
      for (const lang of LANGS) {
        const entry = manifest.i18n[lang];
        const hash = contentHash(entry);
        const existing =
          groupId > 0
            ? await db
                .selectFrom("media_group_i18n")
                .selectAll()
                .where("group_id", "=", groupId)
                .where("language", "=", lang)
                .executeTakeFirst()
            : undefined;

        if (existing && existing.content_hash === hash && existing.embedding) {
          stats.i18nSkipped++;
          console.log(`  [i18n] ${lang} skip (unchanged)`);
          continue;
        }

        if (dryRun) {
          console.log(
            `  [i18n] ${lang} would ${existing ? "update" : "insert"}`,
          );
          continue;
        }

        const textForEmbedding = [
          normalizeText(entry.title),
          normalizeText(entry.description),
          normalizeText(entry.tags ?? ""),
        ]
          .filter(Boolean)
          .join("\n");

        const { embedding } = await embedText(textForEmbedding);

        if (existing) {
          await db
            .updateTable("media_group_i18n")
            .set({
              title: normalizeText(entry.title),
              description: normalizeText(entry.description),
              tags: entry.tags ? normalizeText(entry.tags) : null,
              content_hash: hash,
              embedding: JSON.stringify(embedding),
              embedding_model: "openai/text-embedding-3-small",
              embedding_dim: embedding.length,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", existing.id)
            .execute();
          stats.i18nUpdated++;
          console.log(`  [i18n] ${lang} updated`);
        } else {
          await db
            .insertInto("media_group_i18n")
            .values({
              group_id: groupId,
              language: lang,
              title: normalizeText(entry.title),
              description: normalizeText(entry.description),
              tags: entry.tags ? normalizeText(entry.tags) : null,
              content_hash: hash,
              embedding: JSON.stringify(embedding),
              embedding_model: "openai/text-embedding-3-small",
              embedding_dim: embedding.length,
              updated_at: new Date().toISOString(),
            })
            .execute();
          stats.i18nInserted++;
          console.log(`  [i18n] ${lang} inserted`);
        }
      }

      // Upload + upsert assets
      for (const asset of manifest.assets) {
        const filePath = path.join(dir, asset.file);
        const buf = await fs.readFile(filePath);
        const hash = sha256(buf);
        const ext = path.extname(asset.file).toLowerCase() || "";
        const assetKey = `media/${hash}${ext}`;
        const mime = guessMime(asset.file);
        const base =
          r2?.publicBase ?? publicBaseEnv ?? "https://MEDIA_BASE_URL";
        const publicUrl = `${base}/${assetKey}`;

        const existingAsset = !dryRun
          ? await db
              .selectFrom("media_assets")
              .selectAll()
              .where("sha256", "=", hash)
              .executeTakeFirst()
          : undefined;

        if (dryRun) {
          console.log(
            `  [dry]  ${asset.file} -> ${assetKey} (${asset.media_type}${asset.language ? `, ${asset.language}` : ""})`,
          );
          continue;
        }

        if (r2) {
          const exists = await objectExists(r2.client, r2.bucket, assetKey);
          if (exists) {
            stats.uploadsSkipped++;
            console.log(`  [r2]   skip upload (exists): ${assetKey}`);
          } else {
            await uploadObject(r2.client, r2.bucket, assetKey, buf, mime);
            stats.uploads++;
            console.log(`  [r2]   uploaded: ${assetKey}`);
          }
        } else {
          console.log(`  [r2]   skip upload (--skip-upload): ${assetKey}`);
        }

        if (existingAsset) {
          await db
            .updateTable("media_assets")
            .set({
              group_id: groupId,
              asset_key: assetKey,
              public_url: publicUrl,
              media_type: asset.media_type,
              mime_type: mime,
              language: asset.language ?? null,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", existingAsset.id)
            .execute();
          stats.assetsUpdated++;
          console.log(`  [asset] updated: ${asset.file} -> ${assetKey}`);
        } else {
          await db
            .insertInto("media_assets")
            .values({
              group_id: groupId,
              sha256: hash,
              asset_key: assetKey,
              public_url: publicUrl,
              media_type: asset.media_type,
              mime_type: mime,
              language: asset.language ?? null,
              updated_at: new Date().toISOString(),
            })
            .execute();
          stats.assetsInserted++;
          console.log(`  [asset] inserted: ${asset.file} -> ${assetKey}`);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stats.errors.push({ slug, message });
      console.error(`  [error] ${slug}: ${message}`);
    }
  }

  console.log("\n=== seed-media summary ===");
  console.log(JSON.stringify(stats, null, 2));

  await db.destroy();

  if (stats.errors.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
