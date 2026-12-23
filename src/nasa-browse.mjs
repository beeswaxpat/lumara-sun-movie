// Fallback frame source: NASA SDO's own browse archive at
// https://sdo.gsfc.nasa.gov/assets/img/browse/YYYY/MM/DD/
// Used only when Helioviewer is unreachable or its newest frame is stale past
// MAX_NEWEST_AGE_SECONDS. Node built-ins only.
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, renameSync } from 'node:fs';
import { join, basename } from 'node:path';
import {
  NASA_BROWSE_BASE, USER_AGENT, MIN_GAP_MS, REQUEST_TIMEOUT_MS, RETRIES, BACKOFF_BASE_MS,
  SIZE_PX, MIN_FRAME_BYTES, NASA_BROWSE_SLOT_SECONDS, NASA_BROWSE_SLOT_COUNT, KEEP_SECONDS,
  CACHE_MAX_BYTES_PER_CHANNEL,
} from './config.mjs';
import { HttpError, jpegSize, sleep } from './helioviewer.mjs';
import {
  iso, frameFileName, slotTimes, matchesSlot, loadIndex, saveIndex, capIndex,
} from './frames.mjs';

const FRAME_FILE_RE = /^\d{8}T\d{6}Z\.jpg$/;

/** Format a UTC Date as "YYYY/MM/DD" for NASA's browse directory layout. */
export function browseDayPath(date) {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}/${m}/${d}`;
}

/**
 * Parse a NASA SDO browse directory listing HTML for one channel (e.g. "171" -> "0171").
 * Returns deduplicated entries sorted oldest first: [{ date: Date, fileName: string }].
 */
export function parseBrowseListing(html, channelCode) {
  const padded = String(channelCode).padStart(4, '0');
  const re = new RegExp(`href=["'](\\d{8})_(\\d{6})_${SIZE_PX}_${padded}\\.jpg["']`, 'g');
  const seen = new Set();
  const out = [];
  for (const m of String(html).matchAll(re)) {
    const [, ymd, hms] = m;
    const fileName = `${ymd}_${hms}_${SIZE_PX}_${padded}.jpg`;
    if (seen.has(fileName)) continue;
    seen.add(fileName);
    const ms = Date.UTC(
      Number(ymd.slice(0, 4)),
      Number(ymd.slice(4, 6)) - 1,
      Number(ymd.slice(6, 8)),
      Number(hms.slice(0, 2)),
      Number(hms.slice(2, 4)),
      Number(hms.slice(4, 6)),
    );
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) out.push({ date, fileName });
  }
  out.sort((a, b) => a.date - b.date);
  return out;
}

/** Binary search for the entry in a sorted list whose timestamp is closest to targetMs. */
export function closestEntry(entries, targetMs) {
  if (!entries.length) return null;
  let lo = 0;
  let hi = entries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entries[mid].date.getTime() < targetMs) lo = mid + 1;
    else hi = mid;
  }
  let best = entries[lo];
  if (lo > 0) {
    const prev = entries[lo - 1];
    if (Math.abs(prev.date.getTime() - targetMs) < Math.abs(best.date.getTime() - targetMs)) {
      best = prev;
    }
  }
  return best;
}

function writeAtomic(path, buffer) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, buffer);
  renameSync(tmp, path);
}

function usableFile(path) {
  try { return statSync(path).size >= MIN_FRAME_BYTES; } catch { return false; }
}

export class NasaBrowseClient {
  constructor({
    base = NASA_BROWSE_BASE, fetchImpl = globalThis.fetch, sleepImpl = sleep, log = () => {},
    minGapMs = MIN_GAP_MS, retries = RETRIES, backoffBaseMs = BACKOFF_BASE_MS,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    Object.assign(this, { base, fetchImpl, sleepImpl, log, minGapMs, retries, backoffBaseMs, timeoutMs });
    this.lastStart = 0;
    this.stats = { requests: 0, retries: 0, failedRequests: 0, bytes: 0, byServer: {} };
    this.serverName = 'sdo.gsfc.nasa.gov';
  }

  async throttle() {
    const wait = this.lastStart + this.minGapMs - Date.now();
    if (wait > 0) await this.sleepImpl(wait);
    this.lastStart = Date.now();
  }

  async get(url, accept) {
    let lastErr;
    for (let attempt = 1; attempt <= this.retries; attempt++) {
      await this.throttle();
      this.stats.requests++;
      this.stats.byServer[this.serverName] = (this.stats.byServer[this.serverName] || 0) + 1;
      try {
        const res = await this.fetchImpl(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: accept },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
          throw new HttpError(`HTTP ${res.status}`, { status: res.status, retryable });
        }
        const buffer = Buffer.from(await res.arrayBuffer());
        this.stats.bytes += buffer.length;
        return buffer;
      } catch (err) {
        lastErr = err instanceof HttpError
          ? err
          : new HttpError(err?.name === 'TimeoutError' ? 'timed out' : String(err?.message || err));
        if (!lastErr.retryable || attempt === this.retries) break;
        this.stats.retries++;
        const backoff = this.backoffBaseMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
        this.log(`  ${this.serverName}: ${lastErr.message}, retry ${attempt} of ${this.retries - 1} in ${Math.round(backoff / 1000)} s`);
        await this.sleepImpl(backoff);
      }
    }
    this.stats.failedRequests++;
    throw lastErr;
  }

