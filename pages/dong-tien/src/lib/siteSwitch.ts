// On/off switch for the course pages (src/siteSwitches.js of the root project): Express says which
// parts are off at /api/site-status. A switched-off course shows Express's "Chương trình đã tạm dừng"
// page (503). The answer is kept for a few seconds; if Express cannot be reached the course stays open,
// so a broken link between the two servers never locks learners out.
const CACHE_MS = 5000;
let cached: { at: number; off: string[] } | null = null;
let pausedHtml: string | null = null;

function adminBase() {
  return process.env.ADMIN_API_URL || 'http://127.0.0.1:3001';
}

async function offList(): Promise<string[]> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.off;
  try {
    const response = await fetch(new URL('/api/site-status', adminBase()), { cache: 'no-store', signal: AbortSignal.timeout(1500) });
    const data = response.ok ? await response.json() : null;
    cached = { at: Date.now(), off: Array.isArray(data?.off) ? data.off.map(String) : [] };
  } catch {
    cached = { at: Date.now(), off: cached?.off || [] };
  }
  return cached.off;
}

export async function courseOff(course: string): Promise<boolean> {
  return (await offList()).includes(`funnel:${course}`);
}

export async function pausedPage(): Promise<string> {
  if (pausedHtml) return pausedHtml;
  try {
    const response = await fetch(new URL('/api/site-status/paused', adminBase()), { cache: 'no-store', signal: AbortSignal.timeout(1500) });
    if (response.ok) pausedHtml = await response.text();
  } catch { /* fall back below */ }
  return pausedHtml || '<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Chương trình đã tạm dừng</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:64px 16px"><h1>Chương trình đã tạm dừng</h1><p>Cần hỗ trợ? Hotline/Zalo <a href="tel:0862421919">086 242 1919</a></p></body></html>';
}
