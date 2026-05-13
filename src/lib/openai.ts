// Thin client for OpenAI's image-edit endpoint.
// Model is configurable via VITE_OPENAI_IMAGE_MODEL (default gpt-image-2).
// The endpoint takes the source equirectangular image as an input and returns
// a regenerated image; we ask it to preserve projection in the prompt.

const ENDPOINT = "https://api.openai.com/v1/images/edits";

export async function reformPanorama(opts: {
  apiKey: string;
  model: string;
  image: Blob;
  mask?: Blob | null;
  prompt: string;
  size?: string;
  quality?: "auto" | "low" | "medium" | "high";
  imageFilename?: string;
}): Promise<Blob> {
  const form = new FormData();
  form.append("model", opts.model);
  form.append("prompt", opts.prompt);
  form.append("image", opts.image, opts.imageFilename ?? "panorama.png");
  if (opts.mask) form.append("mask", opts.mask, "mask.png");
  if (opts.size) form.append("size", opts.size);
  // Default to high quality — input fidelity matters more here than latency.
  form.append("quality", opts.quality ?? "high");

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiKey}` },
    body: form,
  });
  if (!res.ok) {
    throw new Error(`openai images/edits ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as {
    data: Array<{ b64_json?: string; url?: string }>;
  };
  const item = data.data?.[0];
  if (!item) throw new Error("openai response had no image");
  if (item.b64_json) {
    const bytes = Uint8Array.from(atob(item.b64_json), (c) => c.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  }
  if (item.url) {
    const r = await fetch(item.url);
    return r.blob();
  }
  throw new Error("openai response had neither b64_json nor url");
}
