// Shrinks admin-uploaded images in the browser before they go to Supabase
// Storage. Originals straight off a phone are 3–8MB and were being served
// at full size on every shop page and to Meta's catalog crawler, which is
// what pushed the org over its egress quota. A 1200px WebP at q0.82 is
// typically 100–250KB and looks identical on screen: the largest place a
// product photo is shown is ~400 CSS px wide, so 1200px stays sharp on 3x
// phone screens, and it's above Meta's 1024px catalog recommendation.
// scripts/compress-storage-images.mjs uses the same settings for images
// uploaded before this existed — keep the two in sync.
//
// If the browser can't decode the file (e.g. HEIC outside Safari) or the
// result isn't smaller, the original file is returned unchanged.

const MAX_DIMENSION = 1200;
const QUALITY = 0.82;

export async function compressImage(file: File): Promise<File> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }

  const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    return file;
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", QUALITY),
  );
  // Some older browsers silently fall back to PNG for unsupported types.
  if (!blob || blob.type !== "image/webp" || blob.size >= file.size) return file;

  const baseName = file.name.replace(/\.[^.]+$/, "") || "image";
  return new File([blob], `${baseName}.webp`, { type: "image/webp" });
}

// File names are random UUIDs and never overwritten, so the CDN and
// browsers can cache them for a year instead of Supabase's 1-hour default.
export const IMMUTABLE_CACHE_CONTROL = "31536000";