  /** Fetch today's and yesterday's UTC browse listings (plus 2 days ago near 00:00 UTC). */
  async listRecent(channelCode, now = new Date()) {
    const daysBack = now.getUTCHours() < 3 ? [2, 1, 0] : [1, 0];
    const all = [];
    for (const back of daysBack) {
      const d = new Date(now.getTime() - back * 86_400_000);
      const dayPath = browseDayPath(d);
      const dirUrl = `${this.base}/${dayPath}/`;
      try {
        const buf = await this.get(dirUrl, 'text/html');
        const parsed = parseBrowseListing(buf.toString('utf8'), channelCode);
        for (const item of parsed) {
          all.push({ date: item.date, url: `${dirUrl}${item.fileName}` });
        }
      } catch (err) {
        this.log(`  ${this.serverName}: listing ${dayPath} failed: ${err.message}`);
      }
    }
    all.sort((a, b) => a.date - b.date);
    return all;
  }

  async downloadFrame(url) {
    const buffer = await this.get(url, 'image/jpeg');
    const size = jpegSize(buffer);
    if (buffer.length < MIN_FRAME_BYTES || !size) {
      throw new HttpError(`not a whole JPEG (${buffer.length} bytes)`, { retryable: false });
    }
    if (size.width !== SIZE_PX || size.height !== SIZE_PX) {
      throw new HttpError(`frame is ${size.width}x${size.height}, wanted ${SIZE_PX}x${SIZE_PX}`, { retryable: false });
    }
    return buffer;
  }
}

/**
 * Fill the 24 hour window for one channel directly from NASA SDO's browse archive.
 * Stores frames in a separate `<channel>-sdo` cache folder so they never mix with
 * un-brightened Helioviewer frames.
 */
export async function collectNasaBrowseFrames({
  channel, cacheDir, client, now = new Date(), log = () => {}, maxCacheBytes = CACHE_MAX_BYTES_PER_CHANNEL,
}) {
  const cacheCode = `${channel.code}-sdo`;
  const dir = join(cacheDir, cacheCode);
  mkdirSync(dir, { recursive: true });
  const index = loadIndex(dir, cacheCode);
  if (index.note) log(`  ${index.note}`);

  const entries = await client.listRecent(channel.code, now);
  if (!entries.length) throw new Error(`no frames listed on ${client.serverName} for AIA ${channel.code}`);

  const newestRaw = entries[entries.length - 1].date;
  const newestKnown = newestRaw.getTime() > now.getTime() ? now : newestRaw;
  const tolerance = NASA_BROWSE_SLOT_SECONDS / 2;
  const slots = slotTimes(newestKnown, { slotSeconds: NASA_BROWSE_SLOT_SECONDS, count: NASA_BROWSE_SLOT_COUNT });
  log(`  newest frame on ${client.serverName}: ${iso(newestRaw)} (${entries.length} listed); window ${iso(slots[0])} to ${iso(slots[slots.length - 1])}`);

  const frames = [];
  const missing = [];
  const used = new Set();
  let fetched = 0;
  let reused = 0;

  for (const slot of slots) {
    const key = iso(slot);
    const known = index.slots[key];
    if (known && FRAME_FILE_RE.test(known.file) && usableFile(join(dir, known.file))) {
      const date = new Date(known.date);
      if (!used.has(known.date) && matchesSlot(slot, date, tolerance)) {
        used.add(known.date);
        frames.push({ slot, date, file: join(dir, known.file) });
        reused++;
        continue;
      }
    }
    delete index.slots[key];

    const best = closestEntry(entries, slot.getTime());
    if (!best || !matchesSlot(slot, best.date, tolerance)) {
      const why = best ? `nearest frame is ${iso(best.date)}` : 'no frame listed';
      missing.push({ slot, why });
      log(`  missing ${key}: ${why}`);
      continue;
    }
    const dateKey = iso(best.date);
    if (used.has(dateKey)) {
      const why = `nearest frame ${dateKey} already fills another slot`;
      missing.push({ slot, why });
      log(`  missing ${key}: ${why}`);
      continue;
    }
    const file = frameFileName(best.date);
    const path = join(dir, file);
    if (!usableFile(path)) {
      try {
        writeAtomic(path, await client.downloadFrame(best.url));
        fetched++;
      } catch (err) {
        const why = `${client.serverName}: download of ${dateKey} failed: ${err.message}`;
        missing.push({ slot, why });
        log(`  missing ${key}: ${why}`);
        continue;
      }
    } else {
      reused++;
    }
    index.slots[key] = { date: dateKey, file };
    used.add(dateKey);
    frames.push({ slot, date: best.date, file: path });
  }

  const keepFrom = newestKnown.getTime() - KEEP_SECONDS * 1000;
  for (const [key, v] of Object.entries(index.slots)) {
    if (new Date(key).getTime() < keepFrom) delete index.slots[key];
    else if (!FRAME_FILE_RE.test(v.file)) delete index.slots[key];
  }
  const capped = capIndex(dir, index, maxCacheBytes);
  if (capped.length) log(`  cache over ${Math.round(maxCacheBytes / 1048576)} MB: dropped the ${capped.length} oldest slots`);
  const referenced = new Set(Object.values(index.slots).map((v) => v.file));
  let pruned = 0;
  for (const name of readdirSync(dir)) {
    const stale = (FRAME_FILE_RE.test(name) && !referenced.has(name)) || name.endsWith('.jpg.tmp');
    if (stale) { unlinkSync(join(dir, name)); pruned++; }
  }
  saveIndex(dir, index);

  const kept = frames.filter((f) => referenced.has(basename(f.file)));
  kept.sort((a, b) => a.date - b.date);
  return { frames: kept, missing, newestKnown: newestRaw, fetched, reused, pruned, slotsTotal: NASA_BROWSE_SLOT_COUNT };
}
