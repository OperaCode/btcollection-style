// One-off: shrinks product/gallery photos that were uploaded before
// in-browser compression existed (src/lib/image-compress.ts). Full-size
// originals (2–8MB each) were what pushed Supabase cached egress past the
// Free plan's 5GB/month.
//
// Each image is resized to fit within 1200px, converted to WebP (q82) and
// written back to the SAME storage path, so every existing link — products,
// gallery, past orders, shoppers' saved carts — keeps working and no
// database rows change. The file extension in the path stays as it was
// (e.g. .png); browsers go by the Content-Type header, which becomes
// image/webp.
//
// Before overwriting, the original is copied server-side to
// _originals/<path> in the same bucket. That copy doubles as the
// "already done" marker, so re-running the script skips finished images.
// To undo one image, copy _originals/<path> back over <path> in the
// Supabase dashboard. Once you're happy, the _originals folders can be
// deleted to free storage.
//
// Usage (from the project root, with SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY in .env):
//   node --env-file=.env scripts/compress-storage-images.mjs          # dry run: reports, changes nothing
//   node --env-file=.env scripts/compress-storage-images.mjs --apply  # actually compresses

import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";

const MAX_DIMENSION = 1200; // keep in sync with src/lib/image-compress.ts
const QUALITY = 82;
const MIN_SAVING = 0.2; // skip images that would shrink by less than 20%
const BUCKETS = ["product-images", "gallery-images"];
const BACKUP_PREFIX = "_originals/";

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/$/, "");
const supabase = createClient(SUPABASE_URL, requireEnv("SUPABASE_SERVICE_ROLE_KEY"));
const APPLY = process.argv.includes("--apply");

const kb = (bytes) => `${Math.round(bytes / 1024)}KB`;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

// Turns a public storage URL into { bucket, path }, or null if it isn't
// one of this project's product/gallery images.
function parseStorageUrl(url) {
  const prefix = `${SUPABASE_URL}/storage/v1/object/public/`;
  if (typeof url !== "string" || !url.startsWith(prefix)) return null;
  const rest = decodeURIComponent(url.slice(prefix.length).split("?")[0]);
  const slash = rest.indexOf("/");
  const bucket = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (!BUCKETS.includes(bucket) || path.startsWith(BACKUP_PREFIX)) return null;
  return { bucket, path };
}

async function collectImages() {
  const [products, gallery] = await Promise.all([
    supabase.from("products").select("images"),
    supabase.from("gallery_images").select("image_url"),
  ]);
  if (products.error) throw products.error;
  if (gallery.error) throw gallery.error;

  const urls = [
    ...products.data.flatMap((p) => p.images ?? []),
    ...gallery.data.map((g) => g.image_url),
  ];
  const unique = new Map();
  for (const url of urls) {
    const parsed = parseStorageUrl(url);
    if (parsed) unique.set(`${parsed.bucket}/${parsed.path}`, parsed);
  }
  return [...unique.values()];
}

async function backupExists(bucket, path) {
  const slash = path.lastIndexOf("/");
  const folder = BACKUP_PREFIX + (slash === -1 ? "" : path.slice(0, slash));
  const name = path.slice(slash + 1);
  const { data, error } = await supabase.storage.from(bucket).list(folder.replace(/\/$/, ""), { search: name });
  if (error) throw error;
  return data.some((file) => file.name === name);
}

async function processImage({ bucket, path }) {
  const label = `${bucket}/${path}`;

  if (await backupExists(bucket, path)) return { label, status: "already done" };

  const { data: blob, error } = await supabase.storage.from(bucket).download(path);
  if (error) return { label, status: `download failed: ${error.message}` };
  const original = Buffer.from(await blob.arrayBuffer());

  let compressed;
  try {
    compressed = await sharp(original)
      .rotate() // apply EXIF orientation before metadata is dropped
      .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true })
      .webp({ quality: QUALITY })
      .toBuffer();
  } catch (err) {
    return { label, status: `could not read image (${err.message})`, before: original.length };
  }

  if (compressed.length > original.length * (1 - MIN_SAVING)) {
    return { label, status: "already small, skipped", before: original.length };
  }

  if (APPLY) {
    const copy = await supabase.storage.from(bucket).copy(path, BACKUP_PREFIX + path);
    if (copy.error) return { label, status: `backup failed, left untouched: ${copy.error.message}` };

    const upload = await supabase.storage.from(bucket).upload(path, compressed, {
      contentType: "image/webp",
      cacheControl: "31536000",
      upsert: true,
    });
    if (upload.error) return { label, status: `upload failed (original still in place): ${upload.error.message}` };
  }

  return { label, status: APPLY ? "compressed" : "would compress", before: original.length, after: compressed.length };
}

async function main() {
  console.log(APPLY ? "APPLY mode: images will be overwritten (originals backed up).\n" : "DRY RUN: nothing will be changed. Add --apply to compress.\n");

  const images = await collectImages();
  console.log(`Found ${images.length} product/gallery images in use.\n`);

  let before = 0;
  let after = 0;
  let changed = 0;
  for (const image of images) {
    const result = await processImage(image);
    const sizes = result.after ? `  ${kb(result.before)} -> ${kb(result.after)}` : result.before ? `  ${kb(result.before)}` : "";
    console.log(`${result.status.padEnd(22)} ${result.label}${sizes}`);
    if (result.after) {
      before += result.before;
      after += result.after;
      changed += 1;
    }
  }

  console.log(
    `\n${APPLY ? "Compressed" : "Would compress"} ${changed} of ${images.length} images: ${mb(before)} -> ${mb(after)}` +
      (before ? ` (${Math.round((1 - after / before) * 100)}% smaller)` : ""),
  );
  if (!APPLY && changed) console.log("Run again with --apply to do it.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
