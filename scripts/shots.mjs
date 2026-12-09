import puppeteer from 'puppeteer-core';

const EDGE = process.env.SHOT_BROWSER ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.SHOT_BASE ?? 'http://127.0.0.1:8791';
const OUT = process.env.SHOT_OUT ?? 'C:/Users/x9981/Desktop/代码软件/SHOUJIWA/wa-crm/docs/screenshots';

const browser = await puppeteer.launch({
  executablePath: EDGE,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
});

async function session({ width, height, name, dark = false }) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: width < 700, hasTouch: width < 700 });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]);
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  await page.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('wa_api_base', '');
  });
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForSelector('.login-card, .login', { timeout: 15000 });
  await page.type('input[type="password"], input.input, .login-card input', 'dev-key');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.conv', { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 900));
  await page.screenshot({ path: `${OUT}/${name}-list.png` });
  console.log(`${name}-list ok`);

  await page.click('.conv');
  await page.waitForSelector('.bubble', { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 700));
  await page.screenshot({ path: `${OUT}/${name}-chat.png` });
  console.log(`${name}-chat ok`);

  // open the contact panel, then close it
  await page.click('.chat-identity');
  await new Promise((r) => setTimeout(r, 900));
  await page.screenshot({ path: `${OUT}/${name}-contact.png` });
  console.log(`${name}-contact ok`);
  await page.keyboard.press('Escape');
  await new Promise((r) => setTimeout(r, 300));

  // settings sheet
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('.icon-btn, .rail-btn')].find((b) =>
      /设置/.test(b.getAttribute('title') || b.getAttribute('aria-label') || ''),
    );
    btn?.click();
  });
  await page.waitForSelector('.settings-page', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 600));
  await page.screenshot({ path: `${OUT}/${name}-settings.png` });
  console.log(`${name}-settings ok`);
  await page.close();
}

await session({ width: 1440, height: 900, name: 'wa-desktop' });
await session({ width: 390, height: 844, name: 'wa-mobile' });
await session({ width: 1440, height: 900, name: 'wa-desktop-dark', dark: true });

await browser.close();
