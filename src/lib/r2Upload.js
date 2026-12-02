// src/lib/r2Upload.js
// Images: the Worker signs a short-lived upload URL (GET /presign/:key, login required),
// the browser PUTs the file to it, then reports the size (POST /uploaded) for storage billing.
// GeoJSON goes through the Worker (PUT /put/:key).
// No R2 keys live in the browser any more.

const PUBLIC_URL      = import.meta.env.VITE_R2_PUBLIC_URL;
const WORKER_ENDPOINT = 'https://pano-upload-worker.ese-llc.workers.dev';

const UPLOAD_CONCURRENCY = 4;   // images in flight at once
const MAX_ATTEMPTS       = 4;   // 1 try + 3 retries
const REPORT_STORAGE     = true; // POST /uploaded so the storage high-water mark counts images

const encoder = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retries network errors, 429 and 5xx with backoff (1 s, 2 s, 4 s + jitter).
const withRetry = async (label, fn) => {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err.status || 0;
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      const wait = 1000 * 2 ** (attempt - 1) + Math.random() * 500;
      console.warn(`[upload] ${label}: attempt ${attempt} failed (${status || err.message}), retrying in ${Math.round(wait)} ms`);
      await sleep(wait);
    }
  }
  throw lastErr;
};

const httpError = async (what, response) => {
  const text = await response.text().catch(() => '');
  const err = new Error(`${what}: ${response.status} ${text}`);
  err.status = response.status;
  return err;
};

/**
 * Upload one image: presign via Worker, PUT to R2, report size.
 */
const uploadImage = async (objectKey, file, contentType, authToken) => {
  if (!authToken) throw new Error('Not logged in — log in again and retry the upload.');

  await withRetry(objectKey, async () => {
    // Fresh presigned URL each attempt (they expire after 15 min).
    const pres = await fetch(
      `${WORKER_ENDPOINT}/presign/${objectKey}?contentType=${encodeURIComponent(contentType)}`,
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    if (!pres.ok) throw await httpError(`Presign failed for ${objectKey}`, pres);
    const { url } = await pres.json();

    const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body: file });
    if (!put.ok) throw await httpError(`Upload failed for ${objectKey}`, put);
  });

  if (REPORT_STORAGE) {
    fetch(`${WORKER_ENDPOINT}/uploaded`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
      body: JSON.stringify({ key: objectKey, byteLength: file.size }),
    }).catch((err) => console.warn('[upload] storage report failed:', err));
  }
};

/**
 * Upload small files (GeoJSON) through the Worker at PUT /put/:key.
 */
const uploadViaWorker = async (objectKey, body, contentType, authToken) => {
  const bodyArray = body instanceof Blob ? await body.arrayBuffer() : encoder.encode(body);
  const headers = { 'Content-Type': contentType };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  await withRetry(objectKey, async () => {
    const response = await fetch(`${WORKER_ENDPOINT}/put/${objectKey}`, { method: 'PUT', headers, body: bodyArray });
    if (!response.ok) throw await httpError(`Worker upload failed for ${objectKey}`, response);
  });
};

// ── Public helpers ────────────────────────────────────────────────────────────

export const getPublicUrl = () => PUBLIC_URL;

// ── Fetch ─────────────────────────────────────────────────────────────────────

/**
 * Fetch the master pano_index.geojson from R2.
 * Returns an empty FeatureCollection if not yet created.
 */
export const fetchIndexFromR2 = async () => {
  const url = `${WORKER_ENDPOINT}/get/pano_index.geojson?nocache=${Date.now()}`;
  const response = await fetch(url);
  if (response.status === 404) {
    console.warn('pano_index.geojson not found in R2 — starting fresh.');
    return { type: 'FeatureCollection', features: [] };
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch pano_index.geojson: ${response.status}`);
  }
  return response.json();
};

// ── Upload: images ────────────────────────────────────────────────────────────

/**
 * Upload a single image file (presigned via the Worker).
 */
export const uploadFileToR2 = async (file, folder, onProgress, authToken) => {
  const objectKey = `${folder}/${file.name}`;
  if (onProgress) onProgress(file.name, 'uploading');
  await uploadImage(objectKey, file, file.type || 'image/jpeg', authToken);
  if (onProgress) onProgress(file.name, 'done');
  return `${PUBLIC_URL}/${objectKey}`;
};

/**
 * Upload image files, UPLOAD_CONCURRENCY at a time.
 * Returns a Map of filename → public URL.
 */
export const uploadFilesToR2 = async (files, folder, onProgress, authToken) => {
  const urlMap = new Map();
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      const publicUrl = await uploadFileToR2(file, folder, onProgress, authToken);
      urlMap.set(file.name, publicUrl);
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, worker));
  return urlMap;
};

// ── Upload: GeoJSON ───────────────────────────────────────────────────────────

/**
 * Upload per-project pano_data.geojson via Worker.
 * authToken = Supabase JWT (required).
 */
export const uploadProjectGeoJsonToR2 = async (folder, projectGeoJson, authToken) => {
  const objectKey = `${folder}/pano_data.geojson`;
  const body      = JSON.stringify(projectGeoJson, null, 2);
  await uploadViaWorker(objectKey, body, 'application/geo+json', authToken);
  return `${PUBLIC_URL}/${objectKey}`;
};

/**
 * Upload master pano_index.geojson via Worker.
 * authToken = Supabase JWT (required).
 */
export const uploadIndexToR2 = async (featureCollection, authToken) => {
  const objectKey = 'pano_index.geojson';
  const body      = JSON.stringify(featureCollection, null, 2);
  await uploadViaWorker(objectKey, body, 'application/geo+json', authToken);
  return `${PUBLIC_URL}/${objectKey}`;
};
