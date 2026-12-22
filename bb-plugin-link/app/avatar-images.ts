import type { LinkPerson } from "../src/rpc-contract";

/**
 * An SVG used as a CSS image cannot load other files, so avatars are read
 * once, shrunk, and inlined. A picture that fails to load stays as initials.
 */
const PIXELS = 48;
const images = new Map<string, string>();
const requested = new Set<string>();

export const avatarImages: ReadonlyMap<string, string> = images;

async function load(url: string): Promise<string> {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = PIXELS;
  const side = Math.min(bitmap.width, bitmap.height);
  canvas
    .getContext("2d")!
    .drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      PIXELS,
      PIXELS,
    );
  bitmap.close();
  return canvas.toDataURL("image/webp", 0.85);
}

export function requestAvatarImages(
  people: Iterable<LinkPerson>,
  onLoaded: () => void,
): void {
  for (const { id, avatarUrl } of people) {
    if (avatarUrl === null) {
      images.delete(id);
      continue;
    }
    const key = `${id} ${avatarUrl}`;
    if (requested.has(key)) continue;
    requested.add(key);
    load(avatarUrl).then(
      (image) => {
        images.set(id, image);
        onLoaded();
      },
      () => {},
    );
  }
}
