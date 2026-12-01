import { chromium } from 'playwright';

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 1500 } });
await page.goto('http://127.0.0.1:8000', { waitUntil: 'networkidle' });
await page.fill('#freqA', '440');
await page.fill('#freqB', '443');
await page.click('#toggleAudition');
await page.waitForFunction(() => window.__app.getState().auditionActive === true);
await page.fill('#newFreqB', '446');
await page.click('#applyFreq');
await page.waitForFunction(() => window.__app.getState().sessionLog.length === 1);
await page.click('#recordBtn');
await page.waitForTimeout(300);
await page.fill('#newFreqB', '452');
await page.click('#applyFreq');
await page.waitForFunction(() => window.__app.getState().archive.length === 1, null, { timeout: 10000 });
await page.waitForTimeout(400);
await page.screenshot({ path: '/workspace/tests/artifacts/demo-screenshot.png', fullPage: true });
await browser.close();
console.log('screenshot saved');
